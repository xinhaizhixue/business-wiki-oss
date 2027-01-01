import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { AgentInvocationFailure, invalidAgentOutput, type AgentRunner } from "../src/agent.js";
import { AgentInputBudgetExceeded, agentInputPrompt } from "../src/agent-output.js";
import type { BusinessWikiConfig, WikiPage } from "../src/contracts.js";
import { boundedStructuralAudit, Doctor, healthDue, semanticPromptLimits } from "../src/doctor.js";
import { backlog, deferPage, progressData, progressSummary } from "../src/maintenance-progress.js";
import { crossSection } from "../src/review-continuation.js";
import { reviewSegments } from "../src/segment-review.js";
import { checkedPosition, citationRange, positionToken } from "../src/citation-range.js";
import { citationWindow, citedPassages, passageExcerpt } from "../src/review-citations.js";
import { AgentBudgetExhausted, withAgentBudget, reserveAgentCall } from "../src/agent-budget.js";
import { addText } from "../src/ingest.js";
import { normalizeProposal, preserveVerifiedClaims } from "../src/normalization.js";
import { Publisher, structuralReport } from "../src/publisher.js";
import { repairKnowledgeNavigation } from "../src/knowledge-maintenance.js";
import { sourceRoles } from "../src/source-roles.js";
import { referenceKey } from "../src/validation.js";
import { Pipeline } from "../src/pipeline.js";
import { Worker } from "../src/worker.js";
import { Store } from "../src/store.js";
import { validateProposal } from "../src/validation.js";

import { maintenanceFixture, proposal, smallBudget, type MaintenanceFixture, type ReviewPacket } from "./maintenance-fixture.js";

let root: string;
let config: BusinessWikiConfig;
let store: Store;
let source: string;
let page: MaintenanceFixture["page"];
let segmentRunner: MaintenanceFixture["segmentRunner"];
let dispose: MaintenanceFixture["dispose"];
beforeEach(async () => {
  ({ root, config, store, source, page, segmentRunner, dispose } = await maintenanceFixture());
});
afterEach(() => dispose());

test("inherited applicability restores its exact existing source without inventing evidence", () => {
  const previous = page("scoped-record");
  previous.applicability = { version: 1, required: true, subjects: [{ id: "topic:menu", aliases: [] }], actions: [], excluded_actions: [], excluded_subjects: [],
    environments: [], conditions: [], requires: [], supersedes: [], conflicts: [], evidence: structuredClone(previous.sources) };
  new Publisher(config, store).publish(proposal([previous]), "fixture");
  const changed = page(previous.slug); changed.sources[0]!.locator = "different model shorthand";
  const retained = preserveVerifiedClaims(store, proposal([changed]));
  assert.deepEqual(retained.pages[0]!.applicability, previous.applicability);
  assert.deepEqual(retained.pages[0]!.sources, previous.sources);
  validateProposal(config, store, retained);
  retained.pages[0]!.applicability!.evidence[0]!.source_id = "not-a-real-source";
  assert.throws(() => validateProposal(config, store, retained), /exactly match a page source/);
});

test("restoring a verified claim keeps a separately bound scope locator on the same source", () => {
  const previous = page("two-passages");
  previous.claims[0]!.status = "verified";
  new Publisher(config, store).publish(proposal([previous]), "fixture");
  const changed = page(previous.slug);
  const scope = { source_id: source, locator: "chars:60-100" };
  changed.sources = [scope];
  changed.claims[0]!.evidence = [scope];
  changed.applicability = { version: 1, required: true, subjects: [{ id: "topic:gate", aliases: [] }], actions: [], excluded_actions: [], excluded_subjects: [],
    environments: [], conditions: [], requires: [], supersedes: [], conflicts: [], evidence: [scope] };
  const draft = normalizeProposal(proposal([changed]) as unknown as Record<string, unknown>);
  const retained = preserveVerifiedClaims(store, draft);
  const candidate = retained.pages[0]!;
  assert.deepEqual(candidate.claims, previous.claims);
  validateProposal(config, store, retained);
  assert.deepEqual(candidate.sources, [scope]);
  assert.deepEqual(candidate.applicability, changed.applicability);
  assert.deepEqual(preserveVerifiedClaims(store, retained), retained);
  candidate.applicability!.evidence[0]!.locator = "chars:90-108";
  assert.throws(() => validateProposal(config, store, retained), /exactly match a page source/);
});

test("normalization coalesces only duplicate claims with identical status, confidence and evidence", () => {
  const p = page("duplicate"); p.claims.push(structuredClone(p.claims[0]!));
  const same = normalizeProposal(proposal([p]) as unknown as Record<string, unknown>);
  assert.equal(same.pages[0]!.claims.length, 1);
  p.claims[1]!.confidence = 0.8;
  const conflicting = normalizeProposal(proposal([p]) as unknown as Record<string, unknown>);
  assert.equal(conflicting.pages[0]!.claims.length, 2);
  assert.throws(() => validateProposal(config, store, conflicting), /duplicate normalized claim text/);
});

test("bounded structural audit retains full counts and errors while bounding issue details", () => {
  const report = { status: "unhealthy", issues: Array.from({ length: 10000 }, (_, i) => ({ kind: i ? "orphan" : "missing-evidence", severity: i ? "warning" : "error", target: "target", message: "Long detail ".repeat(200) })) };
  const bounded = boundedStructuralAudit(report, new Set(["target"]));
  assert.equal(bounded.status, "unhealthy"); assert.equal(bounded.total_issues, 10000);
  assert.equal((bounded.issues as unknown[]).length, 24); assert.equal(bounded.omitted_issues, 9976);
  assert.deepEqual(bounded.issue_counts, { "missing-evidence:error": 1, "orphan:warning": 9999 });
  assert.ok(JSON.stringify(bounded).length < 30000);
});

test("an extractor can return just the new claim without hiding verified history from review", async () => {
  const previous = page("menu-history");
  previous.claims[0]!.status = "verified";
  new Publisher(config, store).publish(proposal([previous]), "fixture");
  const id = "evt-preview-rule";
  const rule = "For preview, confirm the region too.";
  store.importSpooledEvent({ id, event_type: "Stop", cwd: root, payload: { message: rule },
    priority: 1, created_at: "2026-01-01T00:00:00Z" });
  const roles: string[] = [];
  const runner = { async run(role: string, text: string) {
    roles.push(role);
    if (role === "investigator") return { summary: rule, risk: "low", existing_pages_to_update: [previous.slug],
      durable_items: [], contradictions: [], ignored_material: [] };
    const packet = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    if (role === "extractor") {
      const [target] = packet.proposal_capacity.existing_pages_near_capacity;
      assert.equal(target.slug, previous.slug);
      assert.equal(target.verified_claims, 1);
      assert.match(text, /omit unchanged verified claims/);
      const change = page(previous.slug);
      change.body += " " + rule;
      change.sources = packet.evidence[0].citation_references;
      change.claims = [{ text: rule, status: "provisional", confidence: 0.7, evidence: change.sources }];
      return proposal([change]);
    }
    assert.equal(role, "skeptic");
    const draft = packet.proposal.pages[0];
    assert.deepEqual(draft.claims.map((c: { text: string }) => c.text), [rule, previous.claims[0]!.text]);
    assert.equal(store.wikiPage(previous.slug)!.body, previous.body);
    return { verdict: "accept", reason: "Separate requirements", unsupported_claims: [], conflicts: [], required_actions: [] };
  } } as unknown as AgentRunner;
  await new Pipeline(config, store, runner).processItems("events", store.claimEventIds([id]));
  assert.deepEqual(roles, ["investigator", "extractor", "skeptic"]);
  const published = store.wikiPage(previous.slug)!;
  assert.deepEqual(published.claims.filter(c => c.status === "verified"), previous.claims);
  assert.equal(published.claims.find(c => c.text === rule)?.evidence[0]?.source_id, id);
  assert.equal(published.body, previous.body + " " + rule);
});

