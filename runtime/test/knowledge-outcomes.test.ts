import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { AgentRunner } from "../src/agent.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { knowledgeValueReport } from "../src/intelligence.js";
import { assessKnowledgeUse, bindOutcomeBatch, outcomePacket, parseOutcomeTranscript, readOutcomeTranscript, validateOutcome, type OutcomePacket } from "../src/knowledge-outcomes.js";
import { Store } from "../src/store.js";
import { Pipeline } from "../src/pipeline.js";
import { Worker } from "../src/worker.js";

let root: string;
let store: Store;
let started: number;
const session = "outcome-fixture-session";
const slug = "release-procedure";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bw-outcome-"));
  const initialized = initializeWorkspace(root, { rootsMode: "none", agentProvider: "codex" });
  store = new Store(loadConfig(String(initialized.brain_home)), { readOnly: false });
  store.initialize();
  started = Date.now() - 60_000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function query() {
  const id = store.recordQuery({ query: "按记录的流程验证发布", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "brief", filters: {}, cwd: root, sessionId: session, agent: "codex" });
  const db = store.connect();
  try { db.prepare("UPDATE query_log SET result_slugs_json=?,created_at=? WHERE id=?").run(JSON.stringify([slug]), new Date(started).toISOString(), id); }
  finally { db.close(); }
  return id;
}
function lines(id: string): string {
  const record = (milliseconds: number, payload: object) => JSON.stringify({ timestamp: new Date(started + milliseconds).toISOString(), type: "response_item", payload });
  return [
    JSON.stringify({ type: "session_meta", payload: { id: session } }),
    record(100, { type: "function_call_output", output: `Trace: ${id}\n## ${slug}\n发布前运行 npm run smoke 验证实际行为。` }),
    record(1000, { type: "message", role: "assistant", channel: "analysis", content: [{ type: "output_text", text: "PRIVATE REASONING MUST NOT BE CAPTURED" }] }),
    record(2000, { type: "function_call", name: "exec_command", arguments: '{"cmd":"npm run smoke","workdir":"fixture"}' }),
    record(3000, { type: "function_call_output", output: "Exit code: 0\nPASS release smoke: installed version and HTTP behavior agree" }),
    record(4000, { type: "message", role: "assistant", content: [{ type: "output_text", text: "按检索到的发布前冒烟流程运行了 npm run smoke。" }] }),
    record(5000, { type: "message", role: "user", content: [{ type: "input_text", text: "接下来处理另一项完全无关的需求。" }] }),
    record(6000, { type: "function_call_output", output: "UNRELATED FUTURE RESULT MUST NOT VERIFY THIS TASK" }),
  ].join("\n") + "\n";
}
function attach(id: string, overrides: { session?: string; cwd?: string } = {}) {
  const path = join(root, "session.jsonl");
  writeFileSync(path, lines(id));
  store.importSpooledEvent({ id: "evt-outcome-fixture", event_type: "Stop", session_id: overrides.session ?? session, cwd: overrides.cwd ?? root, payload: { _business_wiki_agent: "codex", transcript_path: path }, priority: 3, created_at: new Date(started + 10_000).toISOString() });
  return path;
}
function helped(packet: OutcomePacket): Record<string, unknown> {
  const adoption = packet.subsequent.find(record => record.role === "tool_call")!;
  const verification = packet.subsequent.find(record => record.role === "tool_result")!;
  return { query_id: packet.query_id, status: "helped", reason: "实际采用检索中的发布前冒烟步骤，工具结果确认安装版本与 HTTP 行为一致。", page_slugs: [slug], evidence: [
    { kind: "adoption", page_slug: slug, record_id: adoption.id, quote: '"cmd":"npm run smoke"' },
    { kind: "verification", page_slug: slug, record_id: verification.id, quote: "PASS release smoke: installed version and HTTP behavior agree" },
  ] };
}
class OutcomeRunner extends AgentRunner {
  calls = 0;
  override async run(...args: Parameters<AgentRunner["run"]>): Promise<Record<string, unknown>> {
    const [, prompt, schema, options] = args;
    this.calls += 1;
    assert.equal(schema, "knowledge-outcomes.schema.json");
    assert.equal(options?.sensitive, true);
    const packets = JSON.parse(prompt.split("<evidence_packet>\n")[1]!.split("\n</evidence_packet>")[0]!) as OutcomePacket[];
    const result = { outcomes: packets.map(helped) };
    await options?.validate?.(result);
    return result;
  }
}

