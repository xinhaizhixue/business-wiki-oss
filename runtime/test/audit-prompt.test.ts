import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AgentRunner } from "../src/agent.js";
import { AgentInputBudgetExceeded, agentInputPrompt } from "../src/agent-output.js";
import { auditReviewPrompt, type AuditTransport } from "../src/audit-prompt.js";
import { Doctor } from "../src/doctor.js";
import { aliasCompilerPrompt } from "../src/evidence-aliases.js";
import { backlog, progressData } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { Store } from "../src/store.js";
import { estimatedTokenCount } from "../src/util.js";
import { workerReceipt } from "../src/worker-receipt.js";
import { maintenanceFixture, proposal } from "./maintenance-fixture.js";

const render = (packet: unknown) => "<workspace_packet>\n" + JSON.stringify(packet) + "\n</workspace_packet>";
const parse = (text: string) => JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
async function fixture(t: TestContext) {
  const f = await maintenanceFixture();
  t.after(f.dispose);
  f.config.health = { semantic_batch_pages: 1, deep_batch_pages: 1, segments_per_run: 1, max_prompt_chars: 27000 };
  return f;
}

for (const stage of ["semantic review", "adjudicator"] as const) {
  test(stage + " shares only exact repeated values after counting the full contract", async (t) => {
    const { config, page } = await fixture(t);
    const current = page("scope");
    current.body = "This condition applies only to preview. ".repeat(60);
    const proposed = structuredClone(current);
    proposed.summary = "A narrower rule";
    proposed.claims[0]!.status = "disputed";
    proposed.sources[0]!.locator = "chars:1-59";
    const key = stage === "adjudicator" ? "extractor_proposal" : "proposal";
    const schema = stage === "adjudicator" ? "proposal.schema.json" : "review.schema.json";
    const packet = {
      audit_kind: "semantic", current_pages: [current], [key]: proposal([proposed]),
      evidence: [{ id: current.sources[0]!.source_id, text: "complete evidence" }],
      protected_existing_verified_claims: [{ slug: current.slug, claims: current.claims }],
    };
    const original = render(packet);
    const encode = (text: string) => agentInputPrompt(config, aliasCompilerPrompt(text).prompt, schema);
    const maxTokens = estimatedTokenCount(encode(original));
    const budget = { maxChars: 90000, maxTokens };
    assert.equal(auditReviewPrompt(config, packet, stage, budget, render), original);
    const recorded: AuditTransport[] = [];
    const bounded = auditReviewPrompt(config, packet, stage, { ...budget, maxTokens: maxTokens - 1 }, render, info => recorded.push(info));
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.original_tokens, maxTokens);
    assert.equal(recorded[0]!.estimated_tokens, estimatedTokenCount(encode(bounded)));
    assert.ok(recorded[0]!.estimated_tokens < maxTokens);
    const received = parse(bounded);
    assert.deepEqual(received.current_pages[0].unchanged_from_proposal, ["body"]);
    assert.equal(received.current_pages[0].body, undefined);
    received.current_pages[0].body = received[key].pages[0].body;
    delete received.current_pages[0].unchanged_from_proposal;
    assert.deepEqual(received, packet);
    assert.equal(render(packet), original);
    assert.throws(() => auditReviewPrompt(config, packet, stage, { maxChars: 200 }, render), AgentInputBudgetExceeded);
  });
}

test("changed text, reordered claims, different slugs and truncated views cannot be shared", async (t) => {
  const { config, page } = await fixture(t);
  const a = page("alpha");
  a.body = "X".repeat(1500);
  a.claims[0]!.text = "one ".repeat(320);
  a.claims.push({ ...a.claims[0]!, text: "two ".repeat(320) });
  const packet = { audit_kind: "deep", current_pages: [a], proposal: proposal([structuredClone(a)]) };
  const candidate = packet.proposal.pages[0]!;
  const call = () => {
    const chars = agentInputPrompt(config, aliasCompilerPrompt(render(packet)).prompt, "review.schema.json").length;
    return auditReviewPrompt(config, packet, "deep review", { maxChars: chars - 1 }, render);
  };
  candidate.body += "!";
  candidate.sources[0]!.locator = "chars:1-59";
  assert.deepEqual(parse(call()).current_pages[0].unchanged_from_proposal, ["claims"]);
  candidate.claims.reverse();
  assert.throws(call, AgentInputBudgetExceeded);
  candidate.claims.reverse();
  candidate.slug = "other";
  assert.throws(call, AgentInputBudgetExceeded);
  candidate.slug = a.slug;
  Object.assign(a, { body_truncated: true });
  assert.throws(call, AgentInputBudgetExceeded);
});

