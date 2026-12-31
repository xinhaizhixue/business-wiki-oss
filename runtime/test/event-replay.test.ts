import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach, afterEach } from "node:test";

import { AgentRunner } from "../src/agent.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig, EvidenceRecord, WikiPage } from "../src/contracts.js";
import { eventWindowAt } from "../src/event-coverage.js";
import { replayOriginalEvent } from "../src/event-replay.js";
import { addText } from "../src/ingest.js";
import { ExclusiveLease } from "../src/lease.js";
import { Pipeline } from "../src/pipeline.js";
import { Publisher } from "../src/publisher.js";
import { Store } from "../src/store.js";
import { sha256, stableJson } from "../src/util.js";

let root: string, config: BusinessWikiConfig, store: Store;
const eventId = "evt-original-replay-fixture";
const noop = { decision: "noop", risk: "low", reason: "No new source-backed facts in this window.", pages: [], issues: [] };
const analysis = { summary: "Original event evidence", risk: "low", durable_items: [], existing_pages_to_update: [], contradictions: [], ignored_material: [] };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-original-event-"));
  config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none", agentProvider: "auto" }).brain_home));
  config.worker = { event_window_chars: 2000, agent_timeout_seconds: 5 };
  store = new Store(config, { readOnly: false }); store.initialize();
  const db = store.connect();
  try {
    db.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,processed_at) VALUES(?,?,?,?,?,?,'done',3,?,?,?)")
      .run(eventId, "UserPromptSubmit", "original-session", root, JSON.stringify({ prompt: "Before B, verify A. " + "x".repeat(5200) + " The tail remains original evidence.", _business_wiki_agent: "traex" }), 7, "2020-01-01Z", "2020-01-01Z", "2020-01-02Z");
  } finally { db.close(); }
  store.setState(`event-coverage:${eventId}`, stableJson({ payload_sha256: sha256(store.evidenceRecords([eventId])[0]!.text), reviewed_chars: 9999, complete: true }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function snapshot(): string {
  const db = store.connect();
  try { return stableJson({ event: db.prepare("SELECT * FROM events WHERE id=?").get(eventId), coverage: store.getState(`event-coverage:${eventId}`),
    sources: db.prepare("SELECT COUNT(*) n FROM sources").get(), observations: db.prepare("SELECT COUNT(*) n FROM source_observations").get() }); }
  finally { db.close(); }
}
function fake(publish = false, fail = false): { runner: AgentRunner; packets: any[] } {
  const packets: any[] = [];
  const runner = { config, async run(role: string, input: string, _schema: string, options: { validate?: (v: Record<string, unknown>) => void; fresh?: boolean; trace?: unknown }) {
    const start = input.indexOf("<workspace_packet>\n") + "<workspace_packet>\n".length;
    const packet = JSON.parse(input.slice(start, input.lastIndexOf("\n</workspace_packet>")));
    packets.push({ role, packet, options });
    if (fail) throw new Error("synthetic model response rejected");
    let value: Record<string, unknown> = role === "investigator" ? structuredClone(analysis) : role === "skeptic" ?
      { verdict: "accept", reason: "Source-backed original event", unsupported_claims: [], conflicts: [], required_actions: [] } : structuredClone(noop);
    if (role === "extractor" && publish && packet.evidence[0].metadata.compilation_window.start_char === 0) {
      const ref = packet.evidence[0].citation_references[0];
      value = { decision: "publish", risk: "low", reason: "Source-backed original prerequisite", issues: [], pages: [{ slug: "original-prerequisite", page_type: "procedure", title: "Original prerequisite", aliases: [],
        summary: "Before B, verify A.", body: "Before B, verify A.", validity_scope: "Original fixture only", status: "provisional", confidence: 0.7,
        tags: [], links: [], sources: [ref], claims: [{ text: "Before B, verify A.", status: "provisional", confidence: 0.7, evidence: [ref] }] }] };
    }
    options.validate?.(value); return value;
  } } as unknown as AgentRunner;
  return { runner, packets };
}

test("a single event shares repeated text through compilation and review with its original locator", async () => {
  config.worker = { event_window_chars: 50000 };
  const id = "evt-shared-window";
  const text = "Before B, verify A.\n" + '🪴 quoted "field" \\ '.repeat(360);
  store.importSpooledEvent({ id, event_type: "Stop", cwd: root, priority: 1, created_at: "2025-05-06T01:02:03Z",
    payload: { prompt: text, reply: text, exception: "Only on test hosts.", untrusted: { parts: [0] } } });
  const original = store.evidenceRecords([id])[0]!.text;
  const { runner, packets } = fake(true);
  const result = await new Pipeline(config, store, runner).processItems("events", store.claimEventIds([id]));
  assert.equal(result.published, true);
  assert.deepEqual(packets.map(p => p.role), ["investigator", "extractor", "skeptic"]);
  for (const { packet } of packets) {
    const blocks = packet.shared_event_text?.blocks;
    assert.equal(blocks?.length, 1);
    const parts = packet.evidence[0].text.parts;
    assert.equal(parts.map((part: string | number) => typeof part === "string" ? part : blocks[part]).join(""), original);
  }
  assert.deepEqual(store.wikiPage("original-prerequisite")!.sources, [{ source_id: id, locator: "chars:0-" + original.length }]);
  assert.equal(store.evidenceRecords([id])[0]!.text, original);
  assert.equal(JSON.parse(store.getState("event-coverage:" + id)!).reviewed_chars, original.length);
});

test("replay planning is read-only and targets the original event in the existing library", async () => {
  const before = snapshot();
  const plan = await replayOriginalEvent(new Store(config, { readOnly: true }), eventId);
  assert.equal(plan.executed, false);
  const p = plan.plan as any;
  assert.equal(p.event_id, eventId); assert.equal(p.evidence_type, "event"); assert.equal(p.provider, "auto"); assert.equal(p.fallback_allowed, true);
  assert.equal(p.library, config._brain_home); assert.equal(p.planned_windows.length, 3);
  assert.equal(snapshot(), before);
  assert.equal(existsSync(join(config._brain_home, "state/replays")), false);
});

test("a full replay keeps identity, exact windows, current Wiki context and the original queue/coverage state", async () => {
  const source = (await addText(config, store, "Before B, verify A. Existing warm context must remain available.", "Existing prerequisite", "operation-record")).source_id;
  const page: WikiPage = { slug: "warm-context", page_type: "procedure", title: "Before B, verify A", aliases: [], summary: "Before B, verify A.", body: "Before B, verify A.",
    memory_scope: "project", retention: "durable", retention_until: "",
    validity_scope: "fixture", status: "provisional", confidence: 0.7, tags: [], links: [], sources: [{ source_id: source, locator: "chars:0-18" }],
    claims: [{ text: "Before B, verify A.", status: "provisional", confidence: 0.7, evidence: [{ source_id: source, locator: "chars:0-18" }] }] };
  new Publisher(config, store).publish({ decision: "publish", risk: "low", reason: "warm fixture", pages: [page], issues: [] }, "warm fixture");
  const before = snapshot(); const { runner, packets } = fake(true);
  const result = await replayOriginalEvent(store, eventId, { run: true, runner });
  assert.equal(result.complete, true); assert.equal(result.original_state_unchanged, true); assert.equal(result.traex_complete, false, "an injected runner is not proof of real TraeX calls");
  assert.equal(snapshot(), before);
  const inputs = packets.filter(p => p.role === "investigator").map(p => p.packet.evidence[0]);
  assert.equal(inputs.map(p => p.text).join(""), store.evidenceRecords([eventId])[0]!.text);
  assert.ok(inputs.every(p => p.evidence_type === "event" && p.id === "E1" && !p.observations));
  assert.ok(packets.every(p => p.options.fresh === true && p.options.trace.event_id === eventId));
  assert.ok(packets.some(p => p.packet.relevant_wiki.includes("warm-context")));
  assert.equal(store.wikiPage("original-prerequisite")!.sources[0]!.source_id, eventId);
  assert.ok(packets.some(p => p.role === "skeptic"), "publication uses the ordinary independent review");
  assert.ok(existsSync(String(result.receipt_path)));
});

test("a failed replay retains the original event and its already completed coverage", async () => {
  const before = snapshot(); const { runner } = fake(false, true);
  const result = await replayOriginalEvent(store, eventId, { run: true, runner });
  assert.equal(result.complete, false); assert.equal(result.status, "failed"); assert.equal(result.next_offset, 0);
  assert.match(String(result.error), /model response rejected/); assert.equal(snapshot(), before);
});

test("a bounded partial replay reports its exact continuation without rewinding ordinary ingestion", async () => {
  const before = snapshot(); const { runner } = fake();
  const first = await replayOriginalEvent(store, eventId, { run: true, maxWindows: 1, runner });
  assert.equal(first.status, "partial"); assert.equal(first.complete, false); assert.equal(first.next_offset, 2000);
  const next = await replayOriginalEvent(store, eventId, { run: true, offset: 2000, expectedSha256: (first.plan as any).input_sha256, runner });
  assert.equal(next.complete, true); assert.equal(snapshot(), before);
  assert.equal(next.full_record_complete, false);
});

test("replay refuses stale input, missing events and invalid offsets instead of importing replacement sources", async () => {
  await assert.rejects(replayOriginalEvent(store, eventId, { run: true, expectedSha256: "wrong" }), /changed since replay planning/);
  await assert.rejects(replayOriginalEvent(store, "evt-missing", { run: true }), /original event not found/);
  await assert.rejects(replayOriginalEvent(store, eventId, { maxWindows: 0 }), /1\.\.32/);
  await assert.rejects(replayOriginalEvent(store, eventId, { offset: -1 }), /UTF-16 boundary/);
  assert.equal(existsSync(join(config._brain_home, "state/replays")), false);
});

test("replay shares the normal Worker lease and does not start models while another writer is active", async () => {
  const lease = new ExclusiveLease(join(config._brain_home, "state/worker.lock"), "Business Wiki Worker"); lease.acquire();
  const { runner, packets } = fake();
  try { await assert.rejects(replayOriginalEvent(store, eventId, { run: true, runner }), /another Business Wiki Worker/); }
  finally { lease.release(); }
  assert.equal(packets.length, 0); assert.equal(existsSync(join(config._brain_home, "state/replays")), false);
});

test("event windows preserve surrogate pairs and original offsets", () => {
  const original = store.evidenceRecords([eventId])[0]!;
  const record: EvidenceRecord = { ...original, text: "x".repeat(1999) + "😀TAIL" };
  const first = eventWindowAt(config, record, 0); assert.equal(first.end, 1999);
  const last = eventWindowAt(config, record, first.end);
  assert.equal(first.record.text + last.record.text, record.text);
  assert.throws(() => eventWindowAt(config, record, 2000), /UTF-16 boundary/);
});

test("the CLI exposes a read-only original-event plan without changing provider configuration", () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url)); const before = snapshot();
  const p = spawnSync(process.execPath, [cli, "--brain-home", config._brain_home, "queue", "replay", "--event", eventId, "--plan"], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).plan.provider, "auto");
  assert.equal(snapshot(), before); assert.equal((loadConfig(config._brain_home).agent as Record<string, unknown>).provider, "auto");
});

