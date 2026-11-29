// Reciprocal-rank fusion shared by library and session search; callers still own candidate identity, ties, and grouping.
/** Fixed smoothing constant: each 1-based rank contributes 1/(60+rank). Used in scoring and eval metadata; no side effects. */
export const RRF_K = 60;

/**
 * Sort 1-based ranks in place, then sum 1/(60+rank); return the fused score, or 0 for an empty array.
 * Sorting gives identical rank multisets bit-identical floating-point results, so query order cannot break ties.
 * No explicit throws, locks, or transactions; no side effects except reordering ranks.
 */
export function rrfScore(ranks: number[]): number {
  ranks.sort((a, b) => a - b);
  return ranks.reduce((sum, rank) => sum + 1 / (RRF_K + rank), 0);
}
