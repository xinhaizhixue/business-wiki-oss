import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AgentInvocationFailure, type AgentRunner } from "../src/agent.js";
import { AgentInputBudgetExceeded, agentInputPrompt } from "../src/agent-output.js";
import { auditReviewPrompt, type AuditTransport } from "../src/audit-prompt.js";
import { Doctor } from "../src/doctor.js";
import { aliasCompilerPrompt, runWithEvidenceAliases } from "../src/evidence-aliases.js";
import { backlog, deferPage, progressData } from "../src/maintenance-progress.js";
import { Publisher } from "../src/publisher.js";
import { Store } from "../src/store.js";
import { reviewSegments } from "../src/segment-review.js";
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

test("audit observations share only identical fields within each source and retain every citation", async t => {
  const { config } = await fixture(t);
  const evidence = ["first", "second"].map(id => ({
    id, evidence_type: "source", text: "full source",
    observations: Array.from({ length: 6 }, (_, i) => ({
      id: id + i, source_id: id, origin_id: "origin-" + id, observed_at: String(i),
      repository: "repo-" + id, repo_path: "guide/" + id, original_uri: '目录/"' + id,
      git_blob_oid: i ? "a".repeat(40) : null, path_state: i ? "changed" : "added",
      branch: "main", base_commit: String(i), repo_dirty: false, content_hash: id.repeat(12),
    })),
  }));
  const packet = { audit_kind: "semantic", evidence, current_pages: [], extractor_proposal: proposal([]) };
  const inline = aliasCompilerPrompt(render({ ...packet, audit_kind: "baseline" })).prompt;
  const encoded = (text: string) => agentInputPrompt(config, text, "proposal.schema.json");
  const budget = { maxChars: 90000, maxTokens: estimatedTokenCount(encoded(inline)) - 300 };
  const prompt = auditReviewPrompt(config, packet, "adjudicator", budget, render);
  const sent = aliasCompilerPrompt(prompt, { config, budget });
  assert.ok(estimatedTokenCount(encoded(sent.prompt)) <= budget.maxTokens);
  assert.equal(sent.observationCharsSaved, inline.length - sent.prompt.length);
  assert.match(sent.prompt, /Apply observation_common/);
  const received = parse(sent.prompt);
  for (const [index, original] of evidence.entries()) {
    const record = received.evidence[index];
    const { observation_common: common } = record;
    assert.deepEqual(Object.keys(common).sort(), ["content_hash", "origin_id", "original_uri", "repo_path", "repository"]);
    for (const row of record.observations) Object.assign(row, common);
    delete record.observation_common;
    const refs = structuredClone(record.citation_references);
    sent.restore({ sources: refs });
    assert.deepEqual(refs, original.observations.map(row => ({
      source_id: original.id, observation_id: row.id, locator: "chars:0-11",
    })));
  }
  assert.deepEqual(received, { ...parse(inline), audit_kind: "semantic" });
  const mixed = { ...received.evidence[0].citation_references[0], observation_id: "O7" };
  assert.throws(() => sent.restore({ sources: [mixed] }), /does not match/);
  assert.throws(() => auditReviewPrompt(config, packet, "adjudicator", { maxChars: 100 }, render), AgentInputBudgetExceeded);
  const deep = { ...packet, audit_kind: "deep" };
  assert.equal(aliasCompilerPrompt(render(deep)).observationCharsSaved, sent.observationCharsSaved);
  const receipt = workerReceipt({ health: [{ kind: "deep", input_budget: { observation_chars_saved: sent.observationCharsSaved, evidence } }] });
  assert.ok(JSON.stringify(receipt).includes(`"observation_chars_saved":${sent.observationCharsSaved}`));
  assert.doesNotMatch(JSON.stringify(receipt), /repo-first/);
  assert.equal(aliasCompilerPrompt(render({ ...deep, evidence_batch: ["first", "second"] })).observationCharsSaved, 0);
  const small = [{ id: "one", evidence_type: "source", observations: [1, 2].map(i => ({ id: String(i), source_id: "one", repository: "repo" })) }];
  assert.equal(aliasCompilerPrompt(render({ ...deep, evidence: small })).observationCharsSaved, 0);
});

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