test("a compact ruling keeps the revised scope and restores same-page evidence once", async () => {
  const original = page("menu-history");
  const history = { text: "Existing records must keep their exact evidence references.", status: "verified" as const,
    confidence: 0.91, evidence: [{ source_id: source, locator: "chars:60-100" }] };
  original.claims.push(history);
  new Publisher(config, store).publish(proposal([original]), "fixture");
  const update = page(original.slug);
  update.applicability = { version: 1, required: true, subjects: [{ id: "topic:menu", aliases: [] }],
    actions: [], excluded_actions: ["deploy"], excluded_subjects: [], environments: [], conditions: ["Preview only"],
    requires: [], supersedes: [], conflicts: [], evidence: structuredClone(update.sources) };
  const draft = preserveVerifiedClaims(store, proposal([update]));
  const note = draft.issues[0]!;
  draft.issues.push({ ...note, severity: "warning" });
  const runner = { run: async (role: string, prompt: string) => {
    assert.equal(role, "adjudicator");
    assert.match(prompt, /omit unchanged verified claims/);
    const packet = JSON.parse(prompt.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    assert.equal(packet.protected_existing_verified_claims[0].claims[0].text, history.text);
    const response = packet.extractor_proposal;
    response.pages[0].claims = response.pages[0].claims.filter((claim: { status: string }) => claim.status !== "verified");
    response.pages[0].body += " For preview only.";
    return response;
  } } as unknown as AgentRunner;
  const result = await new Pipeline(config, store, runner).adjudicate(draft, {
    verdict: "revise", reason: "Scope", unsupported_claims: [], conflicts: [], required_actions: ["Clarify preview only."],
  }, { evidence: store.evidenceRecords([source]), evidence_batch: [source] }, [], { outputRetry: true });
  assert.deepEqual(result.pages[0]!.claims, original.claims);
  assert.deepEqual(result.pages[0]!.applicability, update.applicability);
  assert.match(result.pages[0]!.body, /For preview only/);
  assert.deepEqual(result.issues, draft.issues);
});

test("the first ruling flags unavailable draft and review links without guessing replacements", async () => {
  const publisher = new Publisher(config, store);
  publisher.publish(proposal([page("preview-target")]), "fixture");
  const draft = page("preview-guide");
  draft.body += " [[preview-target|Preview]] [[preview-steps]] [[absent-guide]]";
  draft.links = ["preview-target"];
  const change = proposal([draft, page("preview-steps")]);
  const review = { verdict: "revise" as const, reason: "Clarify links", unsupported_claims: [], conflicts: [],
    required_actions: ['See `preview-targt`, "preview-tagret" and [[preview-steps]].'] };
  const before = structuredClone(change);
  const runner = { async run(role: string, input: string) {
    assert.equal(role, "adjudicator");
    const packet = JSON.parse(input.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    if (store.wikiPage("absent-guide")) {
      assert.equal(packet.unavailable_link_targets, undefined);
    } else {
      assert.deepEqual(packet.unavailable_link_targets, ["absent-guide", "preview-targt", "preview-tagret"]);
    }
    assert.deepEqual(packet.skeptic_or_gate_review, review);
    assert.equal(packet.extractor_proposal.pages[0].body, draft.body);
    return packet.extractor_proposal; // A model ignoring the finding still cannot publish.
  } } as unknown as AgentRunner;
  const pipeline = new Pipeline(config, store, runner);
  const result = await pipeline.adjudicate(change, review, {}, []);
  assert.deepEqual(change, before);
  assert.throws(() => publisher.publish(result, "invalid"), /broken-link.*absent-guide/);
  assert.equal(store.wikiPage(draft.slug), null);
  publisher.publish(proposal([page("absent-guide"), page("preview-targt"), page("preview-tagret")]), "new destinations");
  publisher.publish(await pipeline.adjudicate(change, review, {}, []), "valid");
  assert.equal(store.wikiPage(draft.slug)!.body, draft.body);
});

test("a ruling sees occupied titles without disclosing unrelated pages or blocking a joint rename", async () => {
  const publisher = new Publisher(config, store);
  const earlier = page("private-old-slug");
  earlier.title = "Übersicht";
  earlier.aliases = ["Second name"];
  const other = page("current");
  publisher.publish(proposal([earlier, other]), "fixture");
  const review = { verdict: "revise" as const, reason: "Clarify scope", unsupported_claims: [], conflicts: [],
    required_actions: ["Keep the exception."] };
  const draft = { ...other, title: "übersicht" };
  const sibling = { ...page("separate"), title: "Second name" };
  const proposed = proposal([draft, sibling]);
  let calls = 0;
  const runner = { async run(_role: string, text: string, _schema: string, options: { fresh: boolean }) {
    const packet = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    assert.deepEqual(packet.skeptic_or_gate_review, review);
    if (++calls < 3) {
      assert.deepEqual(packet.occupied_title_slugs, ["current"]);
      assert.ok(!text.includes(earlier.slug));
      assert.equal(options.fresh, true);
    } else {
      assert.equal(packet.occupied_title_slugs, undefined);
      assert.equal(options.fresh, false);
    }
    return packet.extractor_proposal;
  } } as unknown as AgentRunner;
  const pipeline = new Pipeline(config, store, runner);
  const refused = await pipeline.adjudicate(proposed, review, {}, []);
  assert.throws(() => publisher.publish(refused, "conflict"), /duplicate-title/);
  assert.equal(store.wikiPage(other.slug)!.title, other.title);
  const plain = page("plain");
  plain.title = "发布 Checklist";
  publisher.publish(proposal([plain]), "indexed title");
  await pipeline.adjudicate(proposal([{ ...other, title: "发布 CHECKLIST" }, sibling]), review, {}, []);
  const swap = proposal([draft, { ...earlier, title: other.title }, sibling]);
  publisher.publish(await pipeline.adjudicate(swap, review, {}, []), "joint rename");
  assert.equal(store.wikiPage(other.slug)!.title, draft.title);
  assert.equal(store.wikiPage(earlier.slug)!.title, other.title);
  assert.equal(calls, 3);
});

test("a compact repair restores the verified history and unchanged scope before independent review", async () => {
  const original = page("retained-history");
  original.claims.push({ text: "Existing records must keep their exact evidence references.", status: "verified",
    confidence: 0.91, evidence: [{ source_id: source, locator: "chars:60-100" }] });
  original.applicability = { version: 1, required: true, subjects: [{ id: "topic:menu", aliases: [] }],
    actions: [], excluded_actions: ["deploy"], excluded_subjects: [], environments: [], conditions: ["Preview only"],
    requires: [], supersedes: [], conflicts: [], evidence: structuredClone(original.sources) };
  new Publisher(config, store).publish(proposal([original]), "fixture");
  const repair = page(original.slug);
  repair.summary = "Check the documented target before preview.";
  const roles: string[] = [];
  const runner = { async run(role: string, text: string) {
    roles.push(role);
    if (role === "doctor") {
      assert.match(text, /minified JSON/);
      return proposal([repair]);
    }
    const packet = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    const draft = packet.proposal.pages[0];
    assert.deepEqual(draft.claims, packet.current_pages[0].claims);
    assert.deepEqual(draft.applicability, packet.current_pages[0].applicability);
    assert.notEqual(store.wikiPage(original.slug)!.summary, repair.summary);
    return { verdict: "accept", reason: "Evidence checked", unsupported_claims: [], conflicts: [], required_actions: [] };
  } } as unknown as AgentRunner;
  await new Doctor(config, store, runner).semantic();
  assert.deepEqual(roles, ["doctor", "skeptic"]);
  const result = store.wikiPage(original.slug)!;
  assert.deepEqual(result.claims, original.claims);
  assert.deepEqual(result.applicability, original.applicability);
  assert.equal(result.summary, repair.summary);
});

test("Doctor charges the complete transmitted prompt and advances its cursor across publications", async () => {
  config.health = { max_prompt_chars: 80000, max_prompt_tokens: 22000, semantic_batch_pages: 1 };
  new Publisher(config, store).publish(proposal([page("a-record"), page("b-record")]), "fixture");
  const captured: string[] = [];
  const runner = { async run(_role: string, text: string, _schema: string, options: { validate?: (value: Record<string, unknown>) => void }) {
    captured.push(text);
    const value = { decision: "noop", risk: "low", reason: "No evidenced repair", pages: [], issues: [] }; options.validate?.(value); return value;
  } } as unknown as AgentRunner;
  const doctor = new Doctor(config, store, runner);
  doctor.structural = () => ({ status: "healthy", issues: Array.from({ length: 10000 }, () => ({ kind: "orphan", severity: "warning", target: "a-record", message: "detail ".repeat(500) })) });
  const first = await doctor.semantic();
  assert.equal(first.status, "healthy");
  assert.ok(captured[0]!.length <= semanticPromptLimits(config).chars);
  assert.equal((first.input_budget as { prompt_chars: number }).prompt_chars,
    agentInputPrompt(config, captured[0]!, "proposal.schema.json").length);
  const packet = JSON.parse(captured[0]!.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
  assert.equal(packet.structural_report.total_issues, 10000);
  assert.equal(packet.pages.length, 1);
  new Publisher(config, store).publish(proposal([page("z-later-publication")]), "later evidence");
  const second = await doctor.semantic();
  assert.ok((second.coverage as { start_offset: number }).start_offset > 0);
  assert.equal((second.coverage as { generation_changed_since_previous_batch: boolean }).generation_changed_since_previous_batch, true);
});

test("failed background audits retain their error, do not claim coverage, and schedule a smaller retry", async () => {
  config.health = { semantic_batch_pages: 4 };
  new Publisher(config, store).publish(proposal([page("a"), page("b"), page("c"), page("d")]), "fixture");
  const runner = { async run() { throw new Error("Agent timed out after 600 seconds"); } } as unknown as AgentRunner;
  await assert.rejects(new Doctor(config, store, runner).semantic(), /timed out/);
  const latest = store.latestHealth("semantic")!;
  assert.equal(latest.status, "error");
  const report = JSON.parse(String(latest.report_json));
  assert.equal(report.coverage.audited_pages, 0); assert.ok(report.coverage.attempted_pages >= 4);
  assert.equal(report.next_batch_pages, 2); assert.equal(report.retry_after_seconds, 300);
  assert.equal(store.getState("health_batch_limit_semantic"), "2");
  assert.equal(healthDue(config, store, "semantic"), false);
  const db = store.connect(); try { db.prepare("UPDATE health_runs SET finished_at=? WHERE id=?").run(new Date(Date.now() - 301000).toISOString(), String(latest.id)); } finally { db.close(); }
  assert.equal(healthDue(config, store, "semantic"), true);
});

test("output exhaustion splits the same batch, isolates a failing singleton and recovers on small pages", async () => {
  config.health = { semantic_batch_pages: 4 };
  new Publisher(config, store).publish(proposal(["a", "b", "c", "d", "e"].map(page)), "fixture");
  const failure = new AgentInvocationFailure("doctor", ["output limit exceeded (max_tokens)"],
    [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
  const failed = new Doctor(config, store, { async run() { throw failure; } } as unknown as AgentRunner);
  for (const attempted of [4, 2, 1]) {
    await assert.rejects(failed.semantic(), failure);
    const report = JSON.parse(String(store.latestHealth("semantic")!.report_json));
    assert.equal(report.coverage.attempted_pages, attempted);
    assert.equal(report.coverage.audited_pages, 0);
    assert.equal(report.coverage.attempted_slugs[0], "a");
  }
  assert.equal(backlog(store, "semantic").get("a")?.reason, "isolated-single-page");
  const doctor = new Doctor(config, store, segmentRunner(() => {}));
  const slugs = async () => ((await doctor.semantic()).coverage as { audited_slugs: string[] }).audited_slugs;
  assert.deepEqual(await slugs(), ["b"]);
  assert.deepEqual(await slugs(), ["c", "d"]);
  assert.equal(store.getState("health_batch_limit_semantic"), "4");
  assert.ok(backlog(store, "semantic").has("a"));
});

for (const { failureKind, heavy, groups } of [
  { failureKind: "output-limit", heavy: true, groups: [["a"], ["z"], ["b"], ["c"], ["d"], ["e", "f"]] },
  { failureKind: "agent-timeout", heavy: false, groups: [["a"], ["b"], ["c", "d"], ["e"], ["f"], ["g", "h"]] },
  { failureKind: "output-limit", heavy: false, groups: [["a"], ["b"]] },
] as const) {
  test(`a pair after ${failureKind} finishes separately and protects at most one later pair in ${groups.length} turns`, async t => {
    config.health = { semantic_batch_pages: 2 };
    const pages = groups.flat().filter(slug => slug !== "z").map(page);
    for (const item of pages) {
      if (!heavy && "ab".includes(item.slug)) item.body = item.body.repeat(20);
      if ((heavy ? "cdef" : "efgh").includes(item.slug)) item.body = item.body.repeat(40);
    }
    new Publisher(config, store).publish(proposal(pages), "fixture");
    const failure = new AgentInvocationFailure("doctor", [failureKind === "agent-timeout" ? "timed out" : "output limit exceeded"],
      [{ provider: "traex", model: "default", category: failureKind, occurrences: 1 }]);
    const runner = { async run() { throw failure; } } as unknown as AgentRunner;
    await assert.rejects(new Doctor(config, store, runner).semantic(), failure);
    const first = JSON.parse(String(store.latestHealth("semantic")!.report_json));
    assert.deepEqual(first.coverage.attempted_slugs, ["a", "b"]);
    assert.equal(first.coverage.audited_pages, 0);
    if (heavy) {
      new Publisher(config, store).publish(proposal([page("held"), page("z")]), "new evidence");
      deferPage(store, "semantic", store.wikiPage("held")!, "needs-evidence", {}, 21600);
      deferPage(store, "semantic", store.wikiPage("z")!, "in-progress");
    }
    const resume = async () => new Doctor(config, new Store(config, { readOnly: false }), segmentRunner(() => {})).semantic();
    for (const expected of groups) {
      const result = await resume();
      assert.deepEqual((result.coverage as { audited_slugs: string[] }).audited_slugs, expected);
      const held = (result.input_budget as Record<string, number>).deferred_pair_tokens;
      if (expected[0] === (heavy ? "c" : "e")) assert.ok(held && held >= first.input_budget.estimated_prompt_tokens);
      else assert.equal(held, undefined);
      // A segment can finish between the two halves. Neither a held finding
      // nor an empty backlog should hide the rest of the selected group.
      const finished = Date.parse(String(store.latestHealth("semantic")!.finished_at));
      const clock = t.mock.method(Date, "now", () => finished + 299_999);
      assert.equal(healthDue(config, store, "semantic"), false);
      clock.mock.mockImplementation(() => finished + 300_000);
      const split = expected[0] === "a" || expected[0] === "z" || Boolean(held);
      assert.equal(healthDue(config, store, "semantic"), split, "next turn after " + expected);
      clock.mock.restore();
    }
    assert.equal(store.getState("health_batch_limit_semantic"), "2");
    assert.equal(JSON.parse(store.getState("health_sweep_semantic")!).retry_pair_tokens, undefined);
    assert.equal(store.getState("health_sweep_deep"), null);
  });
}

test("a lighter pair can grow without bypassing an earlier overrun on the next heavy batch", async t => {
  config.health = { deep_batch_pages: 4, batch_interval_hours: 1 };
  const pages = [..."abcdefghijkl"].map(page);
  for (const item of pages) {
    if ("ab".includes(item.slug)) item.body = item.body.repeat(20);
    if ("ef".includes(item.slug)) item.body = item.body.repeat(300);
  }
  new Publisher(config, store).publish(proposal(pages), "fixture");
  store.setState("health_batch_limit_deep", "2");
  const audit = (runner = segmentRunner(() => {})) =>
    new Doctor(config, new Store(config, { readOnly: false }), runner).semantic(true);
  const error = new AgentInvocationFailure("doctor", ["output limit exceeded"],
    [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
  await assert.rejects(audit({ async run() { throw error; } } as unknown as AgentRunner), error);
  const size = JSON.parse(String(store.latestHealth("deep")!.report_json)).input_budget.estimated_prompt_tokens;
  for (const expected of ["a", "b", "cd", "e", "f", "gh", "ijkl"]) {
    const result = await audit();
    assert.deepEqual((result.coverage as { audited_slugs: string[] }).audited_slugs, [...expected]);
    const budget = result.input_budget as Record<string, number>;
    if (expected === "cd") assert.ok(budget.estimated_prompt_tokens! < size);
    if (expected === "e") {
      assert.ok(budget.deferred_batch_tokens! >= 2 * size);
      assert.ok(budget.deferred_pair_tokens! >= size);
    }
    if (expected === "gh") {
      assert.ok(budget.estimated_prompt_tokens! < size);
      assert.equal(JSON.parse(store.getState("health_sweep_deep")!).retry_pair_tokens, undefined);
    }
    if (["e", "f", "gh"].includes(expected)) {
      const finished = Date.parse(String(store.latestHealth("deep")!.finished_at));
      const clock = t.mock.method(Date, "now", () => finished + 299_999);
      assert.equal(healthDue(config, store, "deep"), false);
      clock.mock.mockImplementation(() => finished + 300_000);
      assert.equal(healthDue(config, store, "deep"), expected !== "gh");
      clock.mock.restore();
    }
  }
  assert.equal(store.getState("health_batch_limit_deep"), "4");
});

test("nested splits keep the original audit due until its last page, across restarts", async t => {
  config.health = { deep_batch_pages: 4, batch_interval_hours: 1 };
  const pages = [..."abcdef"].map(page);
  // A lighter second half can still run together once the first pair is done.
  for (const item of pages.slice(0, 2)) item.body = item.body.repeat(20);
  new Publisher(config, store).publish(proposal(pages), "fixture");
  const audit = (runner = segmentRunner(() => {})) =>
    new Doctor(config, new Store(config, { readOnly: false }), runner).semantic(true);
  for (const [category, slugs] of [
    ["output-limit", ["a", "b", "c", "d"]], ["agent-timeout", ["a", "b"]],
  ] as const) {
    const failure = new AgentInvocationFailure("doctor", [category],
      [{ provider: "traex", model: "default", category, occurrences: 1 }]);
    await assert.rejects(audit({ async run() { throw failure; } } as unknown as AgentRunner), failure);
    assert.deepEqual(JSON.parse(String(store.latestHealth("deep")!.report_json)).coverage.attempted_slugs, slugs);
  }
  for (const expected of [["a"], ["b"], ["c", "d"]]) {
    const result = await audit();
    assert.deepEqual((result.coverage as { audited_slugs: string[] }).audited_slugs, expected);
    const end = Date.parse(String(store.latestHealth("deep")!.finished_at));
    const clock = t.mock.method(Date, "now", () => end + 299_999);
    assert.equal(healthDue(config, store, "deep"), false);
    clock.mock.mockImplementation(() => end + 300_000);
    assert.equal(healthDue(config, store, "deep"), !expected.includes("d"), "after " + expected);
    clock.mock.restore();
  }
});

test("a split tail that also overruns keeps the next pair separate through recovery and isolation", async () => {
  config.health = { semantic_batch_pages: 2 };
  const pages = [..."abcdefg"].map(page);
  pages[1]!.body = pages[1]!.body.repeat(40);
  new Publisher(config, store).publish(proposal(pages), "fixture");
  const audit = (runner = segmentRunner(() => {})) => new Doctor(config, store, runner).semantic();
  const overrun = async (category: "agent-timeout" | "output-limit") => {
    const error = new AgentInvocationFailure("doctor", [category],
      [{ provider: "traex", model: "default", category, occurrences: 1 }]);
    await assert.rejects(audit({ async run() { throw error; } } as unknown as AgentRunner), error);
    const report = JSON.parse(String(store.latestHealth("semantic")!.report_json));
    assert.equal(report.coverage.audited_pages, 0);
    return report;
  };
  const passed = async () => ((await audit()).coverage as { audited_slugs: string[] }).audited_slugs;
  assert.deepEqual((await overrun("agent-timeout")).coverage.attempted_slugs, ["a", "b"]);
  assert.deepEqual(await passed(), ["a"]);
  const tail = await overrun("output-limit");
  assert.deepEqual(tail.coverage.attempted_slugs, ["b"]);
  assert.deepEqual(await passed(), ["c"]);
  const first = await overrun("output-limit");
  assert.deepEqual(first.coverage.attempted_slugs, ["d"]);
  assert.ok(first.input_budget.deferred_pair_tokens < tail.input_budget.estimated_prompt_tokens);
  assert.deepEqual(await passed(), ["e"]);
  assert.deepEqual(await passed(), ["f", "g"]);
  assert.deepEqual([...backlog(store, "semantic").keys()].sort(), ["b", "d"]);
});

for (const { size, groups } of [
  { size: 3, groups: [["a"], ["b"], ["c"], ["d", "e"]] },
  { size: 4, groups: [["a", "b"], ["c", "d"], ["e", "f", "g", "h"]] },
]) {
  test(`a split audit of ${size} pages stays reduced until the original group is covered`, async () => {
    config.health = { semantic_batch_pages: size };
    const publisher = new Publisher(config, store);
    publisher.publish(proposal(groups.flat().map(page)), "fixture");
    const failure = new AgentInvocationFailure("doctor", ["output limit exceeded"],
      [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
    const runner = { async run() { throw failure; } } as unknown as AgentRunner;
    await assert.rejects(new Doctor(config, store, runner).semantic(), failure);
    const next = async () => {
      const result = await new Doctor(config, store, segmentRunner(() => {})).semantic();
      return (result.coverage as { audited_slugs: string[] }).audited_slugs;
    };
    publisher.publish(proposal([page("z")]), "later evidence");
    deferPage(store, "semantic", store.wikiPage("z")!, "in-progress");
    assert.deepEqual(await next(), groups[0]);
    assert.deepEqual(await next(), ["z"]);
    for (const group of groups.slice(1)) assert.deepEqual(await next(), group);
    assert.equal(store.getState("health_batch_limit_semantic"), String(size));
    assert.equal(store.getState("health_batch_limit_deep"), null);
  });
}

test("source roles separate claim evidence, scope evidence and further reading without changing references", async () => {
  const p = page("source-roles");
  const extra = (await addText(config, store, "Additional reading with no claim binding.", "Reading", "reference")).source_id;
  const scope = (await addText(config, store, "Only use this gate for the documented menu.", "Scope", "reference")).source_id;
  p.sources.push({ source_id: extra, locator: "extra:full" }, { source_id: scope, locator: "scope:full" });
  p.applicability = { version: 1, required: false, subjects: [], actions: [], excluded_actions: [], excluded_subjects: [], environments: [], conditions: [],
    requires: [], supersedes: [], conflicts: [], evidence: [p.sources[2]!] };
  const snapshot = structuredClone(p.sources); const roles = sourceRoles(p);
  assert.deepEqual(roles.get(referenceKey(p.sources[0]!)), ["claim"]);
  assert.deepEqual(roles.get(referenceKey(p.sources[1]!)), ["supplementary"]);
  assert.deepEqual(roles.get(referenceKey(p.sources[2]!)), ["applicability"]);
  const report = structuralReport(store, new Map([[p.slug, p]]));
  assert.equal(report.metrics.supplementary_references, 1);
  assert.equal(report.observations.filter(item => item.kind === "supplementary-page-source").length, 1);
  assert.deepEqual(p.sources, snapshot);
});

test("catalog repair makes independent notes reachable without editing their facts or sharing private members", async () => {
  const privatePage = { ...page("private-note"), memory_scope: "personal" };
  const projectPage = page("project-note");
  new Publisher(config, store).publish(proposal([privatePage, projectPage]), "fixture");
  const snapshots = [privatePage, projectPage].map(p => ({ slug: p.slug, body: p.body, sources: structuredClone(p.sources), claims: structuredClone(p.claims) }));
  const result = await repairKnowledgeNavigation(store, true);
  assert.equal(result.orphans_after, 0);
  assert.equal(result.original_pages_modified, 0);
  for (const old of snapshots) {
    const now = store.wikiPage(old.slug)!;
    assert.equal(now.body, old.body); assert.deepEqual(now.claims, old.claims); assert.deepEqual(now.sources, old.sources);
  }
  for (const p of store.currentWikiPages().values()) if (p.tags.includes("system-navigation") && p.memory_scope !== "personal") {
    assert.ok(!p.links.includes(privatePage.slug)); assert.equal(p.applicability?.required, false);
  }
  const generation = store.getState("current_generation");
  assert.equal((await repairKnowledgeNavigation(store)).changed_pages, 0);
  assert.equal(store.getState("current_generation"), generation);
  const changed = page(projectPage.slug); changed.memory_scope = "personal";
  new Publisher(config, store).publish(proposal([changed]), "owner narrows scope");
  await repairKnowledgeNavigation(store);
  for (const p of store.currentWikiPages().values()) if (p.tags.includes("system-navigation") && p.memory_scope !== "personal") assert.ok(!p.links.includes(changed.slug));
});

test("catalog repair never overwrites an existing user page in its directory namespace", async () => {
  const userPage = page("wiki-nav-project-reference-1");
  new Publisher(config, store).publish(proposal([userPage, page("another-note")]), "user-authored record");
  const before = store.wikiPage(userPage.slug)!.content_hash;
  await assert.rejects(repairKnowledgeNavigation(store), /refusing to overwrite a user page/);
  assert.equal(store.wikiPage(userPage.slug)!.content_hash, before);
});

test("Worker respects per-run source limits and drains all configured event batches fairly", async () => {
  config.worker = { ...(config.worker as Record<string, unknown>), max_sources_per_run: 2, max_events_per_run: 5, max_events_per_compile: 2, max_run_seconds: 60 };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  for (let i = 0; i < 5; i++) await addText(config, store, `Pending source ${i}.`, `Pending ${i}`, "reference");
  for (let i = 0; i < 8; i++) store.importSpooledEvent({ id: `evt-worker-${i}`, event_type: "UserPromptSubmit", session_id: "fixture", cwd: root,
    payload: { prompt: `Pending event ${i}` }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
  const pipeline = new Pipeline(config, store);
  const batches: Array<{ table: string; ids: string[] }> = [];
  pipeline.processItems = async (table, rows) => {
    batches.push({ table, ids: rows.map(row => row.id) });
    store.finishItems(table, rows.map(row => row.id));
    return { processed: rows.length, published: false };
  };
  const result = await new Worker(config, store, pipeline).runOnce({ force: true, runHealth: false });
  assert.equal(batches.filter(b => b.table === "sources").flatMap(b => b.ids).length, 2);
  assert.deepEqual(batches.filter(b => b.table === "events").map(b => b.ids.length), [2, 2, 1]);
  assert.deepEqual(result.queue_progress, { source_items: 2, event_items: 5, source_limit: 2, event_limit: 5 });
  assert.equal(store.queueCounts()["events.queued"], 3);
});

test("opted-in Worker reserves independent review after one corrected classification within the run limit", async () => {
  config.worker = { ...(config.worker as Record<string, unknown>), max_events_per_run: 1, max_triage_events_per_run: 1, max_run_seconds: 60 };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  for (const id of ["a", "b", "c"]) store.importSpooledEvent({ id: `evt-auto-${id}`, event_type: "UserPromptSubmit", session_id: "fixture", cwd: root,
    payload: { prompt: `independently retained user content ${id}` }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
  const roles: string[] = [];
  const runner = { async run(role: string, _input: string, schema: string, options: { validate?: (v: Record<string, unknown>) => void; beforeAttempt?: () => void }) {
    options.beforeAttempt?.();
    reserveAgentCall(10);
    roles.push(role);
    if (role === "extractor") {
      assert.throws(() => options.validate?.({ decisions: [{ group_id: "G1", decision: "no_durable_change", reason: "x".repeat(701) }] }), /700 characters/);
      options.beforeAttempt?.();
      reserveAgentCall(10);
      roles.push(role);
    }
    const value = schema === "event-triage.schema.json" ? { decisions: [{ group_id: "G1", decision: "no_durable_change", reason: "fixture content assessed independently" }] } :
      { verdict: "accept", reason: "independent fixture review", unsupported_claims: [], conflicts: [], required_actions: [] };
    options.validate?.(value); return value;
  } } as unknown as AgentRunner;
  const pipeline = new Pipeline(config, store, runner);
  pipeline.processItems = async (table, rows) => {
    store.finishItems(table, rows.map(row => row.id)); return { processed: rows.length, published: false };
  };
  store.setState("event-triage.enabled", "1");
  const original = store.evidenceRecords(["evt-auto-a", "evt-auto-b", "evt-auto-c"]).map(r => r.text);
  const result = await new Worker(config, store, pipeline).runOnce({ force: true, runHealth: false });
  assert.deepEqual(roles, ["extractor", "extractor", "skeptic"]);
  assert.equal((result.agent_budget as { calls: number }).calls, 3);
  assert.equal((result.event_triage as { reviewed: number }).reviewed, 1);
  assert.equal(store.queueCounts()["events.done"], 2); assert.equal(store.queueCounts()["events.queued"], 1);
  assert.deepEqual(store.evidenceRecords(["evt-auto-a", "evt-auto-b", "evt-auto-c"]).map(r => r.text), original);
});

test("an invalid adjudicator relation receives exact feedback once and cannot publish before passing it", async () => {
  const valid = page("corrected-reference");
  valid.body = "Keep the original qualification. ".repeat(300) + "Only for local previews.";
  valid.applicability = { version: 1, required: false, subjects: [], actions: [], excluded_subjects: [], excluded_actions: [], environments: [], conditions: [],
    requires: [], supersedes: [], conflicts: [], evidence: structuredClone(valid.sources) };
  const invalid = structuredClone(valid); invalid.applicability!.requires = ["missing-related-record"];
  const prompts: string[] = [];
  const runner = { async run(_role: string, text: string, _schema: string, options: { validate?: (v: Record<string, unknown>) => void }) {
    prompts.push(text); const candidate = proposal([prompts.length === 1 ? invalid : valid]);
    try { options.validate?.(candidate as unknown as Record<string, unknown>); }
    catch (error) { throw new Error(`all configured providers failed: ${String(error)}`); }
    return candidate;
  } } as unknown as AgentRunner;
  const result = await new Pipeline(config, store, runner).adjudicate(proposal([valid]), { verdict: "revise", reason: "Independent original review", unsupported_claims: [], conflicts: [], required_actions: [] }, {}, []);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /minified JSON/);
  assert.ok(prompts.every(text => text.includes(valid.body)));
  assert.ok(prompts[1]!.includes("missing related page missing-related-record"));
  assert.ok(prompts[1]!.includes("adjudicator candidate rejected"));
  assert.notEqual(prompts[0], prompts[1]);
  assert.deepEqual(result.pages[0]!.applicability!.requires, []);
  assert.equal(store.currentPages().size, 0);
});

test("adjudication correction is bounded and never retries a provider error without a rejected candidate", async () => {
  const invalid = page("still-invalid");
  invalid.applicability = { version: 1, required: false, subjects: [], actions: [], excluded_subjects: [], excluded_actions: [], environments: [], conditions: [],
    requires: ["missing-related-record"], supersedes: [], conflicts: [], evidence: structuredClone(invalid.sources) };
  let calls = 0;
  const broken = { async run(_role: string, _text: string, _schema: string, options: { validate?: (v: Record<string, unknown>) => void }) {
    calls++; options.validate?.(proposal([invalid]) as unknown as Record<string, unknown>); return proposal([invalid]);
  } } as unknown as AgentRunner;
  const review = { verdict: "revise" as const, reason: "Independent review", unsupported_claims: [], conflicts: [], required_actions: [] };
  await assert.rejects(new Pipeline(config, store, broken).adjudicate(proposal([invalid]), review, {}, []));
  assert.equal(calls, 2); assert.equal(store.currentPages().size, 0);
  calls = 0;
  const unavailable = { async run() { calls++; throw new Error("401 Unauthorized"); } } as unknown as AgentRunner;
  await assert.rejects(new Pipeline(config, store, unavailable).adjudicate(proposal([invalid]), review, {}, []), /401 Unauthorized/);
  assert.equal(calls, 1);
});


test("a dense audit fits more complete pages without relaxing either input ceiling", async () => {
  config.health = { semantic_batch_pages: 8 };
  const entries = Array.from({ length: 8 }, (_, i) => ({ ...page("dense-" + i), body: "x".repeat(9500) }));
  new Publisher(config, store).publish(proposal(entries), "dense");
  const doctor = new Doctor(config, store, segmentRunner(() => {}));
  const first = await doctor.semantic();
  const budget = first.input_budget as Record<string, number>;
  assert.ok(budget.prompt_chars! <= budget.max_chars! && budget.estimated_prompt_tokens! <= budget.max_tokens!);
  assert.ok(budget.prompt_chars! > budget.max_chars! * 0.75 || budget.estimated_prompt_tokens! > budget.max_tokens! * 0.75);
  const second = await doctor.semantic();
  const slugs = [first, second].flatMap(result => (result.coverage as { audited_slugs: string[] }).audited_slugs);
  assert.deepEqual(slugs, entries.map(item => item.slug));
});

test("a long body that fits with all citations stays whole in the ordinary batch", async () => {
  const rows = ["a", "b"].map(slug => ({ ...page(slug), body: "Keep the whole rule. ".repeat(700) + "End " + slug }));
  new Publisher(config, store).publish(proposal(rows), "long bodies");
  config.health = { semantic_batch_pages: 2 };
  let requests = 0;
  const runner = { async run(_role: string, text: string, schema: string) {
    requests++;
    assert.equal(schema, "proposal.schema.json");
    const packet = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    assert.deepEqual(packet.pages.map((p: WikiPage) => p.body), rows.map(p => p.body));
    assert.ok(packet.pages.every((p: { body_truncated: boolean }) => !p.body_truncated));
    assert.equal(packet.evidence.length, 1);
    const encoded = agentInputPrompt(config, text, schema);
    assert.ok(Buffer.byteLength(encoded) <= 96000);
    return { decision: "noop", risk: "low", reason: "Read all evidence", pages: [], issues: [] };
  } } as unknown as AgentRunner;
  const result = await new Doctor(config, store, runner).semantic();
  assert.deepEqual((result.coverage as { audited_slugs: string[] }).audited_slugs, ["a", "b"]);
  assert.equal(requests, 1);
});

test("a review budget failure immediately halves the complete audit batch without advancing failed coverage", async () => {
  config.health = { semantic_batch_pages: 4 };
  new Publisher(config, store).publish(proposal([page("a"), page("b"), page("c"), page("d")]), "fixture");
  const original = store.getState("current_generation"); const calls: string[] = [];
  const runner = { async run(role: string, text: string, _schema: string, options: { validate?: (value: Record<string, unknown>) => void }) {
    calls.push(role);
    const packet = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    if (role === "skeptic" && packet.current_pages.length === 4) {
      assert.equal(store.getState("current_generation"), original);
      assert.equal(store.getState("health_sweep_semantic"), null);
      throw new AgentInputBudgetExceeded("semantic review", { maxChars: 96000, maxTokens: 24000 }, 97000, 25000);
    }
    const value = role === "doctor" ? proposal([page(packet.pages[0].slug)]) :
      { verdict: "accept", reason: "Independent review accepted", unsupported_claims: [], conflicts: [], required_actions: [] };
    options.validate?.(value as unknown as Record<string, unknown>); return value as unknown as Record<string, unknown>;
  } } as unknown as AgentRunner;
  const result = await new Doctor(config, store, runner).semantic();
  assert.equal(result.status, "healthy"); assert.deepEqual(calls, ["doctor", "skeptic", "doctor", "skeptic"]);
  assert.equal((result.coverage as { audited_pages: number }).audited_pages, 2);
  assert.equal((result.budget_adjustments as unknown[]).length, 1);
  assert.equal(store.getState("health_batch_limit_semantic"), "2");
  assert.equal(JSON.parse(store.getState("health_sweep_semantic")!).after_slug, "b");
});

test("a split after an objection waits for enough requests to finish adjudication", async () => {
  config.health = { semantic_batch_pages: 4 };
  new Publisher(config, store).publish(proposal(["a", "b", "c", "d"].map(slug => page(slug))), "fixture");
  const original = store.getState("current_generation");
  let size = 0;
  const runner = { async run(role: string, text: string, _schema: string, options: { validate?: (value: Record<string, unknown>) => void }) {
    if (role === "doctor") size = JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!).pages.length;
    if (size === 4 && role === "adjudicator") {
      throw new AgentInputBudgetExceeded(role, { maxChars: 96000, maxTokens: 24000 }, 97000, 25000);
    }
    if (size === 4) reserveAgentCall(60); // The first provider exhausted its output limit.
    reserveAgentCall(60);
    const value = role === "skeptic"
      ? { verdict: "revise", reason: "Check the evidence", unsupported_claims: [], conflicts: [], required_actions: ["Check the source"] }
      : proposal([page("a")]);
    options.validate?.(value as unknown as Record<string, unknown>);
    return value;
  } } as unknown as AgentRunner;
  const doctor = new Doctor(config, store, runner);
  const run = (limit: number): Promise<Record<string, unknown>> => withAgentBudget(Date.now() + 60000, limit, async budget => {
    const result = await doctor.semantic();
    return { ...result, calls: budget.calls };
  });
  const stopped = await run(6);
  assert.equal(stopped.calls, 4);
  assert.equal(stopped.reason, "requests");
  assert.equal(stopped.phase, "adjudication");
  assert.equal(stopped.retry_after_seconds, 120);
  assert.equal((stopped.coverage as { audited_pages: number }).audited_pages, 0);
  assert.equal((stopped.coverage as { attempted_pages: number }).attempted_pages, 4);
  assert.equal((stopped.budget_adjustments as { next_batch_pages: number }[])[0]?.next_batch_pages, 2);
  assert.equal(store.getState("health_batch_limit_semantic"), "2");
  assert.equal(store.getState("current_generation"), original);
  assert.equal(store.getState("health_sweep_semantic"), null);
  const resumed = await run(3);
  assert.equal(resumed.calls, 3);
  assert.equal(resumed.status, "healthy");
  assert.deepEqual((resumed.coverage as { audited_slugs: string[] }).audited_slugs, ["a", "b"]);
  assert.equal(JSON.parse(store.getState("health_sweep_semantic")!).after_slug, "b");
  store.setState("health_batch_limit_semantic", "4");
  store.setState("health_sweep_semantic", "{}");
  const immediate = await run(7);
  assert.equal(immediate.calls, 7);
  assert.equal(immediate.status, "healthy");
  assert.deepEqual((immediate.coverage as { audited_slugs: string[] }).audited_slugs, ["a", "b"]);
});

test("an adjudication budget overflow preserves every supplied evidence record and launches no model", async () => {
  let calls = 0;
  const runner = { async run() { calls++; throw new Error("must not run"); } } as unknown as AgentRunner;
  const evidence = [{ id: source, text: "unchanged original evidence ".repeat(1500) }];
  const before = structuredClone(evidence);
  await assert.rejects(new Pipeline(config, store, runner).adjudicate(proposal([page("p")]),
    { verdict: "revise", reason: "review", unsupported_claims: [], conflicts: [], required_actions: [] },
    { evidence }, [], { maxChars: 20000 }), AgentInputBudgetExceeded);
  assert.equal(calls, 0); assert.deepEqual(evidence, before); assert.equal(store.currentPages().size, 0);
});

test("aggregate evidence limits leave unclaimed long records queued without spending their attempts", async () => {
  for (let i = 0; i < 4; i++) store.importSpooledEvent({ id: `evt-long-budget-${i}`, event_type: "UserPromptSubmit", cwd: root,
    payload: { prompt: "尾部必须保留😀".repeat(4000) }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
  const first = store.claimEvents(4); assert.equal(first.length, 1);
  const db = store.connect(); try {
    assert.equal((db.prepare("SELECT count(*) n FROM events WHERE status='queued' AND attempts=0").get() as { n: number }).n, 3);
  } finally { db.close(); }
  store.finishItems("events", first.map(row => row.id));
  assert.equal(store.claimEvents(4).length, 1);
});

test("Worker alternates source coverage, ordinary sources and events under a bounded run", async () => {
  config.worker = { ...(config.worker as Record<string, unknown>), max_sources_per_run: 4, max_events_per_run: 8, max_events_per_compile: 2, max_ingestion_rounds_per_run: 2 };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  const ordinary: string[] = [];
  for (let i = 0; i < 3; i++) ordinary.push((await addText(config, store, `older ordinary record ${i}`, `older ${i}`, "reference")).source_id);
  const long = (await addText(config, store, "long complete source ".repeat(4000), "long", "reference")).source_id;
  for (let i = 0; i < 8; i++) store.importSpooledEvent({ id: `evt-fair-${i}`, event_type: "UserPromptSubmit", cwd: root,
    payload: { prompt: `event ${i}` }, priority: 1, created_at: "2020-01-01T00:00:00Z" });
  const batches: Array<{ table: string; ids: string[] }> = []; const pipeline = new Pipeline(config, store);
  pipeline.processItems = async (table, rows) => { batches.push({ table, ids: rows.map(row => row.id) }); store.finishItems(table, rows.map(row => row.id)); return { processed: rows.length, published: false }; };
  const result = await new Worker(config, store, pipeline).runOnce({ force: true, runHealth: false });
  assert.equal(batches[0]?.table, "sources"); assert.equal(batches[0]?.ids[0], long);
  assert.equal(batches[1]?.table, "events"); assert.ok(batches[2]?.ids.some(id => ordinary.includes(id))); assert.equal(batches[3]?.table, "events");
  assert.equal((result.ingestion_scheduling as { rounds: number }).rounds, 2); assert.equal(store.queueCounts()["events.queued"], 4);
});


test("due audits run before a backlogged ingestion batch and do not repeat in the same run", async () => {
  config.worker = { ...(config.worker as Record<string, unknown>), max_sources_per_run: 1, max_ingestion_rounds_per_run: 1 };
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  await addText(config, store, "pending while the audit is due", "pending", "reference");
  const order: string[] = []; const pipeline = new Pipeline(config, store);
  pipeline.processItems = async (table, rows) => { order.push(table); store.finishItems(table,rows.map(r=>r.id)); return {processed:rows.length,published:false}; };
  const worker = new Worker(config,store,pipeline);
  worker.doctor.structural = () => { order.push("structural"); return {status:"healthy",generation_id:store.getState("current_generation")}; };
  worker.doctor.semantic = async (deep=false) => { order.push(deep?"deep":"semantic"); return {status:"healthy"}; };
  await worker.runOnce({force:true});
  assert.deepEqual(order,["structural","semantic","deep","sources"]);
});

test("long doctor pages survive fresh processes, keep normal work moving, and only count after final review", async () => {
  config.health = { semantic_batch_pages:1, deep_batch_pages:1, segments_per_run:1, max_prompt_chars:20000, max_prompt_tokens:5000 };
  const large = { ...page("b"),body:"The menu gate requires the documented release target.\n".repeat(830).trim() };
  new Publisher(config,store).publish(proposal([page("a"),large,page("c")]),"fixture");
  const packets:ReviewPacket[] = [];
  const runner = segmentRunner((packet,role)=>{
    assert.equal(role,packet.phase==="segment" ? "doctor":"skeptic"); packets.push(packet);
  });
  const run = () => new Doctor(config,new Store(config,{readOnly:false}),runner).semantic(true);
  const first = await run();
  assert.deepEqual((first.coverage as {audited_slugs:string[]}).audited_slugs,["a"]);
  const partial = await run();
  assert.equal((partial.coverage as {audited_pages:number}).audited_pages,0);
  assert.equal((partial.segment as {completed:number}).completed,1);
  assert.equal(backlog(store,"deep").get("b")!.reason,"in-progress");
  const third = (await run()).coverage as Record<string,unknown>;
  assert.deepEqual(third.audited_slugs,["c"]); assert.equal(third.scan_complete,true); assert.equal(third.sweep_complete,false);
  let last = third;
  for (let n=0; n<24 && !last.sweep_complete; n++) last = (await run()).coverage as Record<string,unknown>;
  assert.equal(last.sweep_complete,true); assert.deepEqual(last.audited_slugs,["b"]);
  assert.equal(backlog(store,"deep").size,0);
  assert.equal(packets.at(-1)!.phase,"coherence");
  assert.equal(new Set(packets.map(p=>p.segment)).size,packets.length);
  assert.equal(packets.flatMap(p=>p.units).map(u=>u.body?.text ?? "").join(""),large.body);
  assert.ok(packets.flatMap(p=>p.units).some(u=>u.evidence?.text.includes("gate") && u.claims?.length));
  assert.equal(store.wikiPage("b")!.body,large.body);
});

test("segment receipts invalidate on evidence changes, changed snapshots and malformed acknowledgements remain debt", async () => {
  new Publisher(config,store).publish(proposal([{...page("b"),body:"有依据的事实。".repeat(5300)}]),"fixture");
  const original = store.wikiPage("b")!;
  const seen:string[] = [];
  const pass = segmentRunner(packet=>{seen.push(packet.segment);});
  const check = (runner:AgentRunner) => reviewSegments(store,runner,original,"semantic",smallBudget,1);
  assert.equal((await check(pass)).completed,1);
  const changeEvidence = () => {
    const db=store.connect();
    try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' changed' WHERE id=?").run(source); } finally { db.close(); }
  };
  changeEvidence();
  assert.equal((await check(pass)).completed,1);
  assert.notEqual(seen[0],seen[1]); assert.ok(seen[1]!.startsWith("S1-"));
  const bad = await check(segmentRunner(()=>({checked:[]})));
  assert.equal(bad.reason,"invalid-audit-output"); assert.equal(bad.completed,1); assert.ok(bad.retry_in_seconds>0);
  const timed = await check(segmentRunner(()=>{throw new Error("timed out");}));
  assert.equal(timed.reason,"review-unavailable"); assert.equal(timed.completed,1);
  const debt = await check(segmentRunner(()=>({verdict:"needs_evidence"})));
  assert.equal(debt.reason,"needs-evidence"); assert.equal(debt.complete,false);
  const drift = await check(segmentRunner(()=>{changeEvidence();}));
  assert.equal(drift.reason,"snapshot-changed"); assert.equal(drift.completed,0);
  assert.deepEqual((progressData(store,"semantic","b") as {passed:unknown[]}).passed,[]);
  assert.equal((await check(segmentRunner(()=>{throw new AgentBudgetExhausted("requests");}))).reason,"run-budget");
  assert.equal(backlog(store,"deep").size,0);
});

test("a final contradiction, invalid citation or indivisible claim never passes as a successful segment", async () => {
  new Publisher(config,store).publish(proposal([page("b")]),"fixture");
  const p = store.wikiPage("b")!;
  const runner = segmentRunner(packet=>packet.phase==="coherence" ? {verdict:"concern",summary:"Conflicting expiry dates"}:{});
  const check = () => reviewSegments(store,runner,p,"deep",smallBudget,10);
  const conflict = await check();
  assert.equal(conflict.complete,false); assert.equal(conflict.reason,"review-concern");
  assert.equal(conflict.completed,conflict.total-1);
  p.claims[0]!.evidence[0]!.locator = "chars:10000-99999";
  assert.equal((await check()).reason,"missing-cited-evidence");
  p.claims[0]!.evidence[0]!.locator = "chars:0-59";
  p.claims[0]!.text = "x".repeat(60000);
  const huge = await check();
  assert.equal(huge.reason,"unit-over-budget");
  assert.equal(huge.complete,false);
});

test("background request caps include retries, isolate asynchronous scopes and preserve an ingestion reserve", async () => {
  await Promise.all([1,2,4].map(n => withAgentBudget(Date.now()+9000,n,async budget=>{
    for (let i=0; i<n; i++) { await Promise.resolve(); assert.ok(reserveAgentCall(3600)<=9); }
    assert.throws(()=>reserveAgentCall(60),AgentBudgetExhausted); assert.equal(budget.calls,n);
  })));
  assert.equal(reserveAgentCall(60),60);
  withAgentBudget(Date.now()-1,10,()=>assert.throws(()=>reserveAgentCall(60),AgentBudgetExhausted));
});

test("evidence object key order is immaterial while changing the cited locator still fails",()=>{
  const original=page("key-order");
  original.claims[0]!.status="verified";
  new Publisher(config,store).publish(proposal([original]),"initial");
  const changed=page("key-order");
  changed.claims[0]!.status="verified";
  changed.summary="Reviewed the same record";
  validateProposal(config,store,proposal([changed]));
  changed.claims[0]!.evidence[0]!.locator="chars:1-8";
  assert.throws(()=>validateProposal(config,store,proposal([changed])),/verified/);
});

test("incremental publication keeps a complete, independent history and refuses a stale parent",()=>{
  const publisher=new Publisher(config,store);
  const first=publisher.publish(proposal([page("alpha"),page("beta")]),"first");
  const previous=store.currentWikiPages();
  const revision={...page("alpha"),title:"Alpha v2"};
  const second=publisher.publish(proposal([revision,page("gamma")]),"second");
  assert.equal(store.pagesForGeneration(String(first.generation_id)).size,2);
  assert.equal(store.pagesForGeneration(String(second.generation_id)).size,3);
  assert.equal(store.pagesForGeneration(String(first.generation_id)).get("alpha")?.title,"alpha");
  assert.equal(store.wikiPage("alpha")?.title,"Alpha v2");
  assert.deepEqual(store.wikiPage("beta"),previous.get("beta"));
  assert.throws(()=>store.recordGeneration("invalid",String(first.generation_id),"unexpected","x",previous,{}),/generation changed/);
  const db=store.connect();try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM pages_fts").get()?.n,3);
    assert.equal(db.prepare("SELECT count(*) AS n FROM claims WHERE generation_id<>?").get(String(second.generation_id))?.n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM generations WHERE id='invalid'").get()?.n,0);
  } finally {db.close();}
});

test("legacy overflow resumes immediately and a complete late citation keeps its original bounds in an ordinary audit", async()=>{
  const prefix="unrelated material. ".repeat(420);
  const claim="The menu gate requires the documented release target.";
  const id=(await addText(config,store,prefix+claim,"late evidence","operation-record")).source_id;
  const entry=page("late");
  const locator="chars:"+prefix.length+"-"+(prefix.length+claim.length);
  entry.sources=entry.claims[0]!.evidence=[{source_id:id,locator}];
  const generation=new Publisher(config,store).publish(proposal([entry]),"late fixture").generation_id;
  store.recordHealth("semantic","error",{error:"one bounded Wiki page exceeds semantic health input budget including evidence and structural context"},String(generation),new Date().toISOString());
  assert.ok(healthDue(config,store,"semantic"));
  let calls=0;
  const runner={async run(role:string,text:string) {
    calls++;
    assert.equal(role,"doctor");
    const packet=JSON.parse(text.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    const record=packet.evidence[0];
    assert.equal(record.text,claim);
    assert.equal(record.truncated,true);
    assert.equal(record.metadata.compilation_window.start_char,prefix.length);
    assert.equal(record.metadata.compilation_window.end_char,prefix.length+claim.length);
    assert.equal(record.metadata.compilation_window.locator,locator);
    assert.equal(record.citation_references[0].locator,packet.pages[0].claims[0].evidence[0].locator);
    assert.deepEqual(packet.citation_reference_catalog.map((r:{original_locator:string})=>r.original_locator),[locator]);
    return {decision:"noop",risk:"low",reason:"read the full citation",pages:[],issues:[]};
  }} as unknown as AgentRunner;
  const result=await new Doctor(config,store,runner).semantic();
  assert.equal(calls,1);
  assert.equal((result.coverage as {audited_pages:number}).audited_pages,1);
  assert.equal(healthDue(config,store,"semantic"),false);
});

test("different late intervals on one source never become a fabricated continuous quotation", async () => {
  const text = "A".repeat(9000) + "first" + "B".repeat(500) + "second";
  const id = (await addText(config, store, text, "two intervals", "operation-record")).source_id;
  const entry = page("two-ranges");
  entry.sources = entry.claims[0]!.evidence = ["chars:9000-9005", "chars:9505-9511"].map(locator => ({ source_id: id, locator }));
  new Publisher(config, store).publish(proposal([entry]), "two ranges");
  const passages: string[] = [];
  const runner = segmentRunner(packet => {
    for (const unit of packet.units) if (unit.evidence) passages.push(unit.evidence.text);
  });
  const result = await new Doctor(config, store, runner).semantic();
  assert.deepEqual(passages, ["first", "second"]);
  assert.equal(result.phase, "segmented-review");
  assert.equal((result.coverage as { audited_pages: number }).audited_pages, 1);
});

test("a small configured per-run call ceiling is never raised by maintenance",async()=>{
  config.worker={...(config.worker as Record<string, unknown>),max_agent_calls_per_run:2};
  const pipeline=new Pipeline(config,store,segmentRunner(()=>{}));
  let calls=0;
  pipeline.processItems=async(table,rows)=>{
    for(let i=0;i<2;i++){reserveAgentCall(30);calls++;}
    assert.throws(()=>reserveAgentCall(30),AgentBudgetExhausted);
    store.finishItems(table,rows.map(row=>row.id));
    return {processed:rows.length,published:false};
  };
  await addText(config,store,"separate evidence","fixture","operation-record");
  const result=await new Worker(config,store,pipeline).runOnce({force:true,runHealth:false});
  assert.equal(calls,2);
  assert.equal((result.agent_budget as {max_calls:number}).max_calls,2);
});

test("a TraeX summary over the limit stays pending, including wrapped validation failures", async () => {
  new Publisher(config, store).publish(proposal([page("b")]), "fixture");
  const original = store.wikiPage("b")!;
  const review = (runner: AgentRunner) => reviewSegments(store, runner, original, "semantic", smallBudget, 1);
  const oversized = await review(segmentRunner(() => ({ summary: "字".repeat(601) })));
  assert.equal(oversized.reason, "invalid-audit-output");
  assert.equal(oversized.completed, 0);
  const failure = (category: string) => new AgentInvocationFailure("doctor",
    ["$.summary: must NOT have more than 600 characters"], [{provider:"traex",model:"default",category,occurrences:2}]);
  const wrapped = await review(segmentRunner(() => { throw failure("invalid-output"); }));
  assert.equal(wrapped.reason, "invalid-audit-output");
  assert.equal(wrapped.complete, false);
  assert.ok(wrapped.retry_in_seconds > oversized.retry_in_seconds);
  assert.equal(invalidAgentOutput(failure("agent-auth")), false);
  assert.equal(invalidAgentOutput(new AgentInvocationFailure("doctor", ["validation"], [])), false);
  const outage = await review(segmentRunner(() => { throw failure("agent-timeout"); }));
  assert.equal(outage.reason, "review-unavailable");
  assert.equal((await review(segmentRunner(() => ({summary:"字".repeat(600)})))).completed, 1);
  assert.equal((await review(segmentRunner(packet => {
    assert.equal(packet.phase, "coherence");
    assert.ok(packet.units.some(unit => unit.key === "scope" && unit.claims?.length === 1));
  }))).complete,true);
});

test("segment retries name the exact required keys, reject invented keys and back off per packet", async () => {
  new Publisher(config, store).publish(proposal([page("keys")]), "fixture");
  const current = store.wikiPage("keys")!;
  const run = (runner: AgentRunner) => reviewSegments(store, runner, current, "semantic", smallBudget, 1);
  let encoded = "";
  const wrong = segmentRunner(packet => ({
    checked: [...packet.units.slice(1).map(unit => unit.key), "bogus-key"],
    verdict: "needs_evidence",
  }));
  const invoke = wrong.run.bind(wrong);
  wrong.run = async (...args) => {
    const answer = await invoke(...args);
    encoded = agentInputPrompt(config, args[1], args[2]);
    return answer;
  };
  const first = await run(wrong);
  assert.equal(first.reason, "invalid-audit-output");
  assert.equal(first.completed, 0);
  assert.equal(first.input_chars, encoded.length);
  assert.ok(encoded.length <= smallBudget.maxChars);
  assert.ok(encoded.includes(`segment "${first.segment}" and exactly checked=["U1","U2","U3"]`));
  const saved = progressData(store, "semantic", current.slug) as { error: string };
  assert.match(saved.error, /checked=\["U1","U2","U3"\].*Missing 1, unexpected 1/);
  assert.doesNotMatch(saved.error, /bogus-key/);
  assert.equal((await run(wrong)).retry_in_seconds, 3600);
  assert.equal((await run(wrong)).retry_in_seconds, 21600);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' new' WHERE id=?").run(source); }
  finally { db.close(); }
  const duplicate = await run(segmentRunner(() => ({ checked: ["U1", "U2", "U3", "U3"] })));
  assert.notEqual(first.segment, duplicate.segment);
  assert.ok(duplicate.retry_in_seconds < 21600);
  assert.equal(duplicate.reason, "invalid-audit-output");
  const repair = segmentRunner(() => {});
  const pass = repair.run.bind(repair);
  repair.run = async (...args) => {
    assert.throws(() => args[3]!.validate!({ segment: duplicate.segment, checked: [], verdict: "needs_evidence", summary: "Missing source" }), /Missing 3/);
    return pass(...args);
  };
  assert.equal((await run(repair)).completed, 0);
  assert.match(JSON.stringify(progressData(store, "semantic", current.slug)), /prior objection/);
  assert.equal((await run(segmentRunner(() => {}))).completed, 1);
  assert.equal((await run(segmentRunner(() => {}))).complete, true);
});

test("summary repair cannot approve a concern and repeated overflows back off only for the same packet", async () => {
  new Publisher(config, store).publish(proposal([page("gate")]), "fixture");
  const current = store.wikiPage("gate")!;
  const run = (runner: AgentRunner) => reviewSegments(store, runner, current, "deep", smallBudget, 1);
  const verbose = segmentRunner(() => ({ verdict: "concern", summary: "字🌏".repeat(410) }));
  const rewrite = segmentRunner(() => {});
  rewrite.run = async (...args) => {
    const original = await verbose.run(...args);
    assert.throws(() => args[3]!.validate!(original), /600 characters/);
    return { ...original, summary: "All clear", verdict: "clear" };
  };
  const unsafe = await run(rewrite);
  assert.equal(unsafe.reason, "invalid-audit-output");
  assert.equal(unsafe.completed, 0);
  assert.match(JSON.stringify(progressData(store, "deep", "gate")), /prior objection/);
  const first = await run(verbose);
  const second = await run(verbose);
  const third = await run(verbose);
  assert.ok(first.retry_in_seconds < second.retry_in_seconds);
  assert.equal(second.retry_in_seconds, 3600);
  assert.equal(third.retry_in_seconds, 21600);
  assert.equal(third.completed, 0);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(source); }
  finally { db.close(); }
  const changed = await run(verbose);
  assert.notEqual(changed.segment, third.segment);
  assert.ok(changed.retry_in_seconds < third.retry_in_seconds);
  assert.equal((await run(segmentRunner(() => ({})))).completed, 1);
  assert.equal((await run(segmentRunner(() => ({})))).complete, true);
});

test("a repeated summary overflow splits only the failed packet and preserves complete checks across restarts", async () => {
  const body = "The menu gate requires the documented release target. ".repeat(800).trim();
  new Publisher(config, store).publish(proposal([{ ...page("gate"), body }]), "fixture");
  const current = store.wikiPage("gate")!;
  const run = (runner: AgentRunner, limit = 1) =>
    reviewSegments(new Store(config, { readOnly: false }), runner, current, "applicability", smallBudget, limit);
  const read: ReviewPacket[] = [];
  const reviewer = segmentRunner(packet => { read.push(packet); });
  const first = await run(reviewer);
  assert.equal(first.completed, 1);
  const rejected: ReviewPacket[] = [];
  for (const size of [1200, 660]) {
    const result = await run(segmentRunner(packet => {
      rejected.push(packet);
      return { summary: "字".repeat(size) };
    }));
    assert.equal(result.reason, "invalid-audit-output");
    assert.equal(result.completed, 1);
  }
  assert.equal(rejected[0]!.segment, rejected[1]!.segment);
  assert.ok(rejected[0]!.units.length > 1);
  const resumed = await run(reviewer);
  assert.equal(resumed.total, first.total + 1);
  assert.equal(resumed.completed, 2);
  assert.equal((await run(reviewer)).completed, 3);
  assert.deepEqual(read.slice(1).flatMap(p => p.units), rejected[0]!.units);
  assert.ok(read.slice(1).every(p => p.segment !== rejected[0]!.segment));
  const result = await run(reviewer, 30);
  assert.equal(result.complete, true);
  assert.equal(read.at(-1)!.phase, "coherence");
  assert.equal(read.length, resumed.total);
  assert.equal(read.flatMap(p => p.units).map(unit => unit.body?.text ?? "").join(""), body);
  assert.equal(store.wikiPage("gate")!.applicability, undefined);
});

test("a segment objection reaches the retried slice and the independent final check across interruptions", async () => {
  new Publisher(config, store).publish(proposal([page("gate")]), "fixture");
  const current = store.wikiPage("gate")!;
  const run = (runner: AgentRunner, limit = 1) =>
    reviewSegments(new Store(config, { readOnly: false }), runner, current, "semantic", smallBudget, limit);
  const veto = "Objection from the first slice";
  const final = "Objection from the final check";
  assert.equal((await run(segmentRunner(() => ({ verdict: "concern", summary: veto })))).reason, "review-concern");
  assert.equal((await run(segmentRunner(() => { throw new AgentBudgetExhausted("requests"); }))).reason, "run-budget");
  const seen: ReviewPacket[] = [];
  const visit = segmentRunner(packet => {
    seen.push(packet);
    if (packet.phase === "coherence") return { verdict: "concern", summary: final };
  });
  assert.equal((await run(visit)).reason, "in-progress");
  assert.equal((await run(visit)).reason, "review-concern");
  const retried = await run(segmentRunner(packet => { seen.push(packet); }));
  assert.deepEqual(seen.map(p => p.phase), ["segment", "coherence", "coherence"]);
  assert.ok(seen.every(packet => JSON.stringify(packet).includes(veto)));
  assert.match(JSON.stringify(seen.at(-1)), new RegExp(final));
  assert.equal(retried.complete, true);
  assert.equal(backlog(store, "semantic").size, 0);
  assert.deepEqual(store.wikiPage("gate"), current);
});

test("a legacy veto near the input limit can split its slice without losing evidence or the final objection", async () => {
  new Publisher(config, store).publish(proposal([{ ...page("frost"), body: "A".repeat(14900) }]), "fixture");
  const current = store.wikiPage("frost")!;
  const veto = "Check the expiry " + "资".repeat(575);
  const run = (runner: AgentRunner) => reviewSegments(store, runner, current, "deep", smallBudget, 12);
  const first = await run(segmentRunner(() => ({ verdict: "concern", summary: veto })));
  assert.equal(first.reason, "review-concern");
  const db = store.connect();
  try {
    db.prepare("UPDATE maintenance_progress SET progress_json=json_remove(progress_json, '$.objections') WHERE slug=?").run(current.slug);
  } finally { store.release(db); }
  const seen: ReviewPacket[] = [];
  const result = await run(segmentRunner(packet => { seen.push(packet); }));
  assert.equal(result.complete, true);
  assert.equal(seen.at(-1)?.phase, "coherence");
  assert.ok(seen.every(p => JSON.stringify(p).includes(veto)));
  assert.equal(seen.flatMap(p => p.units.map(u => u.body?.text ?? "")).join(""), current.body);
});

test("repeated objections to one packet remain unresolved and changed evidence resets their delay", async () => {
  new Publisher(config, store).publish(proposal([page("gate")]), "fixture");
  const current = store.wikiPage("gate")!;
  const reminders: boolean[] = [];
  const runner = segmentRunner(packet => {
    reminders.push(JSON.stringify(packet).includes("The gate is disputed"));
    return { verdict: "concern", summary: "The gate is disputed" };
  });
  const run = () => reviewSegments(store, runner, current, "semantic", smallBudget, 1);
  for (const hours of [6, 12, 24, 24]) {
    const result = await run();
    assert.equal(result.reason, "review-concern");
    assert.equal(result.completed, 0);
    assert.equal(result.retry_in_seconds, hours * 3600);
    assert.equal(progressSummary(store, "semantic").waiting_for_evidence, Number(hours === 24));
  }
  assert.equal(backlog(store, "semantic").get("gate")!.reason, "review-concern");
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' correction' WHERE id=?").run(source); }
  finally { db.close(); }
  assert.equal(backlog(store, "semantic").get("gate")!.retryAt, null);
  assert.equal((await run()).retry_in_seconds, 21600);
  assert.deepEqual(reminders, [false, true, true, true, false]);
  assert.equal(progressSummary(store, "semantic").waiting_for_evidence, 0);
  assert.deepEqual(store.wikiPage("gate"), current);
});

test("a rejected single page cannot keep the ordinary audit cursor on that page", async () => {
  config.health = { semantic_batch_pages: 1 };
  new Publisher(config, store).publish(proposal([page("a"),page("b")]), "fixture");
  const runner = { config, async run() {
    throw new AgentInvocationFailure("doctor", ["$.summary: must NOT have more than 600 characters"],
      [{provider:"traex",model:"default",category:"invalid-output",occurrences:2}]);
  } } as unknown as AgentRunner;
  await assert.rejects(new Doctor(config, store, runner).semantic(), /600 characters/);
  assert.equal(backlog(store,"semantic").get("a")?.reason, "isolated-single-page");
  const next = await new Doctor(config,store,segmentRunner(() => {})).semantic();
  assert.deepEqual((next.coverage as {audited_slugs:string[]}).audited_slugs,["b"]);
  assert.equal(next.status,"partial");
});

test("segmented coherence cannot discard a large set of conclusions to fit the last packet",async () => {
  const initial=page("c");
  const many={...initial,claims:Array.from({length:40},(_,i)=>({...initial.claims[0]!,text:"Condition "+i+" "+"subject ".repeat(60)}))};
  new Publisher(config, store).publish(proposal([many]), "fixture");
  const current=store.wikiPage("c")!;
  const result=await reviewSegments(store,segmentRunner(packet=>{assert.notEqual(packet.phase,"coherence");}),
    current,"deep",smallBudget,40);
  assert.equal(result.reason,"coherence-over-budget");
  assert.equal(result.complete,false);
  assert.ok(result.completed>0);
  assert.equal(backlog(store,"deep").get("c")?.reason,"coherence-over-budget");
});

function legacyEvent(size:number) {
  const p=page("legacy-event");
  const id="evt-synthetic-field";
  const raw=JSON.stringify({prompt:"无关的前文 🌏".repeat(size),last_assistant_message:p.claims[0]!.text});
  const db=store.connect();
  try {
    db.prepare("INSERT INTO events(id,event_type,session_id,cwd,payload_json,priority,status,attempts,available_at,created_at,processed_at) VALUES(?,?,?,?,?,?,'done',0,?,?,?)")
      .run(id,"Stop","isolated",root,raw,1,"2025-01-01Z","2025-01-01Z","2025-01-01Z");
  } finally { db.close(); }
  p.sources=[{source_id:id,locator:"turn"}];
  p.claims[0]!.evidence=[{source_id:id,locator:"last_assistant_message"},{source_id:id,locator:"response result"}];
  new Publisher(config,store).publish(proposal([p]),"older message field references");
  return {raw,p:store.wikiPage(p.slug)!};
}

test("non-positional references include the late event field during normal audits, once per record",async()=>{
  const {raw}=legacyEvent(1100);
  assert.ok(raw.length>6000);
  const prompts:string[]=[];
  const runner={config,async run(_role:string,text:string){
    prompts.push(text);
    return {decision:"noop",risk:"low",reason:"checked all fields",pages:[],issues:[]};
  }} as unknown as AgentRunner;
  for (const deep of [false,true]) {
    const report=await new Doctor(config,store,runner).semantic(deep);
    assert.equal((report.coverage as {audited_pages:number}).audited_pages,1);
    const input=JSON.parse(prompts.at(-1)!.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
    assert.equal(input.evidence.length,1);
    assert.equal(input.evidence[0].truncated,false);
    assert.equal(input.evidence[0].text,raw);
  }
});

test("a complete long event and each binding stay together when one packet has enough room",async()=>{
  const {raw,p}=legacyEvent(1650);
  const seen:ReviewPacket[]=[];
  const result=await reviewSegments(store,segmentRunner(packet=>{seen.push(packet);}),p,"deep",{maxChars:65000,maxTokens:30000},10);
  assert.equal(result.complete,true);
  const units=seen.flatMap(item=>item.units).filter(u=>u.evidence);
  assert.equal(units.length,1);
  assert.equal(units[0]!.evidence!.text,raw);
  const bindings=(units[0] as unknown as {bindings:{ref:{locator:string};claim_indices:number[]}[]}).bindings;
  assert.deepEqual(bindings.map(b=>[b.ref.locator,b.claim_indices]),[["turn",[]],["last_assistant_message",[0]],["response result",[0]]]);
  assert.equal(seen.at(-1)!.phase,"coherence");
  assert.equal((seen.at(-1) as ReviewPacket & { page_body: string }).page_body, p.body);
});

test("scope review reads split citations with their original offsets on the first visit and blocks unsupported scope", async () => {
  const { raw, p } = legacyEvent(3200);
  const calls: string[] = [];
  let evidence = "";
  const result = await reviewSegments(store, segmentRunner((packet, role) => {
    assert.equal(role, "skeptic");
    assert.equal(packet.phase, "segment");
    calls.push(packet.segment);
    for (const unit of packet.units) {
      if (!unit.evidence) continue;
      evidence += unit.evidence.text;
      const link = packet.linked_excerpts?.find(row => row.keys.includes(unit.key));
      assert.ok(link);
      for (const excerpt of link.excerpts) assert.equal(excerpt.text, raw.slice(excerpt.start, excerpt.end));
    }
    return { verdict: "needs_evidence", summary: "Unresolved scope" };
  }), p, "applicability", smallBudget, 40);
  assert.equal(result.reason, "needs-evidence");
  assert.equal(result.retry_in_seconds, 21600);
  assert.equal(result.completed, 0);
  assert.equal(result.awaiting_evidence, result.total - 1);
  assert.equal(calls.length, result.awaiting_evidence);
  assert.equal(new Set(calls).size, calls.length);
  assert.equal(evidence, raw);
  assert.deepEqual(store.wikiPage(p.slug), p);
});

test("an idle scope turn can finish coherence without opening another slice or borrowing another request", async () => {
  new Publisher(config, store).publish(proposal([page("last")]), "fixture");
  const current = store.wikiPage("last")!;
  const run = (limit: number) => withAgentBudget(Date.now() + 60000, limit, async budget => {
    const result = await reviewSegments(store, segmentRunner(() => {
      reserveAgentCall(30);
    }), current, "applicability", smallBudget, 1, { finishIfReady: true });
    assert.equal(budget.calls, limit);
    return result;
  });
  const limited = await run(1);
  assert.equal(limited.reason, "run-budget");
  assert.equal(limited.completed, 1);
  const next = await run(1);
  assert.equal(next.complete, true);
  assert.match(next.segment!, /^F/);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(source); }
  finally { db.close(); }
  const both = await run(2);
  assert.equal(both.complete, true);
  assert.equal(both.attempts, 2);
});

test("field-based citations larger than a packet preserve every character on restart and cannot certify a rejected tail",async()=>{
  const {raw,p}=legacyEvent(6400);
  const chunks:string[]=[];
  const throughTail=segmentRunner(packet=>{
    assert.equal(packet.phase,"segment");
    for (const unit of packet.units) {
      if (unit.evidence) {
        assert.ok(unit.claims?.length);
        chunks.push(unit.evidence.text);
        assert.doesNotMatch(unit.evidence.text,/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      }
    }
    if (chunks.join("")===raw) return {verdict:"concern",summary:"tail requires independent review"};
  });
  for(let i=0;i<25;i++){
    const result=await reviewSegments(new Store(config,{readOnly:false}),throughTail,p,"semantic",smallBudget,1);
    assert.equal(result.complete,false);
    if (result.reason==="review-concern")break;
    assert.equal(result.reason,"in-progress");
  }
  assert.equal(chunks.join(""),raw);
  assert.equal(backlog(store,"semantic").get(p.slug)?.reason,"review-concern");
  assert.deepEqual(store.wikiPage(p.slug),p);
});

test("observation-bound passages never collapse distinct captures or expand invalid character offsets",()=>{
  const record={...store.evidenceRecords([source])[0]!,text:"A🌏BCD",observations:[{id:"first"},{id:"second"}]};
  const ref={source_id:source,locator:"chars:1-3",observation_id:"first"};
  const grouped=citedPassages([record],[ref,{...ref,observation_id:"second"}]);
  assert.equal(grouped?.length,2);
  assert.deepEqual(grouped?.map(g=>g.window.text),["🌏","🌏"]);
  assert.deepEqual(grouped?.map(g=>g.window.observation?.id),["first","second"]);
  for(const locator of ["chars:1-2","chars:2-4","chars:4-3","chars:1-1","chars:4-50","chars:1-4x","chars:-2-4","chars:"]) {
    assert.equal(citedPassages([record],[{...ref,locator}]),null,locator);
  }
  assert.equal(citedPassages([record],[{...ref,observation_id:"unknown"}]),null);
  assert.equal(passageExcerpt(record.text,2),"A");
  assert.equal(citationWindow(record,{...ref,source_id:"another"}),null);
});

test("an early missing passage cannot mask a later contradiction, even across restarts", async () => {
  const { raw, p } = legacyEvent(3700);
  const visited: string[] = [];
  let observed = "";
  const run = () =>
    reviewSegments(
      new Store(config, { readOnly: false }),
      segmentRunner((packet) => {
        assert.equal(packet.phase, "segment");
        visited.push(packet.segment);
        observed += packet.units.map((u) => u.evidence?.text ?? "").join("");
        return observed === raw
          ? { verdict: "concern", summary: "The last clause rules this out" }
          : { verdict: "needs_evidence", summary: "No support in this portion" };
      }),
      p,
      "deep",
      smallBudget,
      1,
    );
  let answer = await run();
  assert.equal(answer.reason, "needs-evidence");
  assert.equal(answer.awaiting_evidence, 1);
  assert.equal(answer.completed, 0);
  assert.equal(answer.retry_in_seconds, 0);
  assert.equal(backlog(store, "deep").get(p.slug)!.attempts, 0);
  const [first] = progressSummary(store, "deep").next as Array<Record<string, unknown>>;
  assert.equal(first!.awaiting_evidence, 1);
  assert.equal(first!.finding, "No support in this portion");
  for (let i = 0; i < 30 && answer.reason !== "review-concern"; i++) answer = await run();
  assert.equal(answer.reason, "review-concern");
  assert.equal(observed, raw);
  assert.equal(answer.completed, 0);
  assert.equal(answer.complete, false);
  assert.equal(answer.retry_in_seconds, 21600);
  assert.equal(new Set(visited).size, visited.length);
  assert.equal(backlog(store, "deep").get(p.slug)!.attempts, 1);
  assert.deepEqual(store.wikiPage(p.slug), p);
});

test("held slices require a second exact acknowledgement and a separate whole-page check", async () => {
  const { raw, p } = legacyEvent(3200);
  const visits: string[] = [];
  const held: string[] = [];
  let reconsidered = 0,
    final = 0;
  const check = () =>
    reviewSegments(
      new Store(config, { readOnly: false }),
      segmentRunner((packet, role) => {
        visits.push(packet.segment);
        if (packet.phase === "coherence") {
          final++;
          assert.equal(role, "skeptic");
          assert.equal(reconsidered, held.length);
          assert.ok(reconsidered > 0);
          assert.deepEqual(
            packet.units.map((u) => u.key),
            [...Array.from({ length: packet.units.length - 1 }, (_, i) => "S" + (i + 1)), "scope"],
          );
          const proof = packet.units.at(-1) as unknown as {
            evidence_cross_checks: {
              bindings: { claim_indices: number[] }[];
              excerpts: { start: number; end: number; text: string }[];
            }[];
          };
          const [support] = proof.evidence_cross_checks;
          assert.deepEqual(
            support!.bindings.map((b) => b.claim_indices),
            [[0], [0]],
          );
          assert.ok(support!.excerpts.some((e) => e.text.includes("last_assistant_message")));
          for (const e of support!.excerpts) assert.equal(e.text, raw.slice(e.start, e.end));
          return;
        }
        if (packet.linked_excerpts) {
          assert.match(packet.segment, /^R/);
          assert.ok(held.includes(packet.segment.split("-")[0]!.replace("R", "S")));
          const keys = new Set(packet.units.map((u) => u.key));
          for (const link of packet.linked_excerpts) {
            assert.ok(link.keys.length > 0 && link.keys.every((k) => keys.has(k)));
            for (const x of link.excerpts) assert.equal(x.text, raw.slice(x.start, x.end));
            assert.ok(link.excerpts.some((x) => x.text.includes("last_assistant_message")));
          }
          reconsidered++;
          return;
        }
        if (
          packet.units.some((u) => u.evidence) &&
          !packet.units.some((u) => u.evidence?.text.includes("last_assistant_message"))
        ) {
          held.push(packet.segment.split("-")[0]!);
          return { verdict: "needs_evidence", summary: "Review the final clause" };
        }
      }),
      p,
      "semantic",
      smallBudget,
      1,
    );
  let r = await check();
  for (let i = 0; i < 45 && !r.complete; i++) {
    assert.ok(r.completed < r.total);
    assert.equal(r.retry_in_seconds, 0);
    assert.equal(final, 0);
    r = await check();
  }
  assert.equal(r.complete, true);
  assert.equal(final, 1);
  assert.equal(r.completed, r.total);
  assert.equal(r.awaiting_evidence, 0);
  assert.equal(new Set(visits).size, visits.length);
  assert.equal(backlog(store, "semantic").size, 0);
});

test("an unresolved recheck remains debt and a changed source discards both kinds of receipt", async () => {
  const { p } = legacyEvent(2600);
  const order: string[] = [];
  const run = (max: number) =>
    reviewSegments(
      store,
      segmentRunner((packet) => {
        assert.equal(packet.phase, "segment");
        order.push(packet.segment);
        if (/^([SR]1)-/.test(packet.segment))
          return { verdict: "needs_evidence", summary: "Missing effective date" };
      }),
      p,
      "deep",
      smallBudget,
      max,
    );
  const r = await run(50);
  assert.equal(r.reason, "needs-evidence");
  assert.equal(r.retry_in_seconds, 21600);
  assert.equal(r.complete, false);
  assert.equal(r.awaiting_evidence, 1);
  assert.equal(r.completed, r.total - 2);
  assert.equal(order.length, r.total);
  assert.match(order.at(-1)!, /^R1-/);
  const before = order.length;
  const again = await run(50);
  assert.equal(again.complete, false);
  assert.equal(order.length, before + 1);
  const db = store.connect();
  try {
    db.prepare(
      "UPDATE events SET payload_json=json_set(payload_json,'$.prompt','changed'||json_extract(payload_json,'$.prompt')) WHERE id=?",
    ).run(p.sources[0]!.source_id);
  } finally {
    db.close();
  }
  const restarted = await run(1);
  assert.equal(restarted.completed, 0);
  assert.notEqual(order.at(-1), order[0]);
  assert.match(order.at(-1)!, /^S1-/);
});

test("separate citations for the same claim travel together without borrowing a different claim's evidence", async () => {
  const texts = ["Release gate. " + "x".repeat(9250), "y".repeat(9100) + " Only in staging.", "Unrelated note."];
  const ids: string[] = [];
  for (const [i, text] of texts.entries()) {
    const { source_id } = await addText(config, store, text, "Record " + i, "operation-record");
    store.finishItems("sources", [source_id]);
    ids.push(source_id);
  }
  const entry = page("multi-citation");
  entry.sources = ids.map(source_id => ({ source_id, locator: "document" }));
  entry.claims[0]!.evidence = entry.sources.slice(0, 2);
  entry.claims.push({ ...entry.claims[0]!, text: "Unrelated note.", evidence: [entry.sources[2]!] });
  new Publisher(config, store).publish(proposal([entry]), "multi");
  const current = store.wikiPage(entry.slug)!;
  const seen: string[] = [];
  const runner = segmentRunner((packet, role) => {
    if (packet.phase === "coherence") {
      assert.equal(role, "skeptic");
      assert.deepEqual(seen, texts);
      return;
    }
    const cross = (packet as ReviewPacket & { other_citations?: Array<{
      bindings: Array<{ ref: { source_id: string }; claim_indices: number[] }>;
      excerpts: Array<{ text: string; start: number; end: number }>;
    }> }).other_citations;
    for (const unit of packet.units) if (unit.evidence) seen.push(unit.evidence.text);
    if (!cross) return { verdict: "needs_evidence", summary: "Missing the other half of this claim" };
    const other = packet.units.some(u => u.evidence?.text === texts[0]) ? 1 : 0;
    assert.equal(cross.length, 1);
    assert.deepEqual(cross[0]!.bindings, [{ ref: entry.sources[other], claim_indices: [0] }]);
    for (const ex of cross[0]!.excerpts) assert.equal(ex.text, texts[other]!.slice(ex.start, ex.end));
    assert.ok(cross[0]!.excerpts.some(ex => ex.text.includes(other ? "Only in staging." : "Release gate.")));
  });
  for (const kind of ["semantic", "applicability"] as const) {
    seen.length = 0;
    const run = () => reviewSegments(new Store(config, { readOnly: false }), runner, current, kind, smallBudget, 1);
    assert.equal((await run()).completed, 1);
    assert.equal((await run()).completed, 2);
    assert.equal((await run()).complete, true);
    assert.deepEqual(store.wikiPage(entry.slug), current);
  }
});

test("a final review can read the middle of a cited range and resume just that review once", async t => {
  const inner = "a".repeat(1450) + "stage only" + "b".repeat(1550);
  const { source_id } = await addText(config, store, "OUTSIDE" + inner + "OUTSIDE", "Record", "operation-record");
  store.finishItems("sources", [source_id]);
  const entry = page("original-range");
  entry.claims[0]!.evidence = entry.sources = [{ source_id, locator: "chars:7-" + (7 + inner.length) }];
  new Publisher(config, store).publish(proposal([entry]), "original");
  const current = store.wikiPage(entry.slug)!;
  const finals: ReviewPacket[] = [];
  const run = () => reviewSegments(new Store(config, { readOnly: false }), segmentRunner((packet, role) => {
    assert.doesNotMatch(JSON.stringify(packet), /OUTSIDE/);
    if (packet.phase !== "coherence") return;
    assert.equal(role, "skeptic");
    finals.push(packet);
    return { verdict: "needs_evidence", summary: "Authorization remains unclear" };
  }), current, "semantic", smallBudget, 4);
  assert.equal((await run()).reason, "needs-evidence");
  const scope = finals[0]!.units.at(-1) as Record<string, unknown>;
  assert.deepEqual(scope.evidence_cross_checks, [{
    bindings: [{ ref: entry.sources[0], claim_indices: [0] }],
    excerpts: [{ start: 7, end: 7 + inner.length, text: inner }],
  }]);
  const now = Date.now();
  let clock = now + 7 * 3600_000;
  t.mock.method(Date, "now", () => clock);
  const row = () => backlog(store, "semantic").get(entry.slug)!;
  assert.equal(row().waitingForEvidence, true);
  // Simulate an older final check that received only short excerpts.
  const db = store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET progress_json=json_remove(progress_json,'$.checkedFullContext')`);
  } finally { db.close(); }
  clock = now;
  assert.equal(row().waitingForEvidence, true);
  clock += 7 * 3600_000;
  assert.equal(row().checkOtherCitations, true);
  const resumed = await run();
  assert.equal(resumed.attempts, 1);
  assert.equal(store.getState("maintenance.citations.semantic"), String(clock));
  assert.equal(resumed.complete, false);
  assert.equal(resumed.reason, "needs-evidence");
  assert.equal(finals.length, 2);
  assert.match(JSON.stringify(finals[1]), /Authorization remains unclear/);
  clock += 7 * 3600_000;
  assert.equal(row().waitingForEvidence, true);
  assert.deepEqual(store.wikiPage(entry.slug), current);
});

for (const overBudget of [false, true]) test("legacy final keeps receipts without a call when " +
  (overBudget ? "complete citations would exceed the budget" : "no new text is available"), async t => {
  const entry = page("unchanged-range");
  if (overBudget) {
    const { source_id } = await addText(config, store, "c".repeat(smallBudget.maxChars + 10), "Record", "operation-record");
    store.finishItems("sources", [source_id]);
    entry.claims[0]!.evidence = entry.sources = [{ source_id, locator: "document" }];
  }
  new Publisher(config, store).publish(proposal([entry]), "short");
  const current = store.wikiPage(entry.slug)!;
  const run = (runner: AgentRunner) => reviewSegments(store, runner, current, "deep", smallBudget, 15);
  const result1 = await run(segmentRunner(packet => {
    if (packet.phase !== "coherence") return;
    assert.doesNotMatch(JSON.stringify(packet), /complete_cited_ranges/);
    assert.match(JSON.stringify(packet), /evidence_cross_checks/);
    return { verdict: "needs_evidence" };
  }));
  assert.equal(result1.reason, "needs-evidence");
  const before = progressData(store, "deep", entry.slug);
  const db = store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET progress_json=json_remove(progress_json,'$.checkedFullContext')`);
  } finally { db.close(); }
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 7 * 3600_000);
  assert.equal(backlog(store, "deep").get(entry.slug)!.checkOtherCitations, true);
  const result = await run(segmentRunner(() => assert.fail("no new text to review")));
  assert.equal(result.attempts, 0);
  assert.ok(!store.getState("maintenance.citations.deep"));
  assert.equal(result.complete, false);
  assert.deepEqual(progressData(store, "deep", entry.slug), before);
});

test("cross-section excerpts stay inside one authorized observation, even across surrogate pairs", () => {
  const inner =
    "a".repeat(319) +
    "🌏" +
    "b".repeat(800) +
    '"record_marker":"supported"' +
    "c".repeat(800) +
    "🌏" +
    "d".repeat(639);
  const text = "OUTSIDE" + inner + "OUTSIDE";
  const src = { ...store.evidenceRecords([source])[0]!, text, observations: [{ id: "capture" }] };
  const loc = "original_locator=chars:7-" + (7 + inner.length) + "; section=record_marker";
  const passage = citedPassages([src], [{ source_id: source, locator: loc, observation_id: "capture" }])![0]!;
  const slices = crossSection(passage, []);
  assert.ok(slices.some((x) => x.text.includes("supported")));
  for (const x of slices) {
    assert.ok(x.start >= 7 && x.end <= 7 + inner.length);
    assert.equal(x.text, text.slice(x.start, x.end));
    assert.doesNotMatch(x.text, /OUTSIDE|^[\udc00-\udfff]|[\ud800-\udbff]$/);
  }
  const compact = { ...passage, window: { ...passage.window, text: inner.slice(0, 800) } };
  assert.deepEqual(crossSection(compact, []), [{ start: 7, end: 807, text: inner.slice(0, 800) }]);
});

test("duplicate receipts, invalid keys and held work cannot cover a missing packet", async () => {
  const { p } = legacyEvent(2900);
  const initial: string[] = [];
  await reviewSegments(
    store,
    segmentRunner((packet) => {
      initial.push(packet.segment);
      if (initial.length === 2) return { verdict: "needs_evidence" };
    }),
    p,
    "deep",
    smallBudget,
    3,
  );
  const old = progressData(store, "deep", p.slug) as {
    passed: Array<{ segment: string; checked: string[] }>;
    held: unknown[];
  };
  assert.equal(old.held.length, 1);
  assert.equal(old.passed.length, 2);
  old.passed.push(old.passed[0]!);
  old.passed[1]!.checked = ["forged"];
  const db = store.connect();
  try {
    db.prepare("UPDATE maintenance_progress SET progress_json=? WHERE kind='deep' AND slug=?").run(
      JSON.stringify(old),
      p.slug,
    );
  } finally {
    db.close();
  }
  const seen: string[] = [];
  const check = await reviewSegments(
    store,
    segmentRunner((packet) => {
      seen.push(packet.segment);
    }),
    p,
    "deep",
    smallBudget,
    2,
  );
  assert.deepEqual(seen, [initial[0], initial[2]]);
  assert.equal(check.awaiting_evidence, 1);
  assert.equal(check.completed, 2);
  assert.equal(check.complete, false);
});

test("an invalid linked acknowledgement or changed observation keeps review from passing", async () => {
  const { p } = legacyEvent(2650);
  let linked = "";
  const result = await reviewSegments(
    store,
    segmentRunner((packet) => {
      assert.notEqual(packet.phase, "coherence");
      if (packet.linked_excerpts) {
        linked = packet.segment;
        return { checked: [] };
      }
      if (packet.segment.startsWith("S1-")) return { verdict: "needs_evidence" };
    }),
    p,
    "semantic",
    smallBudget,
    35,
  );
  assert.equal(result.reason, "invalid-audit-output");
  assert.equal(result.awaiting_evidence, 1);
  assert.match(linked, /^R1-/);
  const changed = await reviewSegments(
    store,
    segmentRunner((packet) => {
      assert.equal(packet.segment, linked);
      const db = store.connect();
      try {
        db.prepare("UPDATE events SET payload_json='{}' WHERE id=?").run(p.sources[0]!.source_id);
      } finally {
        db.close();
      }
    }),
    p,
    "semantic",
    smallBudget,
    1,
  );
  assert.equal(changed.reason, "snapshot-changed");
  assert.equal(changed.completed, 0);
  assert.equal(changed.awaiting_evidence, 0);
});

test("legacy annotations keep the original claim bindings and exact character boundaries", () => {
  const record={...store.evidenceRecords([source])[0]!,text:"xA🌏BCD!"};
  const ref=(locator:string)=>({source_id:source,locator});
  const locators=[
    "chars:1-7; section=Appendix 3", "chars:1-7；2.1.3、2.1.4", "chars:1-7（早期版本）",
    "chars:1-7，第三章", "chars:1-7#notes", "document (original_locator=chars:1-7), section A",
    "event; original_locator=chars:1-7; quote chars:2-4, supporting example",
  ];
  const passages=citedPassages([record],locators.map(ref));
  assert.equal(passages?.length,1);
  assert.equal(passages?.[0]?.window.text,"A🌏BCD");
  assert.deepEqual(passages?.[0]?.refs.map(r=>r.locator),locators);
  for(const locator of locators){
    const range=citationRange(locator);
    assert.equal(range.kind,"positioned");
    if(range.kind!=="positioned") continue;
    assert.deepEqual(checkedPosition(record.text,positionToken(range)),{start:1,end:7});
  }
  assert.deepEqual(citationRange("notes about the meeting"),{kind:"descriptive"});
});

test("ambiguous, malformed and unbound historical positions stay blocked", () => {
  const record={...store.evidenceRecords([source])[0]!,text:"xA🌏BCD!"};
  for(const locator of [
    "chars:1-7suffix", "chars:1-7;","chars:1-7; 8-10", "chars:1-7.1", "chars:1-7/8",
    "chars:1-7; chars:2-4", "chars:1-7; locator=chars:0-1", "chars:3-7; comment",
    "original_locator=chars:1-7; from chars:0-4", "original_locator=chars:1-7; from chars:2-3",
    "original_locator=chars:1-7; from chars:2-4x", "original_locator=chars:1-7; from chars:bad",
    "original_locator=chars:1-70; section=test", "original_locator=chars:1-9007199254740995; beyond",
  ])assert.equal(citationWindow(record,{source_id:source,locator}),null,locator);
  for(const token of ["1-7,2-3","1-7,1-8","1-7,0-2","1-7,","-5-4","7-6","3-5","1-3","1-9","1-7unsafe"])
    assert.equal(checkedPosition(record.text,token),null,token);
});

test("a long annotated event can enter segmented review with all its bindings",async()=>{
  const full="A".repeat(45621)+"LATE42";
  const ref=(s:string)=>({source_id:source,locator:"event; original_locator=chars:0-45627; section="+s});
  const refs=["context","second","third"].map(ref);
  const passages=citedPassages([{...store.evidenceRecords([source])[0]!,text:full}],refs);
  assert.deepEqual(passages?.map(p=>[p.window.start,p.window.end,p.window.text.slice(-6),p.refs]),[[0,45627,"LATE42",refs]]);
});