test("single-page review overflow preserves the finding, advances past the page and resumes without publishing the draft", async (t) => {
  const { config, store, page, segmentRunner } = await fixture(t);
  const current = page("alpha");
  new Publisher(config, store).publish(proposal([current, page("beta")]), "fixture");
  const initial = store.wikiPage("alpha");
  const generation = store.getState("current_generation");
  const candidate = proposal([{ ...current, body: "An unreviewed replacement. ".repeat(1300) }]);
  candidate.reason = "Private diagnosis to be reassessed";
  const calls: string[] = [];
  const parts = segmentRunner((packet, role) => {
    calls.push(role + "-" + packet.phase);
    if (packet.phase === "coherence") {
      assert.match(JSON.stringify(packet.units), /Private diagnosis to be reassessed/);
      return { verdict: "concern", summary: "The supplied evidence does not resolve the concern" };
    }
  });
  const runner = { async run(...args: Parameters<AgentRunner["run"]>) {
    const [role, text, schema] = args;
    if (schema === "segment-review.schema.json") return parts.run(...args);
    calls.push(role);
    assert.equal(role, "doctor");
    return parse(text).pages[0].slug === "alpha" ? structuredClone(candidate) : parts.run(...args);
  } } as AgentRunner;
  const run = () => new Doctor(config, new Store(config, { readOnly: false }), runner).semantic();
  const first = await run();
  assert.equal(first.status, "partial");
  assert.equal(first.phase, "segmented-review");
  assert.equal((first.coverage as { audited_pages: number }).audited_pages, 0);
  const saved = progressData(store, "semantic", "alpha") as { passed: unknown[]; reviewNotes: string };
  assert.equal(saved.passed.length, 1);
  assert.match(saved.reviewNotes, /Private diagnosis/);
  assert.doesNotMatch(JSON.stringify(saved), /An unreviewed replacement/);
  const log = JSON.stringify(workerReceipt({ health: [first] }));
  assert.doesNotMatch(log, /Private diagnosis|An unreviewed replacement/);
  assert.match(log, /review-needs-split/);
  const next = await run();
  assert.deepEqual((next.coverage as { audited_slugs: string[] }).audited_slugs, ["beta"]);
  const final = await run();
  assert.equal(final.decision, "no-change");
  assert.equal((final.coverage as { audited_pages: number }).audited_pages, 0);
  assert.equal(backlog(store, "semantic").get("alpha")?.reason, "review-concern");
  assert.deepEqual(calls, ["doctor", "doctor-segment", "doctor", "skeptic-coherence"]);
  assert.deepEqual(store.wikiPage("alpha"), initial);
  assert.equal(store.getState("current_generation"), generation);
});

test("large adjudication feedback is fully reviewed in slices, with a separate final pass", async (t) => {
  const { config, store, page, segmentRunner } = await fixture(t);
  const current = page("alpha");
  new Publisher(config, store).publish(proposal([current]), "fixture");
  const generation = store.getState("current_generation");
  const actions = Array.from({ length: 16 }, (_, i) => "Check " + i + " " + "x".repeat(1900));
  const chunks: string[] = [];
  let finalCalls = 0;
  const parts = segmentRunner((packet, role) => {
    if (packet.phase === "coherence") {
      assert.equal(role, "skeptic");
      assert.match(JSON.stringify(packet.units), /review_note_units/);
      finalCalls++;
    }
    for (const unit of packet.units) {
      const part = (unit as { unresolved_review_notes?: { text: string } }).unresolved_review_notes;
      if (part) chunks.push(part.text);
    }
  });
  const runner = { async run(...args: Parameters<AgentRunner["run"]>) {
    const [role, , schema] = args;
    if (schema === "segment-review.schema.json") return parts.run(...args);
    if (role === "doctor") return proposal([current]);
    assert.equal(role, "skeptic");
    return { verdict: "revise", reason: "Unverified conditions", unsupported_claims: [], conflicts: [], required_actions: actions };
  } } as AgentRunner;
  const run = () => new Doctor(config, new Store(config, { readOnly: false }), runner).semantic(true);
  const first = await run();
  assert.equal(first.phase, "segmented-review");
  assert.match(JSON.stringify(workerReceipt({ health: [first] })), /adjudication/);
  assert.doesNotMatch(JSON.stringify(workerReceipt({ health: [first] })), /Unverified conditions/);
  assert.equal((first.coverage as { audited_pages: number }).audited_pages, 0);
  for (let i = 0; i < 12 && backlog(store, "deep").size; i++) await run();
  assert.equal(finalCalls, 1);
  assert.ok(chunks.length > 1);
  assert.deepEqual(JSON.parse(chunks.join("")).review.required_actions, actions);
  assert.equal(backlog(store, "deep").size, 0);
  assert.equal(store.getState("current_generation"), generation);
});

