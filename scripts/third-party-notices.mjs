#!/usr/bin/env node
/** Offline inventory from esbuild's actual inputs. No registry or account access. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = file => readFileSync(join(root, file), "utf8");
const inputs = JSON.parse(read("runtime/dist/bundle-inputs.json"));
const lock = JSON.parse(read("package-lock.json")).packages;
const dirs = new Set();
for (const input of inputs) {
  if (!input.includes("node_modules/")) continue;
  const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  assert(match && !match[1].includes("..") && match[1].startsWith("node_modules/"), "unsupported bundle input " + input);
  dirs.add(match[1]);
}
assert(dirs.has("node_modules/@hyzyla/pdfium"));
const sha = createHash("sha256").update(readFileSync(join(root, "node_modules/@hyzyla/pdfium/dist/pdfium.wasm"))).digest("hex");
assert.equal(sha, "71aec412a303a0405baee21c3d6d3f30ad2033dc02444130fe476be3976e2d09", "Review the new PDFium binary and refresh third_party/pdfium.txt");
const approved = new Set(["MIT","ISC","BSD-2-Clause","BSD-3-Clause","(MIT OR GPL-3.0-or-later)","(MIT AND Zlib)"]);
const lines = [
  "# Third-party notices", "",
  "Business Wiki's own license is in LICENSE. The bundled JavaScript is built from the following packages. These projects retain their respective copyrights. JSZip is used under its MIT option. The build preserves legal comments and bundles source modules into one file. See the final sections for browser helpers, PDFium, and its dependencies.", "",
  "The @nodable/entities license is from the [matching upstream source](https://github.com/nodable/val-parsers/blob/ac48e7ea591da372be023a481875c747535812b3/LICENSE). The isarray license is included in its README.", "",
  "| Package | Version | SPDX expression |", "| --- | --- | --- |",
];
const texts = [];
const expectedNotices = [];
function section(title, notice) {
  assert(notice?.trim().length > 120, "missing license for " + title);
  // Some upstream texts use their own tilde fences, including the PDFium notices.
  // Keep the entire text literal without escaping or rewriting upstream links.
  const body = notice.trimEnd().replace(/\r\n/g, "\n");
  const width = (body.match(/~+/g) ?? []).reduce((size, run) => Math.max(size, run.length + 1), 4);
  const fence = "~".repeat(width);
  expectedNotices.push(body.replace(/[ \t]+$/gm, ""));
  texts.push("## " + title, "", fence + "text", body, fence, "");
}
for (const dir of [...dirs].sort()) {
  const { name, version, license } = JSON.parse(read(dir + "/package.json"));
  assert.equal(lock[dir]?.version, version);
  assert.equal(lock[dir].license, license);
  assert(approved.has(license), "review license for " + name);
  lines.push(`| [${name}](https://www.npmjs.com/package/${name}/v/${version}) | ${version} | ${license} |`);
  const files = readdirSync(join(root,dir)).filter(x=>/^(?:licen[sc]e|notice|copying|copyright)(?:\..*)?$/i.test(x)).sort();
  let notice = files.map(f=>read(dir + "/" + f)).join("\n\n");
  if (name === "@nodable/entities") {
    assert.equal(version, "3.1.0", "renew the matching upstream license");
    notice = read("third_party/nodable-entities.txt");
  }
  if (name === "isarray") notice = read(dir + "/README.md").split("## License\n")[1]?.replaceAll("&lt;","<").replaceAll("&gt;",">");
  if (name === "jszip") notice = notice.split("\nGPL version 3")[0];
  if (name === "pako") notice += "\n\n" + read(dir + "/lib/zlib/inflate.js").split("\nvar utils")[0].split(";\n")[1];
  if (name === "jpeg-js") {
    notice += "\n\nThe JPEG encoder and decoder also carry these notices. The full Apache 2.0 text is included below.\n";
    for (const file of ["encoder","decoder"]) {
      const src = read(dir + "/lib/" + file + ".js");
      const i = src.indexOf("Copyright");
      assert(i >= 0 && src.indexOf("*/",i) > i);
      notice += "\n" + src.slice(i,src.indexOf("*/",i)) + "\n";
    }
  }
  section(name + " " + version, notice);
}
section("Vite browser helper " + lock["node_modules/vite"].version, read("node_modules/vite/LICENSE.md").split("# Licenses of bundled dependencies")[0]);
section("PDFium WebAssembly and build components", "Binary SHA-256 " + sha + "\n\n" + read("third_party/pdfium.txt"));
const output = [...lines,"",...texts].join("\n").replace(/[ \t]+$/gm,"");
// Re-read the first valid closing fence for every section. An internal closer
// would truncate the literal text and expose upstream links in rendered Markdown.
const blocks = output.matchAll(/^(~{4,})text\n([\s\S]*?)\n {0,3}\1~*$/gm);
assert.deepEqual(Array.from(blocks, match => match[2]), expectedNotices, "truncated third-party notice");
if (process.argv.includes("--write")) writeFileSync(join(root,"THIRD_PARTY_NOTICES.md"),output);
else if (read("THIRD_PARTY_NOTICES.md") !== output)
  throw new Error("Notices changed. Review dependency licenses and run npm run notices.");
console.log("Validated " + dirs.size + " bundled JavaScript packages, Vite helper and PDFium notices.");
