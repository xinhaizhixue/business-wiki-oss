import assert from "node:assert/strict";
import test from "node:test";
import { actionMatcher, buildDirectory, scopedActions } from "../src/context-directory.js";
import { aliases, mentionedLiteral, normalizedName } from "../src/context-identity.js";
import { matchingTokenPositions, searchBlob, searchTokens } from "../src/util.js";
import { searchTokens as lexicalTokens } from "../src/retrieval.js";

// Compare with the pre-upgrade index format, independently of the optimized
// scanner. A deployed library can contain search blobs made by either version.
function previousTokens(value: string): string[] {
  const text = value.normalize("NFKC").toLocaleLowerCase();
  const tokens = new Set<string>();
  for (const [word] of text.matchAll(/[a-z0-9][a-z0-9_.:/-]*/gi)) {
    if (word.length > 1) tokens.add(word);
    for (const part of word.split(/[_.:/-]+/)) if (part.length > 1 && !/^\d+$/.test(part)) tokens.add(part);
  }
  for (const [han] of text.matchAll(/\p{Script=Han}+/gu)) {
    for (let i = 1; i < han.length; i++) tokens.add(han.slice(i - 1, i + 1));
    if (han.length <= 8) tokens.add(han);
  }
  return [...tokens];
}

const pieces = [
  "", "x/123.45/a", "a", "a.", "AB_12:x--a", "abc:def.xyz\\/v2/...", "/dev/Reg/2.1", "002", "０１２",
  "Ｖｅｒｉｆｙ　α", "ÇaĞ", "Iİí", "K", "ﬁ", "ﬃ", "é", "e\u0301", "ß", "支", "网关", "发布版本",
  "一二三四五六七八", "一二三四五六七八九", "𠀀环境𠀀", "〇", "\n", "。", "：", "  ", "、", "🙂", "终", "v1.0.3",
];

test("index terms and task hits retain mixed-script token boundaries, duplicates and query order", () => {
  const fields = pieces.flatMap(left => pieces.map(right => left + right + left));
  const queries = ["", "123", "abc AB 002", "部署网关 终 𠀀", "123.45", pieces.toReversed().join(" ")];
  const dictionaries = queries.map(q => new Map(previousTokens(q).map((word, i) => [word, i])));
  for (const field of fields) {
    const tokens = previousTokens(field);
    assert.deepEqual(searchTokens(field), tokens);
    assert.equal(searchBlob(field), field + "\n" + tokens.join(" "));
    for (const map of dictionaries) {
      const expected = [...map].filter(([word]) => tokens.includes(word)).map(([, index]) => index);
      assert.deepEqual(matchingTokenPositions(field, map), expected);
    }
  }
});

test("bounded lexical scoring preserves original order and stops after 64 distinct terms", () => {
  function previous(value: string) {
    const text = value.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
    const all: string[] = [];
    for (const [name] of text.matchAll(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/g)) {
      all.push(name, ...name.split(/[._/-]+/).filter(part => part.length > 1));
    }
    for (const [han] of text.matchAll(/[\p{Script=Han}]+/gu)) {
      if (han.length <= 4) all.push(han);
      for (let i = 1; i < han.length; i++) all.push(han.slice(i - 1, i + 1));
    }
    return [...new Set(all)].slice(0, 64);
  }
  const ids = Array.from({ length: 180 }, (_, i) => `part${i}`);
  const han = Array.from({ length: 90 }, (_, i) => String.fromCharCode(0x4e00 + i)).join("");
  const fields = pieces.flatMap(left => pieces.map(right => left + right + left));
  fields.push(ids.join("."), han + ids.join(" "), "repeat ".repeat(5000) + han, "🙂", "ß", han);
  for (const n of [61, 62, 63, 64, 65]) fields.push(ids.slice(0, n).join(" ") + " foo-bar 𠀀说明 " + han);
  for (const text of fields) assert.deepEqual(lexicalTokens(text), previous(text));
});

test("large queries preserve late terms, numeric identifiers and all distinct positions", () => {
  for (const n of [1, 47, 48, 49, 160, 251]) {
    const terms = Array.from({ length: n }, (_, i) => "t" + i);
    const positions = new Map(terms.map((word, i) => [word, i]));
    assert.deepEqual(matchingTokenPositions(terms.toReversed().join(" "), positions), [...positions.values()]);
    assert.deepEqual(matchingTokenPositions("x".repeat(7400) + " t" + (n - 1), positions), [n - 1]);
    assert.deepEqual(matchingTokenPositions("prefix-t0suffix /yt0", positions), []);
  }
  assert.deepEqual(matchingTokenPositions("v2.1234/5678", new Map([["1234", 0], ["5678", 1]])), []);
  assert.deepEqual(matchingTokenPositions("1234 1234", new Map([["1234", 8]])), [8]);
});

test("scoped action names match the complete dictionary including ambiguous, excluded and Unicode aliases", () => {
  const directory = buildDirectory([]);
  directory.actions = [
    ["one", [{ id: "change", aliases: ["调整", "ＯＰＳ   API", "ΟΣ", "smoke.test"] }, { id: "review", aliases: [] }], 1],
    ["two", [{ id: "ensure", aliases: ["调整", "ops api", "调整", "review", "smoke.test"] }], 1],
    ["three", [{ id: "foreign", aliases: ["调整", "ship", "verify"] }], 1],
  ];
  for (const list of [[], ["one"], ["two"], ["two", "one"], ["three", "one", "two"]]) {
    const scoped = new Set(list);
    const all = aliases(directory.actions.flatMap(([slug, items]) => scoped.has(slug) ? items : []));
    for (const q of ["调整", "release", "OPS API", "Ops  Api", "smoke.test", "smoke.test-x", "οσ", "review", "ship"]) {
      const query = normalizedName(q);
      const expected = [...all].filter(([key]) => mentionedLiteral(key, query));
      assert.deepEqual([...scopedActions(directory, scoped, actionMatcher(query))], expected);
      const requested = ["ＲＥＶＩＥＷ", q, "unknown"];
      const keys = new Set(requested.map(normalizedName));
      assert.deepEqual([...scopedActions(directory, scoped, actionMatcher("", requested))], [...all].filter(([key]) => keys.has(key)));
    }
  }
});
