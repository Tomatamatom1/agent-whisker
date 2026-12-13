import { invalidArgument } from "./errors.ts";
import { checkLimit } from "./validation.ts";

export const SEARCH_MAX_LIMIT = 50;
const SEARCH_PER_QUERY = 50;
export const SEARCH_CANDIDATES = 50;
export const RERANK_DEFAULT_POOL = 20;

export function resultLimit(value?: unknown, group?: unknown): number {
  return checkLimit(value === undefined ? (group === "document" ? 20 : 8) : value, SEARCH_MAX_LIMIT);
}

export function candidateDepth(deep: unknown): number {
  if (deep !== undefined && typeof deep !== "boolean") throw invalidArgument("deep must be a boolean");
  return deep ? 200 : SEARCH_PER_QUERY;
}

export function scoringLimit(value: unknown): number {
  if (value === undefined) return RERANK_DEFAULT_POOL;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > SEARCH_CANDIDATES)
    throw invalidArgument(`rerankPool must be an integer from 1 to ${SEARCH_CANDIDATES}`);
  return value;
}