test("session outcome parsing ignores reasoning and only uses the anchored task window", () => {
  const id = query();
  const records = parseOutcomeTranscript(lines(id));
  assert.equal(records.some(record => record.text.includes("PRIVATE REASONING")), false);
  const packet = outcomePacket({ id, query: "发布", pages: [slug], createdAt: new Date(started).toISOString() }, records, new Date().toISOString())!;
  assert.ok(packet);
  assert.equal(packet.subsequent.at(-1)?.role, "user");
  assert.equal(packet.subsequent.some(record => record.text.includes("UNRELATED FUTURE")), false);
  assert.doesNotThrow(() => validateOutcome(helped(packet), packet));
  assert.equal(outcomePacket({ id, query: "发布", pages: [slug], createdAt: new Date(started - 3_600_000).toISOString() }, records, new Date().toISOString()), null);
  assert.equal(outcomePacket({ id, query: "发布", pages: [slug] }, records.filter(record => record.role !== "tool_result"), new Date().toISOString()), null);
  const content = lines(id);
  const prefix = content.split("\n").slice(0, 2).join("\n") + "\n";
  const tail = parseOutcomeTranscript(content.slice(prefix.length), Buffer.byteLength(prefix));
  assert.deepEqual(tail.map(record => record.id), records.slice(1).map(record => record.id), "tail windows preserve record identity as a long session grows");
});

test("assistant self-reports, fabricated quotations and unselected pages cannot establish benefit", () => {
  const id = query();
  const packet = outcomePacket({ id, query: "发布", pages: [slug] }, parseOutcomeTranscript(lines(id)), new Date().toISOString())!;
  const value = helped(packet);
  const assistant = packet.subsequent.find(record => record.role === "assistant")!;
  const evidence = value.evidence as Array<Record<string, unknown>>;
  evidence[1] = { kind: "verification", page_slug: slug, record_id: assistant.id, quote: assistant.text };
  assert.throws(() => validateOutcome(value, packet), /self-report/);
  assert.throws(() => validateOutcome({ ...helped(packet), page_slugs: ["never-retrieved"] }, packet), /unselected/);
  const forged = helped(packet);
  (forged.evidence as Array<Record<string, unknown>>)[0]!.quote = "This quote was invented by the evaluator";
  assert.throws(() => validateOutcome(forged, packet), /exact subsequent/);
  assert.throws(() => validateOutcome({ ...helped(packet), status: "not_helped" }, packet), /contradiction/);
  const adopted = helped(packet);
  adopted.status = "adopted";
  adopted.evidence = (adopted.evidence as unknown[]).slice(0, 1);
  assert.doesNotThrow(() => validateOutcome(adopted, packet));
});

test("real tool receipts accept case variants without accepting a bare echoed query ID", () => {
  const id = query();
  const source = parseOutcomeTranscript(lines(id));
  for (const marker of ["trace_id:", "TRACE_ID:", "TRACE:", "Trace:"]) {
    const records = source.map(record => record.role === "tool_result" && record.text.includes(id)
      ? { ...record, text: record.text.replace("Trace:", marker) } : record);
    const packet = outcomePacket({ id, query: "发布", pages: [slug] }, records, new Date().toISOString());
    assert.ok(packet, marker);
    assert.doesNotThrow(() => validateOutcome(helped(packet), packet));
  }
  const bare = source.map(record => record.text.includes(id) ? { ...record, text: id } : record);
  assert.equal(outcomePacket({ id, query: "发布", pages: [slug] }, bare, new Date().toISOString()), null);
});

test("short batch keys bind exactly to real traces and reject transcription errors and duplicates", () => {
  const id = query();
  const packet = outcomePacket({ id, query: "发布", pages: [slug] }, parseOutcomeTranscript(lines(id)), new Date().toISOString())!;
  const row = helped(packet);
  row.query_id = "case-1";
  (row.evidence as Array<Record<string, unknown>>)[0]!.record_id = "r1";
  (row.evidence as Array<Record<string, unknown>>)[1]!.record_id = "r2";
  assert.equal(bindOutcomeBatch({ outcomes: [row] }, [packet])[0]?.query_id, id);
  assert.equal((bindOutcomeBatch({ outcomes: [row] }, [packet])[0]?.evidence as Array<{ record_id: string }>)[0]?.record_id, packet.subsequent[0]?.id);
  assert.throws(() => bindOutcomeBatch({ outcomes: [{ ...row, query_id: id.slice(0, -1) + "wrong" }] }, [packet]), /unknown query key/);
  assert.throws(() => bindOutcomeBatch({ outcomes: [{ ...row, evidence: [{ ...(row.evidence as Array<Record<string, unknown>>)[0]!, record_id: "r999" }] }] }, [packet]), /unknown record key/);
  const other = { ...packet, query_id: "different-real-trace" };
  assert.throws(() => bindOutcomeBatch({ outcomes: [row, row] }, [packet, other]), /repeated a query/);
});

