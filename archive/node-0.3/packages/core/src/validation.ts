import { invalidArgument, StoreError } from "./errors.ts";

/** No prototype check. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkKnownFields(value: object, allowed: ReadonlySet<string>, what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new StoreError("InvalidEvent", `${what} has an unknown field ${key}`);
  }
}

/** An extra key is refused, so a misspelled option is not silently ignored. */
export function checkQueryObject(query: unknown, allowed: ReadonlySet<string>, what: string): Record<string, unknown> {
  if (!isPlainObject(query)) {
    throw new StoreError("InvalidEvent", `${what} needs a query object`);
  }
  checkKnownFields(query, allowed, what);
  return query as Record<string, unknown>;
}

/** given is in the caller's order of precedence; the caller reports ignored to the user. */
export function firstLocator<T extends string>(given: readonly T[]): { locator: T | undefined; ignored: T[] } {
  return { locator: given[0], ignored: given.slice(1) };
}

export function checkBudget(
  value: unknown,
  what: string,
  min: number,
  fallback: number,
): { bytes: number; raised: boolean } {
  if (value === undefined) return { bytes: fallback, raised: false };
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new StoreError("InvalidArgument", `${what} must be an integer`);
  }
  return value < min ? { bytes: min, raised: true } : { bytes: value, raised: false };
}

/**
 * Grows a read's window from unit at by whole neighbours, nearest first, while it fits max (which may be infinite).
 * size(first, last) must only grow as the window does, so a side that does not fit now never fits later. The window
 * always holds at: a caller cuts that unit when it alone is larger than max.
 */
export function growWindow(
  at: number,
  lowest: number,
  highest: number,
  size: (first: number, last: number) => number,
  max: number,
): { first: number; last: number } {
  let first = at;
  let last = at;
  for (;;) {
    // NaN marks a side with no unit left: it never fits, also within an infinite max.
    const down = first > lowest ? size(first - 1, last) : Number.NaN;
    const up = last < highest ? size(first, last + 1) : Number.NaN;
    const downFits = down <= max;
    const upFits = up <= max;
    if (downFits && upFits && size(first - 1, last + 1) <= max) {
      first--;
      last++;
    } else if (downFits && (!upFits || down <= up)) first--;
    else if (upFits) last++;
    else return { first, last };
  }
}

/** Callers resolve defaults first. */
export function checkLimit(value: unknown, maxLimit?: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    (maxLimit !== undefined && value > maxLimit)
  ) {
    throw new StoreError(
      "InvalidArgument",
      maxLimit === undefined ? "limit must be a positive integer" : `limit must be an integer from 1 to ${maxLimit}`,
    );
  }
  return value;
}

export function checkIntegerFrom(value: unknown, what: string, min: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalidArgument(`${what} must be an integer of at least ${min}`);
  }
  return value;
}