test("successful fallback is never reported as a complete TraeX run", async () => {
  const fail = join(root, "failing-traex"); writeFileSync(fail, `#!${process.execPath}\nimport{readFileSync}from'node:fs';readFileSync(0);process.exit(2);`, { mode: 0o700 });
  const codex = join(root, "fallback-codex"); writeFileSync(codex, `#!${process.execPath}\nimport{readFileSync,writeFileSync}from'node:fs';const a=process.argv.slice(2);readFileSync(0);const s=JSON.parse(readFileSync(a[a.indexOf('--output-schema')+1],'utf8'));writeFileSync(a[a.indexOf('--output-last-message')+1],JSON.stringify(s.properties.summary?${JSON.stringify(analysis)}:${JSON.stringify(noop)}));`, { mode: 0o700 });
  config.traex = { executable: fail, roles: { investigator: { preferred_models: [] }, extractor: { preferred_models: [] } } };
  config.codex = { executable: codex, roles: { investigator: { preferred_models: [] }, extractor: { preferred_models: [] } } };
  const result = await replayOriginalEvent(store, eventId, { run: true, runner: new AgentRunner(config) });
  assert.equal(result.complete, true); assert.equal(result.fallback_used, true); assert.equal(result.traex_complete, false);
  assert.ok((result.attempts as any[]).some(r => r.provider === "codex" && r.validation_status === "passed"));
});