test("large intermediate reads cannot hide the final real action and verification", () => {
  const id = query();
  const records = parseOutcomeTranscript(lines(id));
  records.splice(1, 0, { id: "large-intermediate-read", role: "tool_result", timestamp: new Date(started + 500).toISOString(), text: "unrelated source context ".repeat(3000) });
  const finalResult = records.find(record => record.text.includes("PASS release smoke"))!;
  finalResult.text = "Verification details: ".repeat(60) + finalResult.text + " Additional checked fields. ".repeat(60);
  records.splice(2, 0, ...Array.from({ length: 45 }, (_, index) => ({ id: `short-progress-${index}`, role: "assistant" as const, timestamp: new Date(started + 600).toISOString(), text: "Continue the read-only diagnostic." })));
  const packet = outcomePacket({ id, query: "发布", pages: [slug] }, records, new Date().toISOString())!;
  assert.ok(packet.subsequent.some(record => record.text.includes("PASS release smoke")), "final verification remains visible after a large intermediate read");
  assert.equal(packet.subsequent.find(record => record.id === finalResult.id)?.text, finalResult.text, "short progress messages must leave enough budget for the complete final result");
  assert.ok(packet.subsequent.reduce((sum, record) => sum + record.text.length, 0) <= 40_000);
  assert.ok(packet.coverage.truncated_records > 0);
  const value = helped(packet);
  const verification = packet.subsequent.find(record => record.text.includes("PASS release smoke"))!;
  (value.evidence as Array<Record<string, unknown>>)[1] = { kind: "verification", page_slug: slug, record_id: verification.id, quote: "PASS release smoke: installed version and HTTP behavior agree" };
  assert.doesNotThrow(() => validateOutcome(value, packet));
  const clipped = packet.subsequent.find(record => record.truncated)!;
  (value.evidence as Array<Record<string, unknown>>)[1] = { kind: "verification", page_slug: slug, record_id: clipped.id, quote: clipped.text };
  assert.throws(() => validateOutcome(value, packet), /exact subsequent/);
});

test("long task windows retain early adoption and late verification within the record budget", () => {
  const id = query();
  const records = parseOutcomeTranscript(lines(id));
  const toolIndex = records.findIndex(record => record.role === "tool_call");
  records.splice(toolIndex + 1, 0, ...Array.from({ length: 120 }, (_, index) => ({ id: `intermediate-${index}`, role: "tool_result" as const, timestamp: new Date(started + 2500).toISOString(), text: "Intermediate diagnostic output that is not the final validation." })));
  const packet = outcomePacket({ id, query: "发布", pages: [slug] }, records, new Date().toISOString())!;
  assert.ok(packet.subsequent.some(record => record.role === "tool_call"));
  assert.ok(packet.subsequent.some(record => record.text.includes("PASS release smoke")));
  assert.equal(packet.subsequent.length, 80);
  assert.ok(packet.coverage.omitted_records > 0);
  assert.equal(packet.subsequent.at(-1)?.role, "user");
});

test("transcript reads reject symlinks, other sessions and files outside capture roots", () => {
  const id = query();
  const path = attach(id);
  assert.ok(readOutcomeTranscript(store.config, path, 100_000, session).length);
  assert.throws(() => readOutcomeTranscript(store.config, path, 100_000, "unrelated-session"), /different session/);
  const alias = join(root, "alias.jsonl");
  symlinkSync(path, alias);
  assert.throws(() => readOutcomeTranscript(store.config, alias), /unsafe transcript/);
  assert.throws(() => readOutcomeTranscript(store.config, "/etc/hosts"), /outside capture roots/);
});

