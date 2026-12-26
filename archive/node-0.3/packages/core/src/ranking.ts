export const RRF_K = 60;

/**
 * Sorts ranks in place first: identical rank multisets then give bit-identical floating-point sums, so query order
 * cannot break ties.
 */
export function rrfScore(ranks: number[]): number {
  ranks.sort((a, b) => a - b);
  return ranks.reduce((sum, rank) => sum + 1 / (RRF_K + rank), 0);
}