test("a full observed fresh TraeX trace certifies every original window", async () => {
  const native = join(root, "native-traex-fixture");
  writeFileSync(native, `#!${process.execPath}\nimport{readFileSync,writeFileSync}from'node:fs';const a=process.argv.slice(2);readFileSync(0);const s=JSON.parse(readFileSync(a[a.indexOf('--output-schema')+1],'utf8'));writeFileSync(a[a.indexOf('--output-last-message')+1],JSON.stringify(s.properties.summary?${JSON.stringify(analysis)}:${JSON.stringify(noop)}));`, { mode: 0o700 });
  config.traex = { executable: native, roles: { investigator: { preferred_models: [] }, extractor: { preferred_models: [] } } };
  const result = await replayOriginalEvent(store, eventId, { run: true, runner: new AgentRunner(config) });
  assert.equal(result.complete, true); assert.equal(result.fallback_used, false); assert.equal(result.traex_complete, true);
  assert.equal((result.attempts as any[]).length, 6);
  const tail = await replayOriginalEvent(store, eventId, { run: true, offset: 2000, runner: new AgentRunner(config) });
  assert.equal(tail.complete, true); assert.equal(tail.full_record_complete, false); assert.equal(tail.traex_complete, false, "a successful suffix cannot certify a fresh complete-record TraeX run");
});

