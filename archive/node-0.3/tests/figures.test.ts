import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFigures } from "../scripts/figures.ts";

test("SVG figures in docs/images match scripts/figures.ts", () => {
  assert.deepEqual(checkFigures(), []);
});
