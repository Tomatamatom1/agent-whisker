// How store.documentsAt finds a document by a path typed on Windows: a home in drive or share form names the same file
// in any case and with either separator, `~\` is the home as `~/` is, and a relative source shown with `/` may be
// typed with `\`; a sibling whose name begins with the home's is outside it, and a POSIX home stays case-sensitive.
// The Windows home is made up on every platform: documentsAt reads only the store, never the file.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { locationAt } from "../../packages/core/src/sources.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { newStore, tempDir } from "./store-helpers.ts";

test("locationAt: a Windows home matches in any case and either separator, a POSIX home exactly", () => {
  const home = "C:\\Users\\me";
  for (const path of [
    "c:\\users\\me\\Notes\\sub\\a.md",
    "C:/Users/me/Notes/sub/a.md",
    "C:\\USERS\\ME\\Notes\\sub\\a.md",
    "~\\Notes\\sub\\a.md",
    "~/Notes/sub/a.md",
    "Notes\\sub\\a.md",
    "Notes/sub/a.md",
  ]) {
    const at = locationAt(path, home);
    assert.equal(at.label, "~/Notes/sub/a.md", path);
    assert.equal(at.absolute, "C:\\Users\\me\\Notes\\sub\\a.md", path);
  }
  assert.equal(
    locationAt("c:\\users\\me\\notes\\a.md", "C:\\Users\\me\\").label,
    "~/notes/a.md",
    "a trailing \\ on home",
  );
  assert.equal(locationAt("C:\\Users\\me2\\a.md", home).label, "C:\\Users\\me2\\a.md", "a sibling is outside home");
  assert.equal(locationAt("D:/data/a.md", home).label, "D:\\data\\a.md");
  assert.equal(locationAt("\\\\NAS\\Home\\me\\a.md", "\\\\nas\\home\\me").label, "~/a.md", "a share home");
  assert.equal(locationAt("c:\\a.md", "C:\\").label, "~/a.md", "a drive root home");
  assert.equal(locationAt("a.md", "C:\\").absolute, "C:\\a.md");

  assert.equal(locationAt("/home/me/Notes/a.md", "/home/me").label, "~/Notes/a.md");
  assert.equal(locationAt("/home/Me/Notes/a.md", "/home/me").label, "/home/Me/Notes/a.md", "POSIX keeps case");
  assert.equal(locationAt("/home/me2/a.md", "/home/me/").label, "/home/me2/a.md");
  assert.equal(locationAt("~\\a.md", "/home/me").label, "~/a.md", "`~\\` is home on POSIX too");
  assert.equal(locationAt("odd\\name.md", "/home/me").label, "~/odd\\name.md", "a POSIX name may hold a backslash");
});

test("documentsAt finds a user document by a Windows path in another case, `~\\`, or a relative path with `\\`", (t: TestContext) => {
  const dir = realpathSync(tempDir(t));
  const store = openStore({ home: newStore(dir), yieldCheck: false });
  t.after(() => store.close());
  const files = join(dir, "files");
  mkdirSync(join(files, "Notes", "sub"), { recursive: true });
  const file = join(files, "Notes", "sub", "a.md");
  writeFileSync(file, "# A\n\nText.\n");
  // Stored as this device's `~/Notes/sub/a.md`, which a Windows home names just as well.
  store.ingestFile({ scope: "user", tier: "open", path: file, docKind: "note" }, { homeDir: files });
  const at = (path: string, homeDir: string) =>
    store.documentsAt({ scopes: ["user"], maxTier: "open", path, homeDir }).map((d) => d.source);
  const windowsHome = "C:\\Users\\me";
  for (const path of [
    "c:\\users\\me\\Notes\\sub\\a.md",
    "~\\Notes\\sub\\a.md",
    "Notes\\sub\\a.md",
    "C:/Users/ME/Notes/sub/a.md",
  ]) {
    assert.deepEqual(at(path, windowsHome), ["Notes/sub/a.md"], path);
  }
  assert.deepEqual(at("C:\\Users\\me2\\Notes\\sub\\a.md", windowsHome), [], "a sibling of home is not home");
  assert.deepEqual(at(file, files), ["Notes/sub/a.md"]);
  assert.deepEqual(at("~/Notes/sub/a.md", files), ["Notes/sub/a.md"]);
  assert.deepEqual(at("~/notes/sub/a.md", files), [], "a POSIX-form home stays case-sensitive");
});