test("automatic judgments persist exact evidence, report coverage and avoid repeated model calls", async () => {
  const id = query();
  attach(id);
  const runner = new OutcomeRunner(store.config);
  const result = await assessKnowledgeUse(store, { runner, force: true });
  assert.equal(result.assessed, 1);
  assert.equal(runner.calls, 1);
  let report = knowledgeValueReport(store, 30);
  assert.equal(report.feedback_count, 0);
  assert.equal(report.useful_rate, null);
  assert.equal(report.automatic.helpful_rate, 1);
  assert.equal(report.automatic.adopted_count, 1);
  assert.equal(report.automatic.adopted_page_count, 1);
  assert.equal(report.automatic.recent[0]?.evidence.length, 2);
  assert.equal(report.automatic.recent[0]?.query_id, id);
  assert.match(report.automatic.recent[0]?.evidence[0]?.record_id ?? "", /^byte:/);
  assert.equal((await assessKnowledgeUse(store, { runner, force: true })).assessed, 0);
  assert.equal(runner.calls, 1);
  store.recordQuery({ query: "没有会话回执的调用", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "brief", filters: {}, cwd: root });
  report = knowledgeValueReport(store, 30);
  assert.equal(report.automatic.helpful_rate, 1);
  assert.equal(report.automatic.coverage, 0.5);
  assert.equal(report.automatic.unknown_count, 1);
});

test("cross-session evidence and disabled assessment never invoke the evaluator", async () => {
  const id = query();
  attach(id, { session: "other-session" });
  const runner = new OutcomeRunner(store.config);
  assert.equal((await assessKnowledgeUse(store, { runner, force: true })).assessed, 0);
  assert.equal(runner.calls, 0);
  store.config.knowledge_value = { automatic_assessment: false };
  assert.equal((await assessKnowledgeUse(store, { runner, force: true })).reason, "disabled");
});

test("one rejected model citation cannot block a separately validated task or write a false positive", async () => {
  const invalid = query();
  const valid = query();
  const db = store.connect();
  try { db.prepare("UPDATE query_log SET result_slugs_json='[]' WHERE id=?").run(invalid); }
  finally { db.close(); }
  const path = attach(valid);
  const content = readFileSync(path, "utf8");
  const firstLine = content.indexOf("\n") + 1;
  writeFileSync(path, content.slice(0, firstLine) + JSON.stringify({ timestamp: new Date(started + 50).toISOString(), type: "response_item", payload: { type: "function_call_output", output: `Trace: ${invalid}\nNo selected knowledge page.` } }) + "\n" + content.slice(firstLine));
  const result = await assessKnowledgeUse(store, { runner: new OutcomeRunner(store.config), force: true, limit: 2 });
  assert.equal(result.assessed, 1);
  assert.equal(result.rejected, 1);
  const report = knowledgeValueReport(store, 30);
  assert.equal(report.automatic.helped_count, 1);
  assert.equal(report.automatic.unknown_count, 1);
  assert.equal(report.automatic.recent[0]?.query_id, valid);
  assert.match(report.automatic.last_error ?? "", /精确引用校验/);
});

test("the normal background Worker assesses completed tasks without a foreground evaluation request", async () => {
  const id = query();
  attach(id);
  store.config.capture = { ...store.config.capture as Record<string, unknown>, idle_seconds: 3600, max_wait_seconds: 3600 };
  for (const kind of ["structural", "semantic", "deep"]) store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const runner = new OutcomeRunner(store.config);
  const worker = new Worker(store.config, store, new Pipeline(store.config, store, runner));
  const result = await worker.runOnce();
  assert.equal((result.knowledge_value as { assessed: number }).assessed, 1);
  assert.equal(runner.calls, 1);
  assert.equal(knowledgeValueReport(store, 30).automatic.helped_count, 1);
});

