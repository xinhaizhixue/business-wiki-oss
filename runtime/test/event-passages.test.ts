import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRunner } from "../src/agent.js";
import { agentInputPrompt, withinAgentInputBudget, type AgentInputBudget } from "../src/agent-output.js";
import { indexApplicability } from "../src/context-index.js";
import { Doctor } from "../src/doctor.js";
import { shareEventPassages } from "../src/event-passages.js";
import { backlog, progressData } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { reviewSegments } from "../src/segment-review.js";
import { Store } from "../src/store.js";
import { maintenanceFixture, proposal } from "./maintenance-fixture.js";

function restore(text: string | { parts: (number | string)[] }, blocks: string[]): string {
  if (typeof text === "string") return text;
  return text.parts.map(part => typeof part === "number" ? blocks[part] : part).join("");
}

test("sharing is local to literal ranges and preserves numeric tokens, escapes and partial records", () => {
  const body = JSON.stringify({ text: '🪴"\\n",}='.repeat(550), parts: [2, 1, 0] });
  const rows = [`9007199254740993,"context":"${body}","last":-0`, `1.0e-9,"context":"${body}","last":1`];
  const shared = shareEventPassages(rows)!;
  assert.ok(shared);
  for (const raw of rows) assert.equal(restore(shared.text(raw), shared.table.blocks), raw);
  assert.equal(shareEventPassages([rows[0]!]), undefined);
  assert.equal(shareEventPassages(["a".repeat(5500), "a".repeat(5499) + "b"]), undefined);
});

test("an audit and a scope review read every original event once within the ordinary budget", async t => {
  const f = await maintenanceFixture();
  t.after(f.dispose);
  const { store, config, root } = f;
  config.health = { semantic_prompt_chars: 96000, semantic_prompt_tokens: 24000 };
  const page = f.page("event-rules");
  const common = "Keep the documented target. 🌏\\n".repeat(1150);
  const ids = ["evt-before", "evt-during", "evt-after"];
  for (const [i, id] of ids.entries()) {
    store.importSpooledEvent({ id, event_type: "Stop", cwd: root, priority: 1, created_at: "2025-05-06T01:02:03Z",
      payload: { earlier: i, prompt: common, reply: page.body + " Only for step " + i, untrusted: { parts: [0] } } });
  }
  store.finishItems("events", ids);
  const refs = ids.map(source_id => ({ source_id, locator: "reply" }));
  page.sources = page.claims[0]!.evidence = refs;
  new Publisher(config, store).publish(proposal([page]), "events");
  const originals = store.evidenceRecords(ids);
  const byId = new Map(originals.map(item => [item.id, item.text]));
  assert.ok(originals.reduce((n, item) => n + item.text.length, 0) > 96000);
  const current = store.wikiPage(page.slug)!;
  const calls: string[] = [];
  const runner = { config, async run(role: string, prompt: string, schema: string, options: { inputBudget: AgentInputBudget }) {
    calls.push(role);
    assert.ok(withinAgentInputBudget(agentInputPrompt(config, prompt, schema), options.inputBudget));
    assert.notEqual(schema, "segment-review.schema.json");
    const packet = JSON.parse(prompt.includes("<workspace_packet>") ?
      prompt.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]! : prompt.trim().split("\n").at(-1)!);
    assert.equal(packet.evidence.length, ids.length);
    assert.equal(packet.shared_event_text.blocks.length, 1);
    for (const [i, row] of packet.evidence.entries()) {
      const original = byId.get(role === "doctor" ? ids[i]! : row.id)!;
      assert.equal(restore(row.text, packet.shared_event_text.blocks), original);
      assert.equal(row.truncated, false);
      if (role === "doctor") {
        const ref = row.citation_references[0];
        const catalog = packet.citation_reference_catalog.find((x: { locator: string }) => x.locator === ref.locator);
        assert.equal(catalog.original_locator, "chars:0-" + original.length);
        assert.equal(ref.source_id, row.id);
      }
    }
    if (role === "doctor") return { decision: "noop", risk: "low", reason: "checked events", pages: [], issues: [] };
    if (role === "skeptic") return { verdict: "accept", reason: "supported", conflicts: [], unsupported_claims: [], required_actions: [] };
    return { pages: [{ slug: current.slug, content_hash: current.content_hash, applicability: {
      version: 1, required: true, subjects: [{ id: "topic:rules", aliases: ["Rules"] }], actions: [],
      excluded_actions: [], excluded_subjects: [], environments: [], conditions: [], supersedes: [], conflicts: [],
      requires: [], evidence: refs,
    } }], unresolved: [] };
  } } as unknown as AgentRunner;
  const audit = await new Doctor(config, store, runner).semantic();
  assert.equal((audit.coverage as { audited_pages: number }).audited_pages, 1);
  assert.equal((await indexApplicability(store, { runner })).indexed, 1);
  assert.deepEqual(calls, ["doctor", "extractor", "skeptic"]);
  assert.deepEqual(store.evidenceRecords(ids), originals);
  assert.deepEqual(store.wikiPage(page.slug)!.claims, current.claims);
});

