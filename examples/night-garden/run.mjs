#!/usr/bin/env node
// A self-contained exercise using only the distributable CLI and synthetic text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "../../bin/business-wiki-oss.mjs");
const home = mkdtempSync(join(tmpdir(), "night-garden-"));
const desk = join(home, "Print room"), gallery = join(home, "Gallery");
const env = {
  HOME: home, PATH: dirname(process.execPath) + ":/usr/bin:/bin", TMPDIR: home,
  LANG: "en_US.UTF-8", BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
};
const run = (cwd, args, input) => JSON.parse(execFileSync(process.execPath, [cli, ...args],
  { env, cwd, input, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, timeout: 30_000 }));
try {
  for (const cwd of [desk, gallery]) {
    mkdirSync(cwd, {mode:0o700});
    assert.equal(run(cwd, ["init","--repos","none"]).created, true);
  }
  const source = name => run(desk, ["ingest-external","--stdin","--title","Night Garden","--source-uri","https://example.org/exhibits/night-garden"],
    readFileSync(join(here,name))).sources[0];
  const first = source("proof.md");
  assert.equal(first.inserted,true);
  assert.equal(source("proof.md").inserted,false);
  const query = ["search","risograph","--json","--no-record"];
  const hits = run(desk,query);
  assert(hits.sources.some(x=>x.source_id===first.source_id));
  assert.equal(run(gallery,query).sources.length,0);
  const read = (cwd,id) => run(cwd, ["context","source",id,"--no-record"]);
  const evidence = read(desk,first.source_id);
  assert.match(evidence.text,/east wall/);
  const second = source("revision.md");
  assert.notEqual(first.source_id,second.source_id);
  assert.match(read(desk,second.source_id).text,/north wall/);
  assert.equal(read(desk,first.source_id).content_hash,evidence.content_hash);
  const archive = join(home,"night-garden.bwk");
  run(desk,["export","--output",archive]);
  const preview = () => run(gallery,["import",archive]);
  const initial = preview();
  assert.equal(initial.safe_to_apply,true);
  assert.equal(initial.plan.new_sources,2);
  assert.equal(run(gallery,query).sources.length,0);
  const apply = receipt => run(gallery,["import",archive,"--apply","--preview-id",receipt.preview_id]);
  assert.equal(apply(initial).inserted_sources,2);
  const again = preview();
  assert.equal(again.plan.duplicate_sources,2);
  assert.equal(apply(again).inserted_sources,0);
  assert.equal(read(gallery,first.source_id).content_hash,evidence.content_hash);
  const restored = read(gallery,second.source_id);
  assert.match(restored.text,/north wall/);
  const call = {jsonrpc:"2.0",id:1,method:"tools/list",params:{}};
  const tools = run(gallery,["mcp"],JSON.stringify(call)+"\n").result.tools;
  assert.equal(tools.length,7);
  assert(!tools.some(t=>t.name==="business_wiki_remember"));
  console.log("Night Garden · two revisions, one duplicate ignored, two workspaces.");
  console.log("Original evidence:", evidence.text.trim().split("\n").at(-1));
  console.log("Restored revision:", restored.text.trim().split("\n").at(-1));
  console.log("Verified preview, idempotent import, content hash and seven read-only MCP tools.");
  console.log("The example reads raw sources. Compiling reviewed pages requires your own configured Agent.");
} finally {
  rmSync(home,{recursive:true,force:true});
}