test("long-running UI callers never inherit the launching Codex task identity", () => {
  const previous = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = "foreground-session";
  try {
    const cli = store.recordQuery({ query: "cli", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "brief", filters: {}, frontend: "ts-cli" });
    const ui = store.recordQuery({ query: "ui", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "brief", filters: {}, frontend: "ts-ui" });
    const db = store.connect();
    try {
      assert.equal((db.prepare("SELECT session_id FROM query_log WHERE id=?").get(cli) as { session_id: string }).session_id, "foreground-session");
      assert.equal((db.prepare("SELECT session_id FROM query_log WHERE id=?").get(ui) as { session_id: string }).session_id, "");
    } finally { db.close(); }
  } finally {
    if (previous === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = previous;
  }
});


test("TraeX receives per-case evidence errors and corrects the judgment before any fallback", async () => {
  const id = query(); attach(id);
  const agent = join(root, "outcome-agent.mjs");
  writeFileSync(agent, `#!${process.execPath}
import {readFileSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2),text=readFileSync(0,'utf8');
const packet=JSON.parse(text.split('<evidence_packet>\\n')[1].split('\\n</evidence_packet>')[0])[0];
const fixed=text.includes('case-1: retrieval output is not adoption evidence');
const action=packet.subsequent.find(r=>r.role==='tool_call'),result=packet.subsequent.find(r=>r.role==='tool_result');
const adopted=fixed?action:result;
const output={outcomes:[{query_id:'case-1',status:'helped',reason:'Action and independent check are present.',page_slugs:packet.page_slugs,evidence:[
{kind:'adoption',page_slug:packet.page_slugs[0],record_id:adopted.id,quote:adopted.text},
{kind:'verification',page_slug:packet.page_slugs[0],record_id:result.id,quote:result.text}]}]};
writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(output));`, { mode: 0o700 });
  store.config.agent = { provider: "traex" }; store.config.traex = { executable: agent, output_validation_retries: 1 };
  store.config.worker = { agent_timeout_seconds: 5 };
  const result = await assessKnowledgeUse(store, { force: true }); assert.equal(result.assessed, 1);
  const logs = readdirSync(join(store.config._brain_home, "logs")).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(readFileSync(join(store.config._brain_home, "logs",n),'utf8')));
  assert.equal(logs.length, 2); assert.ok(logs.every(r=>r.provider==='traex'));
  assert.equal(logs.filter(r=>r.validation_status==='passed').length, 1);
  assert.match(logs.find(r=>r.validation_status==='failed').validation_error, /case-1: retrieval output is not adoption evidence/);
  assert.equal(knowledgeValueReport(store, 30).automatic.helped_count, 1);
});


test("a partially valid TraeX batch corrects only the rejected evidence while retaining the valid case", async () => {
  const first = query(), second = query();
  const transcript = join(root,"partial-session.jsonl");writeFileSync(transcript,lines(first)+lines(second));
  store.importSpooledEvent({id:"evt-partial-feedback",event_type:"Stop",session_id:session,cwd:root,payload:{_business_wiki_agent:"codex",transcript_path:transcript},priority:3,created_at:new Date(started+10000).toISOString()});
  const agent = join(root,"partial-agent.mjs");
  writeFileSync(agent,`#!${process.execPath}
import{readFileSync,writeFileSync}from'node:fs';
const args=process.argv.slice(2),text=readFileSync(0,'utf8'),packets=JSON.parse(text.split('<evidence_packet>\\n')[1].split('\\n</evidence_packet>')[0]);
const fixed=text.includes('case-2: retrieval output is not adoption evidence');
const outcomes=packets.map((p,i)=>{const action=p.subsequent.find(r=>r.role==='tool_call'),result=p.subsequent.find(r=>r.role==='tool_result'),adopted=i===1&&!fixed?result:action;return{query_id:p.query_id,status:'helped',reason:'action and independent check',page_slugs:p.page_slugs,evidence:[{kind:'adoption',page_slug:p.page_slugs[0],record_id:adopted.id,quote:adopted.text},{kind:'verification',page_slug:p.page_slugs[0],record_id:result.id,quote:result.text}]};});
writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({outcomes}));`,{mode:0o700});
  store.config.agent={provider:"traex"};store.config.traex={executable:agent,output_validation_retries:1};store.config.worker={agent_timeout_seconds:5};
  const result=await assessKnowledgeUse(store,{force:true,limit:2});assert.equal(result.assessed,2);assert.equal(result.rejected,0);
  const logs=readdirSync(join(store.config._brain_home,"logs")).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(readFileSync(join(store.config._brain_home,"logs",n),'utf8')));
  assert.equal(logs.length,2);assert.ok(logs.every(r=>r.provider==='traex'));assert.equal(logs.filter(r=>r.validation_status==='passed').length,1);
  assert.equal(knowledgeValueReport(store,30).automatic.helped_count,2);
});


