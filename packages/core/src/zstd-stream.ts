// Reads a Zstandard file front to back from synchronous code in bounded memory. node:zlib decompresses a stream only
// asynchronously, and its one synchronous call decompresses a whole buffer; sync is a synchronous pass over rollouts of
// up to hundreds of megabytes that may neither wait for an event loop nor hold one whole. So a worker thread decompresses
// the file through node:zlib's stream and hands the bytes over through a ring of fixed slots in shared memory: the
// reading thread blocks (Atomics.wait) until a slot is full and the worker until one is free, so neither runs ahead of the
// other by more than the ring, and memory is the ring plus what node:zlib holds, not the size of the file.
// It reads the open file it is given and writes nothing; the caller owns the descriptor. Imports nothing of the package.

import { Worker } from "node:worker_threads";

/** The longest wait for the worker's next chunk before it counts as gone. */
const STALL_MS = 60_000;

/**
 * The shared memory, given to the worker with the file: the ring has `slots` slots of `slotBytes` (a decompressed chunk is
 * at most slotBytes, the zlib chunk size). Counters (32-bit, at `header`), then each slot's length (`lengths`), the text
 * of a failure (`text`, `textBytes`), and the ring (`ring`). A counter named here is an index into the counters.
 */
const LAYOUT = {
  slots: 4,
  slotBytes: 1024 * 1024,
  /** Bumped after every chunk and at the end: what the reading thread sleeps on. */
  events: 0,
  /** Chunks the worker has written, and chunks the reading thread has finished with (what the worker sleeps on). */
  produced: 1,
  consumed: 2,
  /** Set by the reading thread to stop the worker. */
  stop: 3,
  /** 0 while running, 1 when the stream ended, 2 when it failed (messageLength then counts the text bytes). */
  state: 4,
  messageLength: 5,
  lengths: 32,
  text: 48,
  textBytes: 512,
  ring: 560,
} as const;

/** A failure of the stream: not Zstandard, damaged, cut short (a file still being written), or a worker that went silent. */
export class ZstdError extends Error {}

/** A Zstandard file read forward (openZstd). */
export type ZstdStream = {
  /** Fill up to into.length bytes of into with the next decompressed bytes and return how many; 0 at the end. Throws ZstdError. */
  read(into: Uint8Array): number;
  /** Stop the worker; the descriptor stays the caller's. Safe to call twice. */
  close(): void;
};

type Start = { fd: number; size: number; shared: SharedArrayBuffer; layout: typeof LAYOUT };

/**
 * The worker's whole program, which runs as source and so names nothing outside itself: decompress the first size bytes
 * of the open file fd into the ring, each chunk once a slot is free, then say how the stream ended; stop when the reading
 * thread sets `stop`.
 */
function work(): void {
  const { workerData } = process.getBuiltinModule("node:worker_threads");
  const { createReadStream } = process.getBuiltinModule("node:fs");
  const { createZstdDecompress } = process.getBuiltinModule("node:zlib");
  const { fd, size, shared, layout: L } = workerData as Start;
  const header = new Int32Array(shared, 0, 8);
  const lengths = new Int32Array(shared, L.lengths, L.slots);
  const text = new Uint8Array(shared, L.text, L.textBytes);
  const ring = new Uint8Array(shared, L.ring);
  const settle = (state: number, why?: unknown): void => {
    if (Atomics.load(header, L.state) !== 0) return;
    if (why !== undefined) {
      const written = new TextEncoder().encodeInto(why instanceof Error ? why.message : String(why), text);
      Atomics.store(header, L.messageLength, written.written);
    }
    Atomics.store(header, L.state, state);
    Atomics.add(header, L.events, 1);
    Atomics.notify(header, L.events);
  };
  try {
    if (size <= 0) {
      settle(2, new Error("empty zstd stream"));
      return;
    }
    const input = createReadStream("", { fd, start: 0, end: size - 1, autoClose: false, highWaterMark: L.slotBytes });
    const zstd = createZstdDecompress({ chunkSize: L.slotBytes });
    // Stopping never destroys `input`: that would close the descriptor, which the reading thread owns.
    const quit = (state: number, why?: unknown): void => {
      input.unpipe(zstd);
      zstd.destroy();
      settle(state, why);
    };
    input.on("error", (error) => quit(2, error));
    zstd.on("error", (error) => quit(2, error));
    zstd.on("end", () => settle(1));
    zstd.on("data", (chunk: Buffer) => {
      try {
        for (;;) {
          const consumed = Atomics.load(header, L.consumed);
          if (Atomics.load(header, L.stop) !== 0) return quit(2);
          if (Atomics.load(header, L.produced) - consumed < L.slots) break;
          Atomics.wait(header, L.consumed, consumed, 1000);
        }
        const slot = Atomics.load(header, L.produced) % L.slots;
        ring.set(chunk, slot * L.slotBytes);
        Atomics.store(lengths, slot, chunk.length);
        Atomics.add(header, L.produced, 1);
        Atomics.add(header, L.events, 1);
        Atomics.notify(header, L.events);
      } catch (error) {
        quit(2, error);
      }
    });
    input.pipe(zstd);
  } catch (error) {
    settle(2, error);
  }
}

