/**
 * The Node versions agent-whisker supports, the same range as `engines` in the root package.json
 * (`>=24.22.1 <25 || >=26.13.0 <27`): per major line, its first supported release as [major, minor, patch].
 * 24 starts at 24.22.1, the first 24 release with V8's fix for a JSON.parse defect: after an object key holding a
 * backslash, a later escaped key of the same decoded length can come back as that earlier key (nodejs/node#66916; V8
 * commit 93cd21e8254b, backported in 24.22.1). 25 is left out: an odd release, no longer supported upstream.
 */
const SUPPORTED_NODE: readonly (readonly [number, number, number])[] = [
  [24, 22, 1],
  [26, 13, 0],
];

/** Three-part numeric format of a stable Node version; prerelease suffixes and leading zeros do not match. */
const NODE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The human-readable Node requirement used in messages. */
export const WANTED_NODE_TEXT = "24.22.1 or later below 25, or 26.13.0 or later below 27";

/** Whether a version without a leading v is a stable release in SUPPORTED_NODE; no side effects, does not throw, needs no lock or transaction. */
export function isWantedNode(version: string): boolean {
  const match = NODE_VERSION.exec(version);
  if (match === null) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return SUPPORTED_NODE.some(([m, n, p]) => major === m && (minor > n || (minor === n && patch >= p)));
}
