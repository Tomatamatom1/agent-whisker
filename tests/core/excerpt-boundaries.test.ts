import assert from "node:assert/strict";
import { test } from "node:test";
import { densestStart, densestWord, excerptWithin } from "../../packages/core/src/excerpt.ts";

const space = "meadow ".repeat(50);

test("a word inside another word does not hide the token from either excerpt mode", () => {
  for (const [prefix, word] of [
    ["Scatter around.", "cat"],
    ["Video playback.", "id"],
    ["Longitude and longish words.", "long"],
    ["Catnip and bobcat.", "cat"],
  ] as const) {
    const before = `${prefix} ${space}`;
    const text = `${before}${word} lives here.`;
    assert.equal(densestStart(text, [word], 30), before.length);
    for (const whole of [false, true]) {
      const excerpt = excerptWithin(text, [word], 40, whole);
      assert.ok(excerpt);
      assert.ok(excerpt.includes(`${word} lives here.`), excerpt);
      assert.ok(Buffer.byteLength(excerpt) <= 40);
    }
  }
});

test("accent-insensitive hits map back to the original code points and byte budget", () => {
  for (const [query, token] of [
    ["cafe", "café"],
    ["café", "CAFE"],
    ["cafe", "cafe\u0301"],
    ["naive", "naïve"],
    ["flower", "ﬂower"],
  ] as const) {
    const before = `🚲 Decaf flowerbed naïveté. ${space}e\u0301 `;
    const text = `${before}${token} now.`;
    assert.deepEqual(densestWord(text, [query], 30), { at: [...before].length, length: [...token].length });
    const bytes = Buffer.byteLength(`…${token}`);
    assert.equal(excerptWithin(text, [query], bytes), `…${token}`);
    assert.equal(excerptWithin(text, [query], bytes - 1), null);
  }
});

test("complete aliases and quoted phrases beat embedded forms beside CJK text", () => {
  for (const [query, decoy, token] of [
    ["parseHTTPResponse", "parseHTTPResponseV2", "parse_http_response"],
    ["parse_http_response", "reparse_http_response", "parseHTTPResponse"],
    ["parseHTTPResponse", "parseHTTPResponseV2", "parse HTTP response"],
    ['"cat nap"', "bobcat nap", "cat nap"],
    ["ID", "Video playback", "ＩＤ"],
    ["缓存失效", "清理缓存后令牌失效", "缓存失效"],
  ] as const) {
    const before = `${decoy} ${space}查找`;
    const text = `${before}${token}的位置`;
    assert.deepEqual(densestWord(text, [query], 30), { at: [...before].length, length: [...token].length });
  }
});

test("only whole occurrences vote, including later occurrences of an already located word", () => {
  const prefix = `cat ${space}scatter id ${space}`;
  const text = `${prefix}cat id`;
  assert.equal(densestStart(text, ["cat id"], 24), prefix.length);
  assert.equal(densestStart(text, ["cat", "id"], 24), prefix.length);
  assert.equal(densestStart(`Scatter ${space}id`, ["cat id"], 24), `Scatter ${space}`.length);
  assert.equal(densestStart("Video user_id", ["id"], 24), 11);
  assert.equal(densestWord("CA: Scatter, bobcat and catnip.", ["cat"], 30), null);
  assert.deepEqual(densestWord("清理缓存，令牌失效。", ["缓存失效"], 24), { at: 2, length: 2 });
});
