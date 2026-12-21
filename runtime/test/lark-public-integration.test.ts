// Native protocol fixtures exercise subprocesses, isolation and storage on the
// actual runtime. They do not prove an external tenant has granted these scopes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { collectLark, collectLarkAll, collectorPlan, importLarkDocument, listLarkGroups, setLarkEnabled, setLarkGroupMode } from "../src/lark.js";
import { Store } from "../src/store.js";

async function fixture(t: TestContext, brand: "feishu" | "lark" = "lark") {
  const root = mkdtempSync(join(tmpdir(), "wiki-lark-protocol-"));
  const machine = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(root, "machine");
  t.after(() => {
    if (machine === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
    else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const config = loadConfig(String(initializeWorkspace(workspace, { rootsMode: "none", agentProvider: "traex" }).brain_home));
  const native = join(root, "fixture-native.cjs"), selector = join(root, "fixture-selector.cjs");
  const log = join(root, "calls.jsonl"), settings = join(root, "switches.json");
  const domain = brand === "lark" ? "larksuite.com" : "feishu.cn";
  const set = (mode: string) => writeFileSync(settings, JSON.stringify({ mode, domain }));
  set("normal");
  writeFileSync(native, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const { mode, domain } = JSON.parse(fs.readFileSync(${JSON.stringify(settings)}));
const args = process.argv.slice(2), key = args.slice(0, 2).join(" ");
const opt = name => args.includes(name) ? args[args.indexOf(name)+1] : null;
const page = opt("--page-token"), link = "https://museum." + domain;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ key, args }) + "\\n");
if (opt("--as") !== "user" || opt("--format") !== "json") process.exit(7);
const bad = error => { console.log(JSON.stringify({ok:false, error})); process.exit(1); };
let data;
if (key === "drive +search") {
  data = page ? {results:[{result_meta:{token:"book",owner_name:"Ada Example",url:link+"/docx/book?chapter=2&access_token=never#access_token=never"}}],has_more:false}
    : {results:[],has_more:true,page_token:"next"};
} else if (key === "docs +fetch") {
  if (mode === "scope") bad({type:"authorization",subtype:"missing_scope",code:99991672,missing_scopes:["docs:document.content:read"]});
  if (mode === "private") bad({type:"permission",subtype:"permission_denied"});
  const part = opt("--doc");
  data = {document:{document_id:part,revision_id:mode==="revised"?"2":"1",title:"Exhibition document",content:
    part === "notes" ? "Minutes require curator review." : part.startsWith("https://") ? "Manual museum reading list." : "Archive the catalogue before opening. "+(mode==="revised"?"Review paintings.":"Review books.")}};
} else if (key === "im +chat-list") {
  const muted = args.includes("--exclude-muted");
  data = {filter:muted && mode!=="no-proof"?{applied:"exclude_muted"}:{},chats:page?
    [{chat_id:"oc_gallery42",name:"Gallery"}]:muted?[]:[{chat_id:"oc_quietroom",name:"Quiet room"}],
    has_more:!page,page_token:page?"":"next"};
} else if (key === "im +messages-search") {
  const group = opt("--chat-type") === "group", chat = group ? opt("--chat-id") : "oc_personal";
  if (opt("--exclude-sender-type") !== "bot" || (group && !chat)) process.exit(8);
  const item = {chat_id:mode === "mismatch"?"oc_outside":chat,chat_type:group?"group":"p2p",
    message_id:group?"om_public42":"om_direct42",sender:{name:"Taylor Example",sender_type:"user"},
    chat_name:group?"Gallery":"Correspondence",content:{text:group?"Check daylight exposure.":"Use the museum archive code."},
    message_app_link:"https://applink."+domain+"/client/chat/open?open_chat_id="+chat};
  data = {messages:[item,{...item,message_id:"om_robot123",sender:{sender_type:"app"},content:{text:"DO_NOT_KEEP_AUTOMATION"}}],has_more:false};
} else if (key === "vc +search") {
  data = {items:[{meeting_id:"museum-session",meta_data:{app_link:link+"/vc/session"}}],has_more:false};
} else if (key === "vc +detail") {
  data = {meetings:[{meeting_id:"museum-session",topic:"Museum programme",end_time:"2026-01-02T15:30:00Z",
    ...(mode==="note"?{note_id:"record"}:mode==="empty"?{}:{minute_token:"sampleminute"})}]};
} else if (key === "note +detail") {
  data = {note:{note_doc_token:"notes"}};
} else if (key === "minutes +detail") {
  const dir = opt("--output-dir");
  if (!dir || path.isAbsolute(dir) || dir.split(path.sep).includes("..") || !args.includes("--transcript") || (fs.statSync(dir).mode & 0o077)) process.exit(9);
  if (mode==="processing") {
    console.log(JSON.stringify({ok:false,data:{minutes:[{status:"processing",retryable:true,error:"pending"}]}}));
    process.exit(1);
  }
  const file = path.join(dir,"transcript.txt");
  if (mode==="symlink") fs.symlinkSync(${JSON.stringify(settings)},file);
  else fs.writeFileSync(file,"Archive meeting transcript includes humidity rotation.");
  data={minutes:[{minute_token:"sampleminute",artifacts:{summary:"Rotate displays.",transcript_file:mode==="foreign"?${JSON.stringify(settings)}:file}}]};
} else process.exit(10);
console.log(JSON.stringify({ok:true,identity:mode==="wrong-identity"?"bot":"user",data}));
`, { mode: 0o700 });
  writeFileSync(selector, `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0,"utf8");
const packet = JSON.parse(input.split("<lark_candidates>").pop().split("</lark_candidates>")[0]);
const selections = packet.candidates.map((item,i) => ({candidate_id:item.candidate_id,
  title:"Museum protocol " + item.kind + i, relevance_reason:"Reusable museum catalogue policy",
  business_tags:["museum"],memory_scope:"workspace",retention:"durable",retention_until:"",redact_terms:[]}));
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message")+1],JSON.stringify({selections}));
`, { mode: 0o700 });
  await setLarkEnabled(config, true);
  config.lark_collector = { lark_cli_executable: native, settle_minutes: 0, meeting_settle_minutes: 0 };
  config.traex = { executable: selector, output_validation_retries: 0 };
  const configPath = join(config._brain_home, "config.json");
  const document = JSON.parse(readFileSync(configPath, "utf8"));
  document.lark_collector = config.lark_collector;
  writeFileSync(configPath, JSON.stringify(document), { mode: 0o600 });
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const db = store.connect();
  t.after(() => db.close());
  const calls = (): Array<{ key: string; args: string[] }> => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const all = () => db.prepare("SELECT original_uri,extracted_text,metadata_json FROM sources ORDER BY id").all();
  const checkFiles = () => {
    assert.equal(existsSync(join(workspace, "minutes")), false);
    assert.deepEqual(readdirSync(join(config._brain_home, "state")).filter(name => name.startsWith("lark-minutes-")), []);
  };
  return { config, store, set, domain, calls, all, checkFiles };
}

for (const brand of ["feishu", "lark"] as const) {
  test(`synthetic ${brand} CLI covers all four streams, pagination, stable attribution, revisions and document import`, async t => {
    const { config, store, domain, calls, all, set, checkFiles } = await fixture(t, brand);
    const response = await collectLarkAll(config, store);
    assert.equal(response.code, 0, JSON.stringify(response.result));
    assert.equal(response.result.new_sources, 4);
    const rows = all();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      const metadata = JSON.parse(String(row.metadata_json));
      assert(new URL(metadata.source_url).hostname.endsWith("." + domain));
      assert.match(metadata.source_label, brand === "lark" ? /Lark/ : /飞书/);
      assert.doesNotMatch(String(row.metadata_json), /access_token|never/);
      assert.doesNotMatch(String(row.original_uri), /oc_gallery42|om_public42|sampleminute/);
      assert.doesNotMatch(String(row.extracted_text), /DO_NOT_KEEP_AUTOMATION|transcript\.txt|sampleminute/);
    }
    assert.match(JSON.stringify(rows), /humidity rotation/);
    assert.match(JSON.stringify(rows), /Ada Example/);
    assert.match(JSON.stringify(rows), /Taylor Example/);
    assert.equal(calls().filter(item => item.key === "drive +search").length, 2);
    assert.equal(calls().filter(item => item.key === "im +chat-list").length, 2);
    assert(calls().some(item => item.key === "im +messages-search" && item.args.includes("oc_gallery42")));
    assert(!calls().some(item => item.args.includes("oc_quietroom")));
    checkFiles();
    assert.equal((await collectLark(config, store, { streams: ["docs.opened"] })).result.new_sources, 0);
    set("revised");
    assert.equal((await collectLark(config, store, { streams: ["docs.opened"] })).result.new_sources, 1);
    assert.match(JSON.stringify(all()), /Review paintings/);
    const document = "https://museum." + domain + "/docx/manual?access_token=never";
    await importLarkDocument(config, store, document);
    assert(!calls().some(call => JSON.stringify(call.args).includes("access_token")));
    const before = calls().length;
    await assert.rejects(importLarkDocument(config, store, "https://museum." + domain + ".example.org/docx/manual"), /document URL/);
    await assert.rejects(importLarkDocument(config, store, "--profile"), /document URL/);
    assert.equal(calls().length, before);
    const manual = all().map(item => JSON.parse(String(item.metadata_json))).find(meta => meta.ingest_mode === "explicit-lark-import");
    assert.equal(manual.source_url, "https://museum." + domain + "/docx/manual");
    set("private");
    await assert.rejects(importLarkDocument(config, store, document), /refused/);
  });
}

test("missing application scopes retain the exact window while individual private files can be skipped", async t => {
  const { config, store, set, all } = await fixture(t);
  set("scope");
  const first = await collectLark(config, store, { streams: ["docs.opened"] });
  assert.equal(first.code, 2);
  assert.deepEqual(first.result.error_categories, ["permission"]);
  const plan = () => (collectorPlan(config, store, ["docs.opened"]).plans as Array<{ resumed: boolean; window: object }>)[0]!;
  const retained = plan();
  assert.equal(retained.resumed, true);
  set("wrong-identity");
  assert.deepEqual((await collectLark(config, store, { streams: ["docs.opened"] })).result.error_categories, ["auth"]);
  assert.deepEqual(plan().window, retained.window);
  assert.deepEqual(all(), []);
  set("private");
  const privateDoc = await collectLark(config, store, { streams: ["docs.opened"] });
  assert.equal(privateDoc.code, 0);
  assert.equal(privateDoc.result.inaccessible, 1);
  assert.equal(plan().resumed, false);
  set("normal");
  assert.equal((await collectLark(config, store, { streams: ["docs.opened"] })).result.new_sources, 1);
});

test("muted groups require filter proof and explicit selections do not expand to unrelated chats", async t => {
  const { config, store, set, calls, all } = await fixture(t);
  set("no-proof");
  const blocked = await collectLark(config, store, { streams: ["im.group"] });
  assert.deepEqual(blocked.result.error_categories, ["configuration"]);
  assert(!calls().some(item => item.key === "im +messages-search"));
  set("normal");
  const groups = listLarkGroups(config);
  assert.equal(groups.find(chat => chat.chat_id === "oc_quietroom")?.muted, true);
  setLarkGroupMode(config, "selected", ["oc_quietroom"]);
  set("mismatch");
  assert.deepEqual((await collectLark(config, store, { streams: ["im.group"] })).result.error_categories, ["configuration"]);
  assert.deepEqual(all(), []);
  set("normal");
  assert.equal((await collectLark(config, store, { streams: ["im.group"] })).result.new_sources, 1);
  const searches = calls().filter(item => item.key === "im +messages-search");
  assert(searches.every(item => item.args.includes("oc_quietroom") && !item.args.includes("oc_gallery42")));
  assert.throws(() => setLarkGroupMode(config, "selected", ["oc_outside"]), /active membership/);
});

test("meeting note, processing, absent artifacts and untrusted transcript paths stay distinct", async t => {
  const { config, store, set, all, checkFiles } = await fixture(t);
  const run = async (mode: string) => { set(mode); return collectLark(config, store, { streams: ["vc.ended"] }); };
  for (const mode of ["foreign", "symlink", "processing"]) {
    const failed = await run(mode);
    assert.equal(failed.code, 2);
    assert.deepEqual(failed.result.error_categories, [mode === "processing" ? "transient" : "parse"]);
    assert.equal((collectorPlan(config, store, ["vc.ended"]).plans as Array<{ resumed: boolean }>)[0]?.resumed, true);
    assert.deepEqual(all(), []);
    checkFiles();
  }
  const empty = await run("empty");
  assert.equal(empty.code, 0);
  assert.equal(empty.result.new_sources, 0);
  assert.equal((await run("note")).result.new_sources, 1);
  assert.match(JSON.stringify(all()), /curator review/);
  checkFiles();
});

test("an ambient shared chat identity cannot read the host's native documents or start its collector", async t => {
  const { config, store, calls } = await fixture(t);
  const prev = process.env.BUSINESS_WIKI_OSS_SHARED_HOST;
  process.env.BUSINESS_WIKI_OSS_SHARED_HOST = "1";
  try {
    await assert.rejects(importLarkDocument(config, store, "synthetic"), /trusted host/);
    await assert.rejects(collectLarkAll(config, store), /trusted host/);
    await assert.rejects(setLarkEnabled(config, false), /trusted host/);
    assert.throws(() => listLarkGroups(config), /trusted host/);
    assert.throws(() => setLarkGroupMode(config, "unmuted", []), /trusted host/);
    assert.deepEqual(calls(), []);
  } finally {
    if (prev === undefined) delete process.env.BUSINESS_WIKI_OSS_SHARED_HOST;
    else process.env.BUSINESS_WIKI_OSS_SHARED_HOST = prev;
  }
});