/**
 * Start reading the first size bytes of the Zstandard file behind fd, which must stay open until close, with a worker
 * thread that decompresses ahead of the reader by at most the ring. Never throws: a worker that cannot start is the first
 * read's ZstdError.
 */
export function openZstd(fd: number, size: number): ZstdStream {
  const L = LAYOUT;
  const shared = new SharedArrayBuffer(L.ring + L.slots * L.slotBytes);
  const header = new Int32Array(shared, 0, 8);
  const lengths = new Int32Array(shared, L.lengths, L.slots);
  const ring = new Uint8Array(shared, L.ring);
  let worker: Worker | null = null;
  try {
    worker = new Worker(`(${work.toString()})()`, {
      eval: true,
      workerData: { fd, size, shared, layout: L } satisfies Start,
    });
    worker.unref();
    // The worker reports every failure it meets through the shared memory. This listener only keeps one it did not
    // catch from becoming an uncaught exception of the process once its event loop runs.
    worker.on("error", () => undefined);
  } catch (error) {
    const written = new TextEncoder().encodeInto(
      `the decompressing worker did not start: ${String(error)}`,
      new Uint8Array(shared, L.text, L.textBytes),
    );
    Atomics.store(header, L.messageLength, written.written);
    Atomics.store(header, L.state, 2);
  }
  let held: Uint8Array | null = null;
  let taken = 0;
  let closed = false;

  /**
   * The worker's state, then the chunks it has produced, read in that order and never the other way: the worker writes
   * its state after its last chunk, so a state that says the stream is over was read after every chunk was counted.
   */
  const stateThenProduced = (): { state: number; produced: number } => {
    const state = Atomics.load(header, L.state);
    return { state, produced: Atomics.load(header, L.produced) };
  };

  /** Give back the slot held and take the next full one; null once the stream has ended. Throws ZstdError. */
  const advance = (): Uint8Array | null => {
    if (held !== null) {
      Atomics.add(header, L.consumed, 1);
      Atomics.notify(header, L.consumed);
      held = null;
    }
    let lastEvent = Date.now();
    for (;;) {
      const seen = Atomics.load(header, L.events);
      const { state, produced } = stateThenProduced();
      const consumed = Atomics.load(header, L.consumed);
      if (produced > consumed) {
        const slot = consumed % L.slots;
        taken = 0;
        held = ring.subarray(slot * L.slotBytes, slot * L.slotBytes + Atomics.load(lengths, slot));
        return held;
      }
      if (state === 1) return null;
      if (state === 2) {
        const why = new Uint8Array(shared, L.text, Atomics.load(header, L.messageLength)).slice();
        throw new ZstdError(new TextDecoder().decode(why) || "the stream failed");
      }
      if (Date.now() - lastEvent > STALL_MS) throw new ZstdError("the decompressing worker went silent");
      Atomics.wait(header, L.events, seen, 1000);
      if (Atomics.load(header, L.events) !== seen) lastEvent = Date.now();
    }
  };

  return {
    read(into) {
      if (closed) return 0;
      let count = 0;
      while (count < into.length) {
        const slot = held === null || taken === held.length ? advance() : held;
        if (slot === null) break;
        const take = Math.min(slot.length - taken, into.length - count);
        into.set(slot.subarray(taken, taken + take), count);
        taken += take;
        count += take;
      }
      return count;
    },
    close() {
      if (closed) return;
      closed = true;
      if (worker === null) return;
      Atomics.store(header, L.stop, 1);
      Atomics.notify(header, L.consumed);
      // Wait, briefly, for the worker to say it has stopped reading, so that the descriptor is not closed under it.
      const until = Date.now() + 2000;
      for (let seen = Atomics.load(header, L.events); Atomics.load(header, L.state) === 0 && Date.now() < until; ) {
        Atomics.wait(header, L.events, seen, 100);
        seen = Atomics.load(header, L.events);
      }
      void worker.terminate();
    },
  };
}
