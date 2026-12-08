/**
 * Matches `engines` in the root package.json. 24.22.1 is the first 24 release with V8's fix for a JSON.parse defect:
 * after an object key holding a backslash, a later escaped key of the same decoded length can come back as that
 * earlier key (nodejs/node#66916). 25 is an odd release, no longer supported upstream.
 */
const SUPPORTED_NODE: readonly (readonly [number, number, number])[] = [
  [24, 22, 1],
  [26, 13, 0],
];

const NODE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const WANTED_NODE_TEXT = "24.22.1 or later below 25, or 26.13.0 or later below 27";

export function isWantedNode(version: string): boolean {
  const match = NODE_VERSION.exec(version);
  if (match === null) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return SUPPORTED_NODE.some(([m, n, p]) => major === m && (minor > n || (minor === n && patch >= p)));
}