test("a bounded ruling retains every protected claim and the independent objection without restarting the audit", async t => {
  const { config, store, page } = await fixture(t);
  config.health = { deep_batch_pages: 2, max_prompt_chars: 50000, max_prompt_tokens: 8500 };
  const originals = ["fern", "sage"].map(slug => {
    const old = page(slug);
    const claim = old.claims[0]!;
    old.claims = Array.from({ length: 5 }, (_, i) => ({
      ...claim, status: "verified", confidence: 0.9,
      text: `${slug} condition ${i}. ` + "The menu needs a matching release target. ".repeat(13).trim(),
    }));
    return old;
  });
  new Publisher(config, store).publish(proposal(originals), "fixture");
  const review = { verdict: "revise", reason: "Narrow the release scope", unsupported_claims: [], conflicts: [],
    required_actions: ["Keep the documented target condition."] };
  const roles: string[] = [];
  const runner = { config, async run(role: string, text: string) {
    roles.push(role);
    const packet = parse(text);
    if (role === "doctor") return proposal(packet.pages.map(({ slug }: { slug: string }) => page(slug)));
    if (role === "skeptic") {
      assert.equal(packet.proposal.pages[0].claims.length, 6);
      return review;
    }
    assert.equal(role, "adjudicator");
    assert.deepEqual(packet.skeptic_or_gate_review, review);
    assert.equal(packet.evidence.length, 1);
    for (const [i, current] of packet.current_pages.entries()) {
      const old = originals.find(item => item.slug === current.slug)!;
      const history = packet.protected_existing_verified_claims[i];
      assert.equal(history.slug, old.slug);
      assert.deepEqual(history.claims.map((c: { text: string }) => c.text), old.claims.map(c => c.text));
      const refs = old.claims.map((_, j) => ({ protected_claim: j + 1 }));
      assert.deepEqual(packet.current_pages[i].claims, refs);
      assert.deepEqual(packet.extractor_proposal.pages[i].claims.slice(1), refs);
      assert.equal(packet.extractor_proposal.pages[i].claims[0].status, "provisional");
    }
    return proposal(packet.current_pages.map(({ slug }: { slug: string }) =>
      ({ ...page(slug), summary: "Only for the documented target." })));
  } } as unknown as AgentRunner;
  const result = await new Doctor(config, store, runner).semantic(true);
  assert.deepEqual(roles, ["doctor", "skeptic", "adjudicator"]);
  const { adjudication } = result.input_budget as { adjudication: AuditTransport };
  assert.ok(adjudication.original_tokens > 8500 && adjudication.estimated_tokens <= 8500);
  const log = JSON.stringify(workerReceipt({ health: [result] }));
  assert.match(log, /"shared_verified_claims":10/);
  assert.doesNotMatch(log, /matching release target|Keep the documented target/);
  assert.equal((result.coverage as { audited_pages: number }).audited_pages, 2);
  for (const old of originals) {
    const stored = store.wikiPage(old.slug)!;
    assert.equal(stored.summary, "Only for the documented target.");
    assert.deepEqual(stored.claims.filter(c => c.status === "verified"), old.claims);
  }
});

test("a ruling that fits shares exact history only when the complete request shrinks", async t => {
  const { config, page } = await fixture(t);
  const current = page("terrace");
  current.claims[0]!.status = "verified";
  const review = { verdict: "revise", required_actions: ["Keep the preview exception."] };
  const packet = { audit_kind: "deep", current_pages: [current], extractor_proposal: proposal([current]),
    skeptic_or_gate_review: review, protected_existing_verified_claims: [{ slug: current.slug, claims: current.claims }] };
  const budget = { maxChars: 120000, maxTokens: 32000 };
  const encode = (text: string) => agentInputPrompt(config, aliasCompilerPrompt(text, { config, budget }).prompt, "proposal.schema.json");
  const counters: AuditTransport[] = [];
  const send = () => auditReviewPrompt(config, packet, "adjudicator", budget, render, info => counters.push(info));
  assert.equal(send(), render(packet));
  assert.equal(counters.length, 0);

  current.claims[0]!.text += " 限定在预览环境。".repeat(90);
  const original = render(packet);
  const sent = send();
  const received = parse(sent);
  assert.equal(counters.length, 1);
  assert.equal(counters[0]!.shared_verified_claims, 1);
  const before = encode(original);
  const after = encode(sent);
  assert.ok(before.length <= budget.maxChars && estimatedTokenCount(before) <= budget.maxTokens);
  assert.ok(after.length < before.length && estimatedTokenCount(after) < estimatedTokenCount(before));
  const prior = received.current_pages[0];
  const draft = received.extractor_proposal.pages[0];
  assert.deepEqual(prior.unchanged_from_proposal, ["sources"]);
  prior.sources = draft.sources;
  delete prior.unchanged_from_proposal;
  for (const view of [prior, draft]) {
    assert.deepEqual(view.claims, [{ protected_claim: 1 }]);
    view.claims = received.protected_existing_verified_claims[0].claims;
  }
  assert.deepEqual(received, packet);
  assert.equal(render(packet), original);
});