test("update preemption never persists a partial evaluation after yielding the Worker", async () => {
  const invalid=query(),valid=query();const db=store.connect();try{db.prepare("UPDATE query_log SET result_slugs_json='[]' WHERE id=?").run(invalid);}finally{db.close();}
  const path=attach(valid),content=readFileSync(path,'utf8'),firstLine=content.indexOf('\n')+1;
  writeFileSync(path,content.slice(0,firstLine)+JSON.stringify({timestamp:new Date(started+50).toISOString(),type:'response_item',payload:{type:'function_call_output',output:`Trace: ${invalid}\nNo selected knowledge page.`}})+'\n'+content.slice(firstLine));
  const runner=new OutcomeRunner(store.config),run=runner.run.bind(runner),preempt=new Error('update requested');preempt.name='UpdatePreempted';
  runner.run=async(...args:Parameters<AgentRunner['run']>)=>{try{return await run(...args);}catch{throw preempt;}};
  await assert.rejects(assessKnowledgeUse(store,{runner,force:true,limit:2}),error=>error===preempt);
  for (const key of ["last-run", "cursor", "scan"]) assert.equal(store.getState("knowledge-value." + key), null);
  const check=store.connect();try{assert.equal((check.prepare('SELECT count(*) n FROM query_outcomes').get() as {n:number}).n,0);}finally{check.close();}
  const resumed = await assessKnowledgeUse(store, { runner: new OutcomeRunner(store.config), limit: 2 });
  assert.deepEqual([resumed.assessed, resumed.rejected], [1, 1]);
});

test("older traces survive busy libraries, oversized answers and rotating transcript windows", async () => {
  const id = query(), path = attach(id);
  const db = store.connect();
  try {
    // These newer queries and sessions have no relation to the original task.
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1100)
      INSERT INTO query_log(id,query,result_slugs_json,duration_ms,created_at,cwd,session_id)
      SELECT 'other-'||n,'other','[]',1,?,'elsewhere','other' FROM seq`).run(new Date().toISOString());
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<120)
      INSERT INTO events(id,event_type,session_id,cwd,payload_json,created_at,available_at)
      SELECT 'other-'||n,'Stop','else-'||n,'elsewhere','{}',?,? FROM seq`).run(new Date().toISOString(), new Date().toISOString());
  } finally { db.close(); }
  writeFileSync(path, lines(id).replace(`Trace: ${id}`, `${slug} ${"x".repeat(80_000)} Trace: ${id}`) +
    JSON.stringify({ type: "function_call_output", output: "x".repeat(4_300_000) }) + "\n");
  const runner = new OutcomeRunner(store.config);
  assert.equal((await assessKnowledgeUse(store, { runner, force: true })).assessed, 0);
  assert.equal((await assessKnowledgeUse(store, { runner, force: true })).assessed, 1);
  assert.equal(knowledgeValueReport(store, 7).automatic.recent[0]?.query_id, id);
  assert.equal(runner.calls, 1);
});

test("impact separates partial use, later contradiction, unknown and explicit overrides", async () => {
  const id = query();
  attach(id);
  const packet = outcomePacket({ id, query: "check", pages: [slug] }, parseOutcomeTranscript(lines(id)), new Date().toISOString())!;
  const outcome = helped(packet);
  const [use, result] = outcome.evidence as Record<string, unknown>[];
  const contradiction = { ...result, kind: "contradiction" };
  assert.doesNotThrow(() => validateOutcome({ ...outcome, status: "partial" }, packet));
  assert.throws(() => validateOutcome({ ...outcome, status: "partial", evidence: [use] }, packet), /independent/);
  assert.throws(() => validateOutcome({ ...outcome, status: "misled", evidence: [contradiction] }, packet), /adoption/);
  assert.doesNotThrow(() => validateOutcome({ ...outcome, status: "misled", evidence: [use, contradiction] }, packet));
  assert.throws(() => validateOutcome(outcome, { ...packet, subsequent: [...packet.subsequent].reverse() }), /independent/);
  await assessKnowledgeUse(store, { runner: new OutcomeRunner(store.config), force: true });
  const partial = query(), unknown = query(), missed = query();
  store.recordFeedback(id, "misled");
  store.recordFeedback(partial, "partial");
  store.recordFeedback(unknown, "unknown");
  store.recordFeedback(missed, "unhelpful");
  const report = knowledgeValueReport(store, 7);
  assert.equal(report.automatic.helped_count, 1);
  assert.equal(report.feedback_count, 4);
  assert.equal(report.useful_rate, 1 / 3);
  assert.deepEqual(report.impact, { linked: 4, judged: 3, solved: 0, partial: 1, unhelpful: 1, misled: 1, unknown: 1 });
});