test("an adjudicator cannot replace a different existing page outside the audit", async (t) => {
  const { config, store, page } = await fixture(t);
  new Publisher(config, store).publish(proposal([page("alpha"), page("beta")]), "fixture");
  const original = store.wikiPage("beta");
  const runner = { async run(role: string) {
    if (role === "doctor") return proposal([page("alpha")]);
    if (role === "skeptic") return { verdict: "revise", reason: "Check scope", unsupported_claims: [], conflicts: [], required_actions: [] };
    assert.equal(role, "adjudicator");
    return proposal([{ ...page("beta"), body: "Disallowed change" }]);
  } } as unknown as AgentRunner;
  await assert.rejects(new Doctor(config, store, runner).semantic(), /outside the supplied audit batch/);
  assert.deepEqual(store.wikiPage("beta"), original);
});

for (const concurrentPublication of [false, true]) {
  test("a compact review keeps the original publication gate" + (concurrentPublication ? " during a concurrent update" : ""), async t => {
    const { config, store, page } = await fixture(t);
    const current = page("alpha");
    current.body = "Only use the documented release gate for this environment. ".repeat(195).trim();
    const publisher = new Publisher(config, store);
    publisher.publish(proposal([current]), "fixture");
    const before = store.wikiPage("alpha")!;
    const updated = { ...current, summary: "Review the documented conditions in this project." };
    const roles: string[] = [];
    const runner = { async run(role: string, text: string) {
      roles.push(role);
      if (role === "doctor") return proposal([updated]);
      assert.equal(role, "skeptic");
      const review = parse(text);
      assert.deepEqual(review.current_pages[0].unchanged_from_proposal, ["body"]);
      assert.equal(review.current_pages[0].summary, before.summary);
      assert.equal(review.proposal.pages[0].body, before.body);
      assert.equal(review.proposal.pages[0].summary, updated.summary);
      assert.equal(review.evidence.length, 1);
      assert.deepEqual(review.current_pages[0].claims, review.proposal.pages[0].claims);
      if (concurrentPublication) publisher.publish(proposal([page("new-page")]), "other evidence");
      return { verdict: "accept", reason: "Supported", unsupported_claims: [], conflicts: [], required_actions: [] };
    } } as unknown as AgentRunner;
    const check = new Doctor(config, store, runner).semantic();
    if (concurrentPublication) {
      await assert.rejects(check, /snapshot changed/);
      assert.deepEqual(store.wikiPage("alpha"), before);
      assert.ok(store.wikiPage("new-page"));
    } else {
      const result = await check;
      const review = (result.input_budget as { review: AuditTransport }).review;
      assert.ok(review.original_chars > 27000 && review.input_chars <= 27000);
      assert.equal((result.published as { published: boolean }).published, true);
      assert.equal(store.wikiPage("alpha")!.summary, updated.summary);
      assert.equal(store.wikiPage("alpha")!.body, before.body);
      const log = JSON.stringify(workerReceipt({ health: [result] }));
      assert.match(log, /"shared_fields":1/);
      assert.ok(!log.includes(updated.summary));
    }
    assert.deepEqual(roles, ["doctor", "skeptic"]);
  });
}