for (const provider of ["codex", "claude"] as const) {
  test(`a replay pinned to ${provider} uses its primary provider without a fallback`, async () => {
    const adapter = join(root, `pinned-${provider}`);
    writeFileSync(adapter, `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
readFileSync(0);
const direct = args.includes("--json-schema");
const schema = JSON.parse(direct ? args[args.indexOf("--json-schema") + 1]
  : readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
const answer = schema.properties.summary ? ${JSON.stringify(analysis)} : ${JSON.stringify(noop)};
if (direct) console.log(JSON.stringify({ type: "result", subtype: "success", structured_output: answer }));
else writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify(answer));
`, { mode: 0o700 });
    // Use a per-operation selection, leaving the workspace on auto.
    const selected = { ...config, agent: { ...config.agent as Record<string, unknown>, provider },
      [provider]: { executable: adapter, roles: { investigator: {}, extractor: {} } } };
    const before = snapshot();
    const result = await replayOriginalEvent(store, eventId, { run: true, runner: new AgentRunner(selected) });
    const plan = result.plan as Record<string, unknown>;
    assert.equal(plan.provider, provider);
    assert.equal(plan.fallback_allowed, false);
    assert.equal(result.full_record_complete, true);
    const attempts = result.attempts as Array<Record<string, unknown>>;
    assert.equal(attempts.length, 6);
    assert.ok(attempts.every(call => call.provider === provider && call.validation_status === "passed"));
    assert.equal(result.fallback_used, false);
    assert.equal(result.traex_complete, false);
    assert.equal((config.agent as Record<string, unknown>).provider, "auto");
    assert.equal(snapshot(), before);
  });
}
