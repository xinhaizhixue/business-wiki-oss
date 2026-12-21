import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const built = buildSync({
  entryPoints: [fileURLToPath(new URL("../../../ui/src/display.ts", import.meta.url))],
  platform: "browser", format: "esm", bundle: true, write: false,
}).outputFiles[0]!;
const { renderInline }: { renderInline: (input: string) => string } =
  await import("data:text/javascript;base64," + Buffer.from(built.contents).toString("base64"));

test("inline formatting keeps replacement syntax and internal-looking words literal", () => {
  assert.equal(renderInline("BUSINESSWIKIINLINE0TOKEN `cost$&total`"),
    "BUSINESSWIKIINLINE0TOKEN <code>cost$&amp;total</code>");
  assert.equal(renderInline("`https://example.invalid/` `$1$$`"),
    "<code>https://example.invalid/</code> <code>$1$$</code>");
  assert.equal(renderInline("`<b>` & <i>"), "<code>&lt;b&gt;</code> &amp; &lt;i&gt;");
});

test("labeled and bare links preserve queries and punctuation without accepting credentials", () => {
  const uri = "https://example.invalid/?a=$&b=2";
  const encoded = "https://example.invalid/?a=$&amp;b=2";
  const link = '<a href="' + encoded + '" target="_blank" rel="noopener noreferrer">';
  assert.equal(renderInline("[<label>](" + uri + ") " + uri + "。"),
    link + "&lt;label&gt;</a> " + link + encoded + "</a>。");
  assert.doesNotMatch(renderInline("[ref](https://user@example.invalid/path) file:///a"), /<a /);
});

test("formatting a long source never interprets output as additional input", () => {
  const line = "BUSINESSWIKIINLINE1TOKEN `BUSINESSWIKIINLINE2TOKEN` ";
  assert.equal(renderInline(line.repeat(2000)),
    "BUSINESSWIKIINLINE1TOKEN <code>BUSINESSWIKIINLINE2TOKEN</code> ".repeat(2000));
});