test("ruling references preserve claim order and leave every differing binding inline", async t => {
  const { config, page } = await fixture(t);
  const current = page("orchid");
  const prior = { ...current.claims[0]!, status: "verified" as const, text: "Only on the original target. ".repeat(50) };
  current.claims = [{ ...prior, text: "Previous source." }, prior, current.claims[0]!];
  const draft = structuredClone(current);
  draft.claims[0]!.evidence = [{ ...prior.evidence[0]!, locator: "chars:1-59" }];
  draft.claims.push(draft.claims.shift()!);
  const history = [{ slug: current.slug, claims: current.claims.slice(0, 2) }];
  const packet = { audit_kind: "semantic", current_pages: [current], extractor_proposal: proposal([draft]),
    protected_existing_verified_claims: history };
  const original = render(packet);
  const maxChars = agentInputPrompt(config, aliasCompilerPrompt(original).prompt, "proposal.schema.json").length - 700;
  const call = (data: Record<string, unknown>) => auditReviewPrompt(config, data, "adjudicator", { maxChars }, render);
  const view = parse(call(packet));
  assert.deepEqual(view.protected_existing_verified_claims, history);
  assert.deepEqual(view.current_pages[0].claims, [current.claims[0], { protected_claim: 2 }, current.claims[2]]);
  assert.deepEqual(view.extractor_proposal.pages[0].claims, [{ protected_claim: 2 }, draft.claims[1], draft.claims[2]]);
  assert.equal(render(packet), original);
  for (const changed of [
    { protected_existing_verified_claims: [{ ...history[0], slug: "other" }] },
    { protected_existing_verified_claims: [...history, ...history] },
    { current_pages: [{ ...current, body_truncated: true }] },
  ]) assert.throws(() => call({ ...packet, ...changed }), AgentInputBudgetExceeded);
  draft.claims[0]!.confidence = 0.4;
  assert.throws(() => call(packet), AgentInputBudgetExceeded);
});

test("only a complete same-page draft body can be reused in a ruling and only within budget", async t => {
  const { config, page } = await fixture(t);
  const draft = page("alpha");
  draft.body = "Keep the exact preview conditions and [[history]] links.\n".repeat(55);
  const view = { ...draft, body: "Earlier conditions" };
  const other = { ...page("beta"), body: draft.body };
  const packet = { audit_kind: "semantic", current_pages: [view, other], extractor_proposal: proposal([draft, other]),
    evidence: [{ id: draft.sources[0]!.source_id, text: "complete evidence" }], skeptic_or_gate_review: { verdict: "revise" } };
  const input = render(packet);
  const schema = "proposal.schema.json";
  const plain = aliasCompilerPrompt(input).prompt;
  const lengths = (prompt: string) => agentInputPrompt(config, prompt, schema).length;
  let checked = 0;
  const call = (maxChars: number, answer: (text: string) => Record<string, unknown>) => {
    const runner = { config, run: async (_role: string, text: string, _schema: string, opts: { validate: (value: Record<string, unknown>) => void }) => {
      assert.ok(lengths(text) <= maxChars);
      const raw = answer(text);
      opts.validate(raw);
      return raw;
    } } as unknown as AgentRunner;
    return runWithEvidenceAliases(runner, "adjudicator", input, schema, {
      inputBudget: { maxChars }, validate: value => {
        assert.equal((value.pages as typeof packet.current_pages)[0]!.body, draft.body);
        checked++;
      },
    });
  };
  const refs = (text: string) => JSON.parse(text.split("<draft_body_refs>")[1]!.split("</draft_body_refs>")[0]!);
  const result = await call(90000, text => {
    const ids = refs(text);
    assert.notEqual(ids.alpha, ids.beta);
    assert.equal(parse(text).extractor_proposal.pages[0].body, draft.body);
    assert.deepEqual(parse(text).skeptic_or_gate_review, packet.skeptic_or_gate_review);
    return { pages: [{ slug: "alpha", body: ids.alpha }, { slug: "beta", body: "Actual edit" }] };
  });
  assert.deepEqual(result.pages, [{ slug: "alpha", body: draft.body }, { slug: "beta", body: "Actual edit" }]);
  for (const wrong of [(ref: string) => ({ slug: "beta", body: ref }),
      (ref: string) => ({ slug: "alpha", body: ref + " changed" }),
      (ref: string) => ({ slug: "alpha", body: draft.body, summary: ref })]) {
    await assert.rejects(call(90000, text => ({ pages: [wrong(refs(text).alpha)] })), /draft body reference/);
  }
  await call(lengths(plain), text => {
    assert.equal(text, plain);
    return { pages: [draft] };
  });
  const ambiguous = render({ ...packet, extractor_proposal: proposal([draft, { ...draft, body: "Other text" }]) });
  assert.equal(aliasCompilerPrompt(ambiguous, { config, budget: undefined }).prompt, aliasCompilerPrompt(ambiguous).prompt);
  const withLiteral = render({ ...packet, evidence: [{ text: "Literal @draft-body:example in the source." }] });
  assert.equal(aliasCompilerPrompt(withLiteral, { config, budget: undefined }).prompt, aliasCompilerPrompt(withLiteral).prompt);
  assert.equal(checked, 2);
  assert.equal(render(packet), input);
});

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