test("the final skeptic can compare repeated event spans with their separate absolute offsets", async t => {
  const f = await maintenanceFixture();
  t.after(f.dispose);
  const { store, config } = f;
  const page = f.page("event-ranges");
  const ids = ["evt-first", "evt-second"];
  const ranges = ids.map((id, i) => {
    const payload = { rule: "A joint record. ".repeat(1680), step: i, label: "DO_NOT_INCLUDE" };
    store.importSpooledEvent({ id, event_type: "Stop", cwd: f.root, payload,
      priority: 1, created_at: "2025-05-06T01:02:03Z" });
    const text = store.evidenceRecords([id])[0]!.text;
    const start = text.indexOf('"rule"');
    const end = text.length - 1;
    const ref = { source_id: id, locator: `chars:${start}-${end}` };
    return { ref, start, end, text: text.slice(start, end) };
  });
  store.finishItems("events", ids);
  page.sources = page.claims[0]!.evidence = ranges.map(item => item.ref);
  new Publisher(config, store).publish(proposal([page]), "events");
  let finals = 0;
  const runner = f.segmentRunner((packet, role) => {
    assert.doesNotMatch(JSON.stringify(packet), /DO_NOT_INCLUDE/);
    if (packet.phase !== "coherence") return;
    finals++;
    assert.equal(role, "skeptic");
    const scope = packet.units.at(-1) as unknown as {
      shared_event_text: { blocks: string[] };
      evidence_cross_checks: { bindings: { ref: unknown }[]; excerpts: typeof ranges }[];
    };
    for (const [i, check] of scope.evidence_cross_checks.entries()) {
      const { ref, ...expected } = ranges[i]!;
      assert.deepEqual(check.bindings, [{ ref, claim_indices: [0] }]);
      const piece = check.excerpts[0]!;
      assert.deepEqual({ ...piece, text: restore(piece.text, scope.shared_event_text.blocks) }, expected);
    }
    return { verdict: "concern", summary: "The steps differ" };
  });
  const result = await reviewSegments(store, runner, store.wikiPage(page.slug)!, "semantic",
    { maxChars: 45000, maxTokens: 11250 }, 10);
  assert.equal(finals, 1);
  assert.equal(result.reason, "review-concern");
  assert.equal(result.complete, false);
});

for (const [kind, partial] of [["deep", false], ["semantic", true], ["applicability", false]] as const)
test(`${kind} combines ${partial ? "unfinished" : "all-held"} event checks with every key and a separate final review`, async t => {
  const f = await maintenanceFixture();
  t.after(f.dispose);
  const { store, config } = f;
  const page = f.page("cross-event-check");
  const ids = ["evt-joint-1", "evt-joint-2", "evt-joint-3"];
  for (const [i, id] of ids.entries()) store.importSpooledEvent({
    id, event_type: "Stop", cwd: f.root, created_at: "2025-01-01T00:00:00Z", priority: 1,
    payload: { context: "Shared context. ".repeat(1250), rule: "Requirement for stage " + i },
  });
  store.finishItems("events", ids);
  page.sources = page.claims[0]!.evidence = ids.map(source_id => ({ source_id, locator: "rule" }));
  new Publisher(config, store).publish(proposal([page]), "events");
  const current = store.wikiPage(page.slug)!;
  const budget = { maxChars: 36500, maxTokens: 9125 };
  const scope = kind === "applicability" ? {
    candidateKey: "scope-v2:" + "a".repeat(64),
    candidate: { version: 1 as const, subjects: [{ id: "topic:rules", aliases: ["Rules"] }], actions: [],
      excluded_actions: [], excluded_subjects: [], environments: [], conditions: [], supersedes: [], conflicts: [],
      requires: [], required: true, evidence: page.sources },
  } : {};
  const run = (runner: AgentRunner, max = 1) =>
    reviewSegments(new Store(config, { readOnly: false }), runner, current, kind, budget, max, scope);
  const prior = await run(f.segmentRunner(packet =>
    ({ verdict: "needs_evidence", summary: "Check the other stages for " + packet.segment })), partial ? 1 : 12);
  assert.equal(prior.completed, 0);
  assert.equal(prior.awaiting_evidence, partial ? 1 : 3);
  if (!partial) {
    assert.equal(backlog(store, kind).get(page.slug)!.waitingForEvidence, true);
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 7 * 3600_000);
    assert.equal(backlog(store, kind).get(page.slug)!.checkOtherCitations, true);
  }
  const notes = (progressData(store, kind, page.slug) as { held: {summary: string}[] }).held.map(h => h.summary);
  const seen: string[] = [];
  const runner = f.segmentRunner((packet, role) => {
    seen.push(role);
    for (const note of notes) assert.ok(JSON.stringify(packet).includes(note));
    if (packet.phase === "segment") {
      const blocks = (packet.units.at(-1) as unknown as {shared_event_text: {blocks: string[]}}).shared_event_text.blocks;
      const originals = store.evidenceRecords(ids).map(row => row.text).sort();
      const read = packet.units.flatMap(unit => unit.evidence ? [restore(unit.evidence.text, blocks)] : []);
      assert.deepEqual(read.sort(), originals);
    } else assert.equal(packet.phase, "coherence");
  });
  const joint = await run(runner);
  assert.equal(joint.complete, false);
  assert.equal(joint.completed, 1);
  assert.equal(joint.total, 2);
  assert.equal((await run(runner)).complete, true);
  assert.deepEqual(seen, [kind === "applicability" ? "skeptic" : "doctor", "skeptic"]);
  // Scope receipts remain pending until the publisher confirms the fields.
  assert.equal(backlog(store, kind).size, kind === "applicability" ? 1 : 0);
  assert.deepEqual(store.wikiPage(page.slug), current);
});
