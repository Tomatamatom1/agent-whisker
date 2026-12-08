// Runs the suite with its temporary files on a RAM disk on macOS. The store syncs every write of its truth to the
// disk, which a test's throwaway store has no use for, and macOS makes those syncs wait for one another: the suite
// took 383 s on disk and 66 s this way. Elsewhere, or when the disk cannot be made, the suite runs as before.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "aw-test-";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ramDisk(): { dir: string; detach: () => void } | null {
  if (process.platform !== "darwin") return null;
  const quiet = { stdio: "ignore" } as const;
  // a run that was killed left its disk behind
  for (const name of existsSync("/Volumes") ? readdirSync("/Volumes") : []) {
    const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length)) : Number.NaN;
    if (Number.isInteger(pid) && !alive(pid)) spawnSync("hdiutil", ["detach", "-force", join("/Volumes", name)], quiet);
  }
  // 2 GiB in 512-byte sectors: compaction wants 1 GiB free. The disk holds 120 MiB at most, but freed blocks are not
  // given back, so it takes the full 2 GiB of memory by the end of a run, until it is detached.
  const made = spawnSync("hdiutil", ["attach", "-nomount", "ram://4194304"], { encoding: "utf8" });
  const device = made.status === 0 ? made.stdout.trim().split(/\s+/)[0] : undefined;
  if (device === undefined || device === "") return null;
  const detach = () => void spawnSync("hdiutil", ["detach", "-force", device], quiet);
  const name = `${PREFIX}${process.pid}`;
  if (spawnSync("diskutil", ["erasevolume", "APFS", name, device], quiet).status !== 0) {
    detach();
    return null;
  }
  return { dir: join("/Volumes", name), detach };
}

const disk = ramDisk();
const files = process.argv.slice(2);
const run = spawnSync(process.execPath, ["--test", ...(files.length > 0 ? files : ["tests/**/*.test.ts"])], {
  stdio: "inherit",
  env: disk === null ? process.env : { ...process.env, TMPDIR: disk.dir },
});
disk?.detach();
process.exit(run.status ?? 1);
