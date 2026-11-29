// Shared boundary checks preserve accepted inputs; a non-array object check is not a strict prototype check.
// Field checks inspect only own enumerable string keys; stricter event-append validation is separate. The rules both
// read tools share live here too: which locator a read uses, its byte budget, and how a window is filled within it.
import { invalidArgument, StoreError } from "./errors.ts";

/** Narrow value to a non-null, non-array object. No prototype check, explicit throws, or side effects. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check that every own enumerable string key of value is in allowed; what names the object in errors.
 * Throw InvalidEvent for the first unknown key. Return void; do not read values, require locks/transactions, or mutate input.
 */
export function checkKnownFields(value: object, allowed: ReadonlySet<string>, what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new StoreError("InvalidEvent", `${what} has an unknown field ${key}`);
  }
}

/**
 * The argument object of a store call, returned as it is, when it is a plain object (isPlainObject) whose own keys
 * are all in allowed: an extra key is refused, so a misspelled option is not silently ignored. Throws InvalidEvent
 * "<what> needs a query object" for a non-object or an array, and checkKnownFields' InvalidEvent for the first unknown
 * key (a read-only entry point that runs it inside asArgumentCheck reports InvalidArgument instead). Reads no values;
 * no side effects.
 */
export function checkQueryObject(query: unknown, allowed: ReadonlySet<string>, what: string): Record<string, unknown> {
  if (!isPlainObject(query)) {
    throw new StoreError("InvalidEvent", `${what} needs a query object`);
  }
  checkKnownFields(query, allowed, what);
  return query as Record<string, unknown>;
}

/**
 * Choose the locator a read uses, the rule both reads share: given lists the locators the arguments name in the
 * caller's fixed order of precedence (readSection: from, a
 * byte range, chunk, page, section; readSession: whole, from, at, tail). Return the first as locator, undefined when
 * none is given, and the others as ignored, in that order; the caller reports ignored and never looks at them. Pure.
 */
export function firstLocator<T extends string>(given: readonly T[]): { locator: T | undefined; ignored: T[] } {
  return { locator: given[0], ignored: given.slice(1) };
}

/**
 * A read's byte budget: fallback when value is undefined, otherwise any safe integer, raised to min when below it
 * Return the budget used and whether it was raised. Throw
 * InvalidArgument, naming the argument as what, for anything but a safe integer. Pure.
 */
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
 * Fill a read's window within its budget, the rule both reads share: start from the located unit at alone and add whole
 * neighbours nearest first, within [lowest, highest]
 * (lowest <= at <= highest). Each step adds the next unit on both sides when both fit, otherwise the one side that
 * fits and grows the size less (the earlier one on a tie), otherwise it stops. size(first, last) is the size of the
 * window [first, last]; it must only grow as the window does, so a side that does not fit now never fits later.
 * Return the window chosen, which always holds at: a caller cuts that unit when it alone is larger than max, which may
 * be infinite. The loop ends within highest - lowest steps. Pure.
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

/**
 * Require a safe integer of at least 1 and, when maxLimit is given, at most maxLimit; return it. Omitting maxLimit
 * leaves the size to the caller, for limits that only bound how much is returned. Callers resolve defaults first.
 * Throw InvalidArgument otherwise. No side effects, locks, or transactions.
 */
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

/**
 * An optional integer argument: fallback when omitted, otherwise a safe integer of at least min. what names it in the
 * error. Throws InvalidArgument (`<what> must be an integer of at least <min>`). Pure.
 */
export function checkIntegerFrom(value: unknown, what: string, min: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalidArgument(`${what} must be an integer of at least ${min}`);
  }
  return value;
}