test("a single-page output failure carries the objection, never the draft, through the delayed audit", async t => {
  const { config, store, page, segmentRunner } = await fixture(t);
  const current = page("alpha");
  new Publisher(config, store).publish(proposal([current]), "fixture");
  const generation = store.getState("current_generation");
  const request = "Verify the preview boundary against the original.";
  const failure = new AgentInvocationFailure("adjudicator", ["output limit exceeded"],
    [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
  const runner = { async run(role: string) {
    if (role === "doctor") return proposal([{ ...current, body: "Unpublished repair" }]);
    if (role === "skeptic") return { verdict: "revise", reason: "Private objection", unsupported_claims: [],
      conflicts: [], required_actions: [request] };
    assert.equal(role, "adjudicator");
    throw failure;
  } } as unknown as AgentRunner;
  await assert.rejects(new Doctor(config, store, runner).semantic(), failure);
  const row = backlog(store, "semantic").get("alpha")!;
  assert.equal(row.reason, "isolated-single-page");
  assert.equal(row.attempts, 1);
  assert.ok(Date.parse(row.retryAt!) > Date.now());
  const saved = progressData(store, "semantic", "alpha") as { reviewNotes: string };
  assert.deepEqual(JSON.parse(saved.reviewNotes).review.required_actions, [request]);
  assert.doesNotMatch(JSON.stringify(saved), /Unpublished repair/);
  assert.doesNotMatch(String(store.latestHealth("semantic")!.report_json), /Private objection|Unpublished repair/);
  const clock = Date.parse(row.retryAt!) + 1;
  t.mock.method(Date, "now", () => clock);
  let final = 0;
  const parts = segmentRunner(packet => {
    if (packet.phase !== "coherence") return;
    final++;
    assert.ok(JSON.stringify(packet.units).includes(request));
    return { verdict: "concern", summary: "Still unconfirmed." };
  });
  for (let i = 0; i < 4 && !final; i++) await new Doctor(config, new Store(config, { readOnly: false }), parts).semantic();
  assert.equal(final, 1);
  assert.equal(backlog(store, "semantic").get("alpha")?.reason, "review-concern");
  assert.equal(store.getState("current_generation"), generation);

  // Even a retained checkpoint cannot attach an objection to changed content or another page.
  const fresh = segmentRunner(packet => {
    assert.ok(!JSON.stringify(packet).includes(request));
    if (packet.phase === "coherence") final++;
  });
  new Publisher(config, store).publish(proposal([{ ...current, body: "New conditions." }, page("beta")]), "fixture");
  for (const next of [store.wikiPage("alpha")!, store.wikiPage("beta")!]) {
    deferPage(store, "semantic", next, "isolated-single-page", saved);
    await reviewSegments(store, fresh, next, "semantic", { maxChars: 27000 }, 2, { finishIfReady: true });
  }
  assert.equal(final, 3);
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
