import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach, afterEach } from "node:test";

import { AgentInvocationFailure, AgentRunner } from "../src/agent.js";
import { AgentBudgetExhausted, reserveAgentCall } from "../src/agent-budget.js";
import { learningFocus } from "../src/learning.js";
import { hasIndexDemand, indexSchedule } from "../src/applicability-schedule.js";
import { agentInputPrompt } from "../src/agent-output.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { canonicalRepositoryId, contextIdentity, evidenceContextSubjects, workspaceSubject, mentionedLiteral, normalizedName } from "../src/context-identity.js";
import { indexApplicability, contextIndexStatus } from "../src/context-index.js";
import type { BusinessWikiConfig, KnowledgeApplicability, WikiPage, WikiProposal } from "../src/contracts.js";
import { applyPackage, buildPackage, readPackage } from "../src/exchange.js";
import { addText } from "../src/ingest.js";
import { backlog, deferPage, progressData, recordDaily, progressSummary } from "../src/maintenance-progress.js";
import { recordInteraction } from "../src/query-usage.js";
import { readerPage } from "../src/corrections.js";
import { proposeCorrection } from "../src/sources.js";
import { importEventSpool } from "../src/spool.js";
import { queryOutput, queryOptions, queryParameters } from "../src/query-contract.js";
import { buildBrief, buildSearchContext, knowledgeValueReport } from "../src/intelligence.js";
import { normalizeProposal } from "../src/normalization.js";
import { Pipeline } from "../src/pipeline.js";
import { Worker } from "../src/worker.js";
import { workerReceipt } from "../src/worker-receipt.js";
import { Publisher } from "../src/publisher.js";
import { formatContext, search } from "../src/retrieval.js";
import { evidenceSnapshot, evidenceStamp } from "../src/segment-review.js";
import { Store } from "../src/store.js";
import { renderTaskContext, taskContext } from "../src/task-context.js";
import { validateProposal } from "../src/validation.js";
import { sha256 } from "../src/util.js";

let root: string;
let repo: string;
let config: BusinessWikiConfig;
let store: Store;
let sourceId: string;
const project = "repo:code.example/team/catalog";
const other = "repo:code.example/other/catalog";
const bff = `${project}#servers/bff`;
const runtimeBundle = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs");

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function repository(path: string, remote: string): void {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-b", "main");
  git(path, "config", "user.name", "Context Fixture");
  git(path, "config", "user.email", "fixture@example.com");
  git(path, "remote", "add", "origin", remote);
}
function applicability(overrides: Partial<KnowledgeApplicability> = {}): KnowledgeApplicability {
  return { version: 1, subjects: [{ id: project, aliases: ["catalog", "目录服务"] }],
    actions: [], excluded_subjects: [], excluded_actions: [], environments: [], conditions: [], required: true,
    requires: [], supersedes: [], conflicts: [], evidence: [{ source_id: sourceId, locator: "fixture:explicit-decision" }], ...overrides };
}
function page(slug: string, overrides: Partial<WikiPage> = {}): WikiPage {
  return { slug, page_type: "reference", title: `Record ${slug}`, aliases: [], summary: "Use the recorded path and its prerequisites.",
    body: "This fixture has explicit source-backed task applicability.", memory_scope: "project", retention: "durable", retention_until: "",
    validity_scope: "The specified task subjects and actions.", status: "verified", confidence: 0.9, tags: [], links: [],
    claims: [{ text: "Use the recorded path and its prerequisites.", status: "verified", confidence: 0.9, evidence: [{ source_id: sourceId, locator: "fixture:explicit-decision" }] }],
    sources: [{ source_id: sourceId, locator: "fixture:explicit-decision" }], applicability: applicability(), ...overrides };
}
function publish(pages: WikiPage[]): string {
  const proposal: WikiProposal = { decision: "publish", risk: "low", reason: "context fixture", pages, issues: [] };
  return String(new Publisher(config, store).publish(proposal, "context fixture").generation_id);
}
function slugs(context: ReturnType<typeof taskContext>): string[] { return context.entries.map(entry => entry.page.slug); }
function updateMetadata(slug: string, change: Partial<KnowledgeApplicability>): void {
  const current = store.wikiPage(slug)!;
  const database = store.connect();
  try { database.prepare("UPDATE pages SET applicability_json=? WHERE slug=?").run(JSON.stringify({ ...current.applicability, ...change }), slug); }
  finally { database.close(); }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bw-context-matrix-"));
  const initialized = initializeWorkspace(root, { name: "Context fixture", rootsMode: "none", agentProvider: "codex" });
  config = loadConfig(String(initialized.brain_home));
  store = new Store(config, { readOnly: false });
  store.initialize();
  const source = await addText(config, store, "Fixture explicit decisions: use the recorded repository, operation path, tests and prerequisites; preserve stated exclusions and successor history.", "Context fixture evidence", "operation-record");
  sourceId = source.source_id;
  store.finishItems("sources", [sourceId]);
  repo = join(root, "checkout");
  repository(repo, "git@code.example:team/catalog.git");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const operations = [
  { id: "change", aliases: ["修改", "修复", "调整", "fix", "change", "implement"], queries: ["修复按钮颜色", "调整入口表现", "fix the button", "implement the requested behavior"] },
  { id: "verify", aliases: ["测试", "验证", "回归", "test", "verify"], queries: ["验证刚才的改动", "跑一下回归", "test the patch"] },
  { id: "deliver", aliases: ["提交", "交付", "合并", "commit", "merge"], queries: ["改完继续交付", "把代码合并", "commit the changes"] },
  { id: "ship", aliases: ["部署", "上线", "发版", "deploy", "ship"], queries: ["把修改部署上去", "现在发版", "ship this version"] },
];

test("all knowledge kinds share action applicability regardless of title and top-12 relevance", () => {
  const required = operations.map((operation, index) => page(`opaque-${index}`, {
    title: `Uninformative note ${index}`, applicability: applicability({ actions: [{ id: operation.id, aliases: operation.aliases }] }),
  }));
  const distractors = Array.from({ length: 20 }, (_, index) => page(`technical-${index}`, {
    title: `修复按钮颜色 fix the button ${index}`, summary: "修复按钮颜色 fix the button 技术历史", applicability: applicability({ required: false }),
  }));
  publish([...required, ...distractors]);
  assert.ok(!search(store, "修复按钮颜色", { limit: 12, record: false }).pages.some(item => item.slug === "opaque-0"));
  for (const [index, operation] of operations.entries()) for (const query of operation.queries) {
    const result = taskContext(store, query, { cwd: repo });
    assert.ok(slugs(result).includes(`opaque-${index}`), query);
    assert.equal(result.complete, true, query);
  }
  for (const operation of operations) {
    const result = taskContext(store, "继续下一步", { cwd: repo, actions: [operation.id] });
    assert.deepEqual(slugs(result), [`opaque-${operations.indexOf(operation)}`]);
  }
  const conservative = taskContext(store, "处理一下这个", { cwd: repo });
  assert.equal(conservative.action_resolution, "conservative");
  assert.equal(conservative.entries.length, 4);
  const unknown = taskContext(store, "处理一下这个", { cwd: repo, actions: ["new-unregistered-operation"] });
  assert.equal(unknown.entries.length, 4);
  assert.ok(unknown.gaps.some(gap => gap.kind === "unknown_action"));
});

test("repository identity survives checkout rename and worktrees; equal basenames do not merge scopes", () => {
  const second = join(root, "other", "catalog");
  repository(second, "https://code.example/other/catalog.git");
  publish([page("a"), page("b", { applicability: applicability({ subjects: [{ id: other, aliases: ["catalog"] }] }) })]);
  const renamed = join(root, "renamed-repository");
  renameSync(repo, renamed);
  assert.equal(contextIdentity(config, renamed)?.id, project);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: renamed })), ["a"]);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: second })), ["b"]);
  git(renamed, "commit", "--allow-empty", "-m", "fixture");
  const worktree = join(root, "isolated-checkout");
  git(renamed, "worktree", "add", "-b", "worktree-fixture", worktree);
  assert.equal(contextIdentity(config, worktree)?.id, project);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: worktree })), ["a"]);
  assert.equal(canonicalRepositoryId("https://user:password@code.example/team/catalog.git?token=private"), project);
  assert.equal(canonicalRepositoryId("/local/path"), null);
});

test("Git identity timeouts retry once, preserve scoped rules and never reuse an earlier request", t => {
  publish([page("required-rule")]);
  const nativeSpawn = childProcess.spawnSync;
  let probes = 0;
  let timeouts = 1;
  const waits: number[] = [];
  const probe = t.mock.method(childProcess, "spawnSync", (...call: Parameters<typeof spawnSync>) => {
    if (call[0] === "git" && call[1]?.includes("remote.origin.url")) {
      probes++;
      waits.push(Number(call[2]?.timeout));
      if (timeouts > 0) {
        timeouts--;
        return { error: Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }), signal: "SIGTERM", status: null, stdout: "", stderr: "" };
      }
    }
    return nativeSpawn(...call);
  });
  syncBuiltinESMExports();
  try {
    const brief = buildBrief(store, "继续", { cwd: repo });
    assert.equal(brief.task_context.cwd_subject, project);
    assert.deepEqual(brief.task_context.entries.map(entry => entry.slug), ["required-rule"]);
    assert.equal(probes, 2, "one timeout and one successful lookup for the whole packet");
    assert.ok(waits[1]! > waits[0]!, "a transiently slow process gets one longer bounded retry");
    timeouts = 3;
    assert.throws(() => buildBrief(store, "继续", { cwd: repo, record: true }), /repository identity.*timed out/i);
    assert.equal(probes, 4, "persistent failure has a bounded retry");
    timeouts = 0;
    git(repo, "remote", "set-url", "origin", "git@code.example:other/catalog.git");
    const next = buildBrief(store, "继续", { cwd: repo });
    assert.equal(next.task_context.cwd_subject, other);
    assert.equal(next.task_context.entry_count, 0);
    assert.equal(probes, 5);
    const record = store.evidenceRecords([sourceId])[0]!;
    const records = Array.from({ length: 6 }, () => ({ ...record, metadata: { cwd: repo } }));
    const subjects = evidenceContextSubjects(config, records, repo);
    assert.ok(subjects.some(item => item.id === other));
    assert.equal(probes, 6, "one evidence packet shares a probe for repeated repository paths");
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Git identity failures cannot produce a local subject, a successful receipt or compiler hints", () => {
  publish([page("required-rule")]);
  const path = join(repo, ".git", "config");
  const saved = readFileSync(path);
  const database = store.connect();
  try {
    const receipts = () => database.prepare("SELECT count(*) AS n FROM query_log").get()?.n;
    const before = receipts();
    writeFileSync(path, "[invalid section\n");
    assert.throws(() => buildBrief(store, "继续", { cwd: repo, record: true }), /repository identity/i);
    assert.equal(receipts(), before);
    assert.throws(() => evidenceContextSubjects(config, [], repo), /repository identity/i);
    assert.throws(() => store.projectFilter("catalog", repo), /repository identity/i);
    assert.equal(contextIdentity(config, root)?.id, workspaceSubject(config).id);
  } finally {
    writeFileSync(path, saved);
    database.close();
  }
  assert.equal(contextIdentity(config, repo)?.id, project);
  git(repo, "remote", "remove", "origin");
  assert.equal(contextIdentity(config, repo)?.id, `${workspaceSubject(config).id}#checkout`);
});

test("Git identity requires a successful local lookup even when a command fails silently", () => {
  const nested = join(repo, "nested");
  mkdirSync(join(nested, ".git"), { recursive: true });
  assert.throws(() => contextIdentity(config, nested), /repository identity/i);
  const bin = join(root, "commands");
  mkdirSync(bin);
  const previous = process.env.PATH;
  process.env.PATH = bin;
  try {
    assert.equal(contextIdentity(config, root)?.id, workspaceSubject(config).id);
    assert.throws(() => contextIdentity(config, repo), /repository identity/i);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    assert.throws(() => contextIdentity(config, repo), /repository identity/i);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
  assert.equal(contextIdentity(config, repo)?.id, project);
});

test("non-Git and short Unicode workspace names use persistent instance identity", () => {
  const workspaceId = workspaceSubject(config).id;
  publish([page("workspace-context", { applicability: applicability({ subjects: [{ id: workspaceId, aliases: ["知识"] }] }) })]);
  const moved = join(dirname(root), `${root.split("/").at(-1)}-知识`);
  renameSync(root, moved);
  root = moved;
  config = loadConfig(join(root, ".business-wiki-oss"));
  store = new Store(config, { readOnly: false });
  assert.equal(workspaceSubject(config).id, workspaceId);
  const result = taskContext(store, "继续整理", { cwd: root });
  assert.deepEqual(slugs(result), ["workspace-context"]);
  assert.equal(result.complete, true);
});

test("explicit targets override cwd; ambiguous aliases and foreign query subjects report gaps", () => {
  publish([page("a"), page("b", { applicability: applicability({ subjects: [{ id: other, aliases: ["catalog", "other-service"] }] }) })]);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: repo, subjects: [other] })), ["b"]);
  const ambiguous = taskContext(store, "继续", { cwd: root, subjects: ["catalog"] });
  assert.ok(ambiguous.gaps.some(gap => gap.kind === "ambiguous_subject"));
  const foreign = taskContext(store, "修改 other-service", { cwd: repo });
  assert.ok(foreign.gaps.some(gap => gap.kind === "subject_differs_from_cwd"));
  assert.ok(!slugs(foreign).includes("b"));
});

test("component aliases and paths include ancestor context without unrelated components", () => {
  const nested = join(repo, "servers", "bff", "src");
  mkdirSync(nested, { recursive: true });
  publish([page("root"), page("bff", { applicability: applicability({ subjects: [{ id: bff, aliases: ["BFF", "聚合接口"] }] }) }),
    page("ui", { applicability: applicability({ subjects: [{ id: `${project}#ui`, aliases: ["网页"] }] }) })]);
  assert.deepEqual(new Set(slugs(taskContext(store, "继续", { cwd: nested }))), new Set(["root", "bff"]));
  assert.deepEqual(new Set(slugs(taskContext(store, "修复聚合接口", { cwd: repo }))), new Set(["root", "bff"]));
});

test("required roots retain optional aliases, successors, transitive dependencies, conflicts and legacy pages", () => {
  const optional = (slug: string, flags: Partial<KnowledgeApplicability> = {}) =>
    page(slug, { applicability: applicability({ required: false, ...flags }) });
  const legacy = page("historical", { title: "目录服务遗留约定" });
  delete legacy.applicability;
  publish([
    page("entry", { applicability: applicability({ requires: ["old-step"], conflicts: ["warning"] }) }),
    optional("old-step"), optional("new-step", { supersedes: ["old-step"], requires: ["outside"] }),
    optional("outside", { subjects: [{ id: other, aliases: [] }] }),
    optional("warning"), legacy,
    optional("spelling", { actions: [{ id: "check", aliases: ["检查流程", "verify action"] }] }),
    optional("also-spelling", { actions: [{ id: "confirm", aliases: ["检查流程"] }], excluded_actions: ["retain"] }),
  ]);
  store.readSnapshot(view => {
    let loaded: string[] = [];
    const load = view.contextSnapshot.bind(view);
    view.contextSnapshot = set => {
      const result = load(set);
      loaded = result.pages.map(p => p.slug);
      return result;
    };
    const direct = taskContext(view, "检查流程", { cwd: repo });
    assert.deepEqual(loaded, ["entry", "historical", "new-step", "old-step", "outside", "warning"]);
    assert.deepEqual(slugs(direct).sort(), ["entry", "historical", "new-step", "outside", "warning"]);
    assert.deepEqual(direct.actions, ["check", "confirm"]);
    assert.ok(direct.gaps.some(g => g.kind === "ambiguous_action"));
    assert.ok(direct.gaps.some(g => g.kind === "known_conflict"));
    const explicit = taskContext(view, "继续", { cwd: repo, actions: ["Ｖｅｒｉｆｙ   Action", "retain"] });
    assert.deepEqual(explicit.actions, ["check", "retain"]);
    assert.equal(explicit.action_resolution, "explicit");
    view.contextDirectory = () => null;
    assert.deepEqual(taskContext(view, "检查流程", { cwd: repo }), direct);
    assert.deepEqual(taskContext(view, "继续", { cwd: repo, actions: ["Ｖｅｒｉｆｙ   Action", "retain"] }), explicit);
    assert.equal(loaded.length, 8);
  });
});

test("old and incomplete routing hints fall back without writes and upgrade on initialization", () => {
  const current = publish([
    page("always"),
    page("optional", { applicability: applicability({ required: false }) }),
  ]);
  const original = taskContext(store, "继续", { cwd: repo });
  const directory = store.contextDirectory()!;
  assert.deepEqual(directory.roots, { required: ["always"], optionalCount: 1 });
  const db = store.connect();
  try {
    db.exec("DELETE FROM state WHERE key='context_directory.roots'");
    for (const roots of [{ required: [], optionalCount: 1 }, { required: ["bad", "bad"], optionalCount: 0 }, undefined]) {
      const payload = JSON.stringify({ ...directory, roots });
      db.prepare("UPDATE context_directory SET payload=?, digest=?").run(payload, sha256(payload));
      const ro = new Store(config);
      const receipt = taskContext(ro, "继续", { cwd: repo });
      assert.deepEqual(receipt, original);
      assert.equal(ro.getState("context_directory.roots"), null);
      assert.equal(db.prepare("SELECT payload FROM context_directory").get()?.payload, payload);
    }
  } finally { db.close(); }
  store.initialize();
  assert.equal(store.getState("context_directory.roots"), current);
  assert.deepEqual(store.contextDirectory(), directory);
  assert.deepEqual(taskContext(store, "继续", { cwd: repo }), original);
  const next = publish([page("newly-required")]);
  assert.notEqual(next, current);
  assert.equal(store.getState("context_directory.roots"), next);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: repo })).sort(), ["always", "newly-required"]);
});

test("dependencies are transitive and bypass topical ranking; related links alone are not prerequisites", () => {
  publish([page("root", { links: ["related"], applicability: applicability({ requires: ["tool"] }) }),
    page("tool", { applicability: applicability({ required: false, requires: ["prerequisite"] }) }),
    page("prerequisite", { applicability: applicability({ required: false }) }),
    page("related", { applicability: applicability({ required: false }) })]);
  const result = taskContext(store, "修复颜色", { cwd: repo });
  assert.deepEqual(new Set(slugs(result)), new Set(["root", "tool", "prerequisite"]));
  assert.deepEqual(result.entries.find(entry => entry.page.slug === "tool")?.required_by, ["root"]);
  assert.equal(result.complete, true);
  assert.throws(() => validateProposal(config, store, { decision: "publish", risk: "low", reason: "missing", issues: [], pages: [page("bad", { applicability: applicability({ requires: ["not-present"] }) })] }), /missing related page/);
  updateMetadata("tool", { requires: ["not-present"] });
  assert.ok(taskContext(store, "继续", { cwd: repo }).gaps.some(gap => gap.kind === "missing_dependency"));
  updateMetadata("tool", { requires: ["root"] });
  assert.ok(taskContext(store, "继续", { cwd: repo }).gaps.some(gap => gap.kind === "dependency_cycle"));
  updateMetadata("tool", { requires: ["prerequisite"] });
  assert.ok(taskContext(store, "继续", { cwd: repo, maxDependencyPages: 1 }).gaps.some(gap => gap.kind === "dependency_limit"));
});

test("successor replacement preserves history and surfaces conflicting or unverified successors", () => {
  publish([page("old"), page("new", { applicability: applicability({ supersedes: ["old"] }) })]);
  assert.deepEqual(slugs(taskContext(store, "继续", { cwd: repo })), ["new"]);
  assert.ok(store.wikiPage("old"));
  publish([page("alternative", { applicability: applicability({ supersedes: ["old"] }) })]);
  const result = taskContext(store, "继续", { cwd: repo });
  assert.ok(result.gaps.some(gap => gap.kind === "conflicting_successors"));
  assert.ok(slugs(result).includes("new") && slugs(result).includes("alternative"));
});

test("exclusions, environment uncertainty, stale state and explicit filters never become silent permission", () => {
  publish([page("excluded", { applicability: applicability({ excluded_subjects: [bff] }) }),
    page("env", { applicability: applicability({ environments: ["prod"] }) }),
    page("pending", { status: "provisional" }),
    page("expired", { retention: "ephemeral", retention_until: "2000-01-01T00:00:00Z" })]);
  const result = taskContext(store, "继续", { cwd: repo, subjects: [bff] });
  assert.ok(!slugs(result).includes("excluded") && !slugs(result).includes("expired"));
  assert.ok(result.gaps.some(gap => gap.kind === "unspecified_environment"));
  assert.ok(result.gaps.some(gap => gap.kind === "unverified_required_context"));
  assert.ok(taskContext(store, "继续", { cwd: repo, filters: { status: "verified" } }).gaps.some(gap => gap.kind === "filtered_required_context"));
  assert.ok(!slugs(taskContext(store, "继续", { cwd: repo, filters: { environment: "test" } })).includes("env"));
  const database = store.connect();
  try { database.prepare("INSERT INTO claim_freshness(claim_id,status,reason,repository,repo_path,observed_commit,current_commit,checked_at) SELECT id,'stale','','','','','',? FROM claims WHERE page_slug='env'").run(new Date().toISOString()); }
  finally { database.close(); }
  assert.ok(taskContext(store, "继续", { cwd: repo, filters: { environment: "prod" } }).gaps.some(gap => gap.kind === "unverified_required_context"));
});

test("context pagination keeps whole conditions and reports omitted coverage across more than eight entries", () => {
  publish(Array.from({ length: 20 }, (_, index) => page(`required-${String(index).padStart(2, "0")}`, { summary: `Required operational condition ${index}.` })));
  const all = new Set<string>();
  let offset = 0;
  let contextId: string | undefined;
  for (let step = 0; step < 25; step += 1) {
    const brief = buildBrief(store, "继续", { cwd: repo, maxChars: 2500, contextOffset: offset, ...(contextId ? { contextId } : {}) });
    assert.ok(brief.markdown.length <= 2500);
    assert.equal(brief.task_context.complete, false);
    contextId = brief.task_context.id;
    for (const entry of brief.task_context.entries) { all.add(String(entry.slug)); assert.match(brief.markdown, /fixture:explicit-decision/); }
    for (const slug of brief.task_context.pending) {
      assert.ok(brief.markdown.includes(slug), "every pending page has an exact visible reference");
      assert.ok(store.wikiPage(slug), "pending details remain directly readable");
      all.add(slug);
    }
    if (brief.task_context.next_offset === null) break;
    assert.ok(brief.task_context.next_offset > offset);
    offset = brief.task_context.next_offset;
  }
  assert.equal(all.size, 20);
  const tiny = buildBrief(store, "继续", { cwd: repo, maxChars: 1000 });
  assert.ok(tiny.task_context.omitted.length > 0);
  publish([page("later")]);
  assert.throws(() => buildBrief(store, "继续", { cwd: repo, contextOffset: 1, contextId: contextId! }), /context changed/);
});

class IndexRunner extends AgentRunner {
  rejectReview = false;
  fabricate = false;
  calls: string[] = [];
  override async run(...args: Parameters<AgentRunner["run"]>): Promise<Record<string, unknown>> {
    const [role, prompt, , options] = args;
    this.calls.push(role);
    let result: Record<string, unknown>;
    if (role === "skeptic") {
      const review = { verdict: this.rejectReview ? "revise" : "accept", reason: "fixture review", unsupported_claims: [], conflicts: [], required_actions: [] };
      if (args[2] === "scope-review.schema.json" && !this.rejectReview) {
        const packet = JSON.parse(prompt.trim().split("\n").at(-1)!);
        result = { reviews: packet.proposal.pages.map(({ slug }: WikiPage) => ({ slug, ...review })) };
      } else result = review;
    }
    else {
      const packet = JSON.parse(prompt.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
      result = { pages: (packet.pages_to_index as WikiPage[]).map(item => ({ slug: item.slug, content_hash: item.content_hash, applicability: applicability({ evidence: this.fabricate ? [{ source_id: "src-invented", locator: "fabricated" }] : item.sources }) })), unresolved: [] };
    }
    options?.validate?.(result);
    return result;
  }
}

test("legacy pages are coverage gaps until evidence-reviewed indexing; existing text and claims survive", async () => {
  const legacy = page("legacy-path", { title: "A note without convention keywords", validity_scope: "catalog project" });
  delete legacy.applicability;
  publish([legacy]);
  const before = store.wikiPage(legacy.slug)!;
  assert.ok(taskContext(store, "fix the UI", { cwd: repo }).gaps.some(gap => gap.kind === "unindexed_candidates"));
  const rejected = new IndexRunner(config); rejected.rejectReview = true;
  assert.equal((await indexApplicability(store, { pages: [legacy.slug], cwd: repo, runner: rejected })).indexed, 0);
  assert.equal(store.wikiPage(legacy.slug)?.applicability, undefined);
  const invalid = new IndexRunner(config); invalid.fabricate = true;
  await assert.rejects(indexApplicability(store, { pages: [legacy.slug], cwd: repo, runner: invalid }), /unknown or ambiguous/);
  const runner = new IndexRunner(config);
  const result = await indexApplicability(store, { pages: [legacy.slug], cwd: repo, runner });
  assert.equal(result.indexed, 1);
  assert.deepEqual(runner.calls, ["extractor", "skeptic"]);
  const after = store.wikiPage(legacy.slug)!;
  for (const key of ["body", "summary", "claims", "sources"] as const) assert.deepEqual(after[key], before[key]);
  const indexed = taskContext(store, "fix the UI", { cwd: repo });
  assert.ok(slugs(indexed).includes(legacy.slug));
  assert.equal(indexed.complete, true);
  assert.equal(contextIndexStatus(store).unindexed, 0);
});

test("applicability survives normalization, publication, historical generations and portable snapshots", async () => {
  const first = page("portable");
  const proposal = normalizeProposal({ decision: "publish", risk: "low", reason: "fixture", pages: [first], issues: [] });
  assert.deepEqual(proposal.pages[0]?.applicability, first.applicability);
  const generation = publish(proposal.pages);
  assert.deepEqual(store.wikiPage("portable")?.applicability, first.applicability);
  publish([page("portable", { claims: store.wikiPage("portable")!.claims, sources: store.wikiPage("portable")!.sources, applicability: applicability({ actions: [{ id: operations[0]!.id, aliases: operations[0]!.aliases }] }) })]);
  assert.deepEqual(store.pagesForGeneration(generation).get("portable")?.applicability, first.applicability);
  const archive = await readPackage(await buildPackage(config, store, { includeEvents: false }));
  assert.deepEqual(archive.pages.find(item => item.slug === "portable")?.applicability, store.wikiPage("portable")?.applicability);
  const currentApplicability = store.wikiPage("portable")!.applicability;
  const imported = await applyPackage(config, store, archive, archive.sha256);
  assert.equal(imported.compiled_pages_overwritten, 0);
  assert.deepEqual(store.wikiPage("portable")?.applicability, currentApplicability);
  const rollback = new Publisher(config, store).rollbackLastKnownGood("context fixture rollback");
  assert.equal(rollback.published, true);
  assert.deepEqual(store.wikiPage("portable")?.applicability, first.applicability);

});

test("fresh CLI and MCP use explicit task targets/actions; no-record brief has no storage writes", () => {
  publish([page("a", { applicability: applicability({ actions: [{ id: operations[0]!.id, aliases: operations[0]!.aliases }] }) }), page("b", { applicability: applicability({ actions: [{ id: operations[3]!.id, aliases: operations[3]!.aliases }] }) })]);
  const database = store.connect(); database.exec("PRAGMA wal_checkpoint(TRUNCATE)"); database.close();
  const before = readFileSync(store.path);
  const cli = spawnSync(process.execPath, [runtimeBundle, "--brain-home", config._brain_home, "brief", "下一步", "--subject", project, "--action", "ship", "--no-record", "--json"], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" } });
  assert.equal(cli.status, 0, cli.stderr);
  const packet = JSON.parse(cli.stdout);
  assert.deepEqual(packet.task_context.entries.map((entry: { slug: string }) => entry.slug), ["b"]);
  assert.deepEqual(readFileSync(store.path), before);
  const mcp = spawnSync(process.execPath, [runtimeBundle, "--brain-home", config._brain_home, "mcp"], { cwd: repo, encoding: "utf8", input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "business_wiki_brief", arguments: { query: "下一步", subjects: [project], actions: ["change"], cwd: repo } } }) + "\n" });
  assert.equal(mcp.status, 0, mcp.stderr);
  const response = JSON.parse(mcp.stdout);
  assert.deepEqual(response.result.structuredContent.task_context.entries.map((entry: { slug: string }) => entry.slug), ["a"]);
  assert.match(response.result.content[0].text, /Task applicability/);
});

test("catalog selection has no old 128-candidate cutoff and is independent of page type", () => {
  for (let start = 0; start < 144; start += 24) publish(Array.from({ length: 24 }, (_, offset) => page(`noise-${String(start + offset).padStart(3, "0")}`, {
    applicability: applicability({ required: false }),
  })));
  publish([page("zz-routing", { page_type: "flow", title: "Some old note", summary: "For interface changes, use servers/bff and its prerequisite checklist.", applicability: applicability({ requires: ["zz-check"] }) }),
    page("zz-check", { page_type: "checklist", title: "Checklist", applicability: applicability({ required: false }) })]);
  const context = taskContext(store, "修复接口", { cwd: repo });
  assert.deepEqual(new Set(slugs(context)), new Set(["zz-routing", "zz-check"]));
  assert.equal(context.complete, true);
  assert.equal(context.indexed_pages, 146);
});

test("schema migration preserves legacy pages and corrupt metadata remains a visible coverage gap", () => {
  const legacy = page("legacy", { validity_scope: "catalog project" }); delete legacy.applicability;
  publish([legacy]);
  const before = store.wikiPage("legacy")!;
  const database = store.connect(); database.exec("ALTER TABLE pages DROP COLUMN applicability_json"); database.close();
  const readOnly = new Store(config, { readOnly: true });
  assert.ok(taskContext(readOnly, "continue", { cwd: repo }).gaps.some(gap => gap.kind === "unindexed_candidates"));
  store.initialize();
  assert.deepEqual(store.wikiPage("legacy")?.claims, before.claims);
  const writer = store.connect(); writer.prepare("UPDATE pages SET applicability_json=? WHERE slug='legacy'").run('{"version":1,"required":true}'); writer.close();
  const context = taskContext(readOnly, "continue", { cwd: repo });
  assert.equal(context.complete, false);
  assert.ok(context.entries.every(entry => entry.reason === "legacy"));
  assert.equal(contextIndexStatus(readOnly).unindexed, 1);
});

test("exclusion-only actions and ambiguous operation aliases are handled through data", () => {
  publish([page("all-but-read", { applicability: applicability({ excluded_actions: ["inspect"] }) }),
    page("first-operation", { applicability: applicability({ actions: [{ id: "prepare", aliases: ["execute"] }] }) }),
    page("second-operation", { applicability: applicability({ actions: [{ id: "ship", aliases: ["execute"] }] }) })]);
  assert.ok(!slugs(taskContext(store, "继续", { cwd: repo, actions: ["inspect"] })).includes("all-but-read"));
  const ambiguous = taskContext(store, "execute this", { cwd: repo });
  assert.ok(ambiguous.gaps.some(gap => gap.kind === "ambiguous_action"));
  assert.ok(slugs(ambiguous).includes("first-operation") && slugs(ambiguous).includes("second-operation"));
});

test("publication retry recomputes scope and ambiguity for a previously matched spelling", () => {
  const actionPage = (slug: string, id: string) => page(slug, {
    applicability: applicability({ actions: [{ id, aliases: ["execute"] }] }),
  });
  const first = publish([actionPage("first-command", "prepare")]);
  const prior = taskContext(store, "execute", { cwd: repo });
  assert.deepEqual(prior.actions, ["prepare"]);
  let second = "";
  const observed: Array<string | null> = [];
  const result = buildSearchContext(store, "execute", {
    cwd: repo, record: true,
    onRead(view, search) {
      observed.push(search.current_generation);
      if (!second) second = publish([actionPage("second-command", "ship")]);
      assert.equal(view.getState("current_generation"), search.current_generation);
    },
  });
  assert.deepEqual(observed, [first, second]);
  assert.equal(result.timings_ms.retries, 1);
  assert.equal(result.current_generation, second);
  const fresh = buildSearchContext(store, "execute", { cwd: repo, record: false });
  assert.deepEqual(result.task_context, fresh.task_context);
  assert.deepEqual(result.task_context.actions, ["prepare", "ship"]);
  assert.match(JSON.stringify(result.task_context.gaps), /ambiguous_action/);
  const db = store.connect();
  try { assert.equal(db.prepare("SELECT count(*) n FROM query_log").get()?.n, 1); }
  finally { db.close(); }
});

test("preview and rejected indexing never publish; incomplete model output fails closed", async () => {
  const legacy = page("preview", { validity_scope: "catalog" }); delete legacy.applicability;
  publish([legacy]);
  const before = store.getState("current_generation");
  const runner = new IndexRunner(config);
  const preview = await indexApplicability(new Store(config, { readOnly: true }), { preview: true, pages: [legacy.slug], runner, cwd: repo });
  assert.equal(preview.would_index, 1);
  assert.equal(preview.indexed, 0);
  assert.equal(store.getState("current_generation"), before);
  assert.equal(store.wikiPage(legacy.slug)?.applicability, undefined);
  class IncompleteRunner extends IndexRunner {
    override async run(..._args: Parameters<AgentRunner["run"]>): Promise<Record<string, unknown>> { return { pages: [], unresolved: [] }; }
  }
  await assert.rejects(indexApplicability(store, { pages: [legacy.slug], runner: new IncompleteRunner(config) }), /silently omitted/);
  assert.equal(store.getState("current_generation"), before);
});

test("a recurring contradictory scope result retains the objections after failed repair and waits for new evidence", async () => {
  const item = page("blocked-scope");
  delete item.applicability;
  publish([item]);
  const saved = store.wikiPage(item.slug)!;
  const draft = { slug: saved.slug, content_hash: saved.content_hash, applicability: applicability({ evidence: saved.sources }) };
  const runner = new IndexRunner(config);
  const reasons = ["No end date", "Two incompatible limits", "Approval covers one operation only"];
  let stamp = "different";
  runner.run = async (role, _prompt, _schema, options) => {
    assert.equal(role, "extractor");
    const pages = [{ ...draft, content_hash: stamp }];
    const unresolved = reasons.map(reason => ({ slug: saved.slug, reason }));
    assert.throws(() => options!.validate!({ pages, unresolved }), /unresolved|snapshot/);
    return { pages, unresolved: [{ slug: saved.slug, reason: "Missing dates. ".repeat(60) }] };
  };
  const run = () => indexApplicability(store, { runner, pages: [item.slug], reportFailure: true });
  deferPage(store, "applicability", saved, "validation-rejected", {}, 0, true);
  assert.equal((await run()).reason, "validation-rejected", "a stale draft cannot park a page");
  stamp = saved.content_hash!;
  const result = await run();
  assert.equal(result.indexed, 0);
  assert.equal(result.deferred[0]?.reason, "needs-evidence");
  assert.ok(result.error);
  const receipt = progressData(store, "applicability", saved.slug) as { finding: string; candidate?: unknown };
  for (const reason of [...reasons, "Missing dates. ".repeat(59)]) assert.ok(receipt.finding.includes(reason));
  assert.equal(receipt.candidate, undefined);
  assert.equal(backlog(store, "applicability").get(saved.slug)?.waitingForEvidence, true);
  assert.deepEqual(store.wikiPage(item.slug), saved);
  assert.equal((await indexApplicability(store, { runner })).attempted, 0);
});

test("a scope repair must retain every unresolved page even after the initial reason violated the schema", async () => {
  const rows = ["pending", "supported"].map(slug => page(slug));
  for (const item of rows) delete item.applicability;
  publish(rows);
  const runner = new IndexRunner(config);
  const run = runner.run.bind(runner);
  let request = "";
  runner.run = async (...args) => {
    if (args[0] !== "extractor") return run(...args);
    request = args[1];
    const validate = args[3]!.validate!;
    const pages = rows.map(({ slug }) => {
      const saved = store.wikiPage(slug)!;
      return { slug, content_hash: saved.content_hash, applicability: applicability({ evidence: saved.sources }) };
    });
    const unresolved = [{ slug: "pending", reason: "One date lacks a source." }];
    assert.throws(() => validate({ pages, unresolved: [{ slug: "pending", reason: "x".repeat(501) }, ...unresolved] }), /500/);
    assert.throws(() => validate({ pages, unresolved: [] }), /unresolved/);
    assert.throws(() => validate({ pages, unresolved }), /unresolved/);
    const repaired = { pages: pages.slice(1), unresolved };
    assert.throws(() => validate({ ...repaired, unresolved: [...unresolved, ...unresolved] }), /duplicated/);
    assert.throws(() => validate({ ...repaired, unresolved: [{ slug: "pending", reason: "  " }] }), /reason/);
    validate(repaired);
    return repaired;
  };
  const result = await indexApplicability(store, { runner, limit: 2 });
  assert.match(request.split("</workspace_packet>").at(-1)!, /2 .*exactly once.*unresolved/);
  assert.equal(result.indexed, 1);
  assert.deepEqual(runner.calls, ["skeptic"]);
  assert.equal(store.wikiPage("pending")!.applicability, undefined);
  assert.match(JSON.stringify(progressData(store, "applicability", "pending")), /One date lacks a source/);
  assert.deepEqual(store.wikiPage("supported")!.applicability, applicability());
});

test("arbitrary new operations and non-repository topics use the same data contract", () => {
  publish([page("experiment", { page_type: "learning-note", memory_scope: "learning", applicability: applicability({
    subjects: [{ id: "topic:experiment-zeta", aliases: ["实验Zeta"] }],
    actions: [{ id: "reproduce-zeta", aliases: ["复现", "repeat the experiment"] }],
    conditions: ["Only after the sample calibration is complete."],
  }) }), page("unrelated-project", { applicability: applicability() })]);
  const result = taskContext(store, "复现实验Zeta", { cwd: root });
  assert.ok(slugs(result).includes("experiment"));
  assert.ok(!slugs(result).includes("unrelated-project"));
  assert.equal(result.complete, true);
  const brief = buildBrief(store, "复现实验Zeta", { cwd: root });
  assert.match(brief.markdown, /Only after the sample calibration is complete/);
});

test("task action changes invalidate continuation receipts and explicit multi-target tasks include both scopes", () => {
  publish([page("modify", { applicability: applicability({ actions: [{ id: "modify", aliases: ["修改"] }] }) }),
    page("publish", { applicability: applicability({ actions: [{ id: "publish", aliases: ["发布"] }] }) }),
    page("other", { applicability: applicability({ subjects: [{ id: other, aliases: ["other"] }] }) })]);
  const change = buildBrief(store, "下一步", { cwd: repo, subjects: [project], actions: ["modify"] });
  assert.throws(() => buildBrief(store, "下一步", { cwd: repo, subjects: [project], actions: ["publish"], contextId: change.task_context.id }), /context changed/);
  const both = taskContext(store, "处理两个项目", { cwd: repo, subjects: [project, other] });
  assert.deepEqual(new Set(slugs(both)), new Set(["modify", "publish", "other"]));
});

test("candidate schemas give constants explicit types for strict provider compatibility", async () => {
  const { codexStrictResponseSchema } = await import("../src/agent.js");
  for (const name of ["proposal.schema.json", "applicability.schema.json"]) {
    const schema = codexStrictResponseSchema(JSON.parse(readFileSync(join(config._brain_home, "schema", name), "utf8")));
    const walk = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(walk); return; }
      const record = value as Record<string, unknown>;
      if ("const" in record) assert.ok(record.type, `${name}: const needs a type`);
      if (record.type === "array") assert.equal(record.uniqueItems, undefined, `${name}: provider copy must omit uniqueItems`);
      Object.values(record).forEach(walk);
    };
    walk(schema);
    const canonical = JSON.parse(readFileSync(join(config._brain_home, "schema", name), "utf8"));
    assert.equal(canonical.properties.pages.items.properties.applicability.properties.requires.uniqueItems, true);
  }
});

test("ordinary evidence compilation publishes applicability through the existing independent review pipeline", async () => {
  const { Pipeline } = await import("../src/pipeline.js");
  config.roots = [{ id: "catalog", path: "checkout", kind: "git", watch: true }];
  const source = await addText(config, store, "For catalog changes, use the recorded task path after validation.", "Route source", "operation-record");
  const references = [{ source_id: source.source_id, locator: "source:route" }];
  const compiled = page("compiled-path", {
    sources: references, claims: [{ text: "Use the recorded path after validation.", status: "verified", confidence: 0.9, evidence: references }],
    applicability: applicability({ evidence: references, conditions: ["After validation."] }),
  });
  class CompilationRunner extends AgentRunner {
    roles: string[] = [];
    override async run(...args: Parameters<AgentRunner["run"]>): Promise<Record<string, unknown>> {
      const [role, prompt, , options] = args;
      this.roles.push(role);
      let value: Record<string, unknown>;
      if (role === "investigator") value = { summary: "route", risk: "low", durable_items: [{ kind: "procedure", title: "route", finding: "recorded path", evidence: references }], existing_pages_to_update: [], contradictions: [], ignored_material: [] };
      else if (role === "extractor") { assert.match(prompt, /repo:code.example\/team\/catalog/); value = { decision: "publish", risk: "low", reason: "source-backed path", pages: [compiled], issues: [] }; }
      else value = { verdict: "accept", reason: "source checked", unsupported_claims: [], conflicts: [], required_actions: [] };
      options?.validate?.(value);
      return value;
    }
  }
  const runner = new CompilationRunner(config);
  const pipeline = new Pipeline(config, store, runner);
  const records = store.claimSources(1);
  const result = await pipeline.processItems("sources", records);
  assert.equal(result.published, true);
  assert.deepEqual(runner.roles, ["investigator", "extractor", "skeptic"]);
  assert.ok(taskContext(store, "调整按钮", { cwd: repo }).entries.some(entry => entry.page.slug === "compiled-path"));
});

test("a change workflow brings later-stage authorization and the current prerequisite revision", () => {
  const change = { id: "change", aliases: ["修复", "fix"] };
  const merge = { id: "merge", aliases: ["合并", "merge"] };
  publish([page("workflow", { applicability: applicability({ actions: [change], requires: ["merge-permission", "old-test-path"], conditions: ["For requested code changes: verify, commit and merge before rollout."] }) }),
    page("merge-permission", { applicability: applicability({ required: false, actions: [merge] }) }),
    page("old-test-path", { applicability: applicability({ required: false, actions: [{ id: "test", aliases: ["测试"] }] }) }),
    page("current-test-path", { summary: "Use the current test entry point.", applicability: applicability({ required: false, actions: [{ id: "test", aliases: ["测试"] }], supersedes: ["old-test-path"] }) })]);
  const context = taskContext(store, "修复按钮", { cwd: repo });
  assert.deepEqual(new Set(slugs(context)), new Set(["workflow", "merge-permission", "current-test-path"]));
  assert.equal(context.complete, true);
});

test("known contradictions are surfaced symmetrically without choosing a winner or inventing a prerequisite cycle", () => {
  publish([page("position-a", { applicability: applicability({ conflicts: ["position-b"] }) }),
    page("position-b", { applicability: applicability({ required: false, conflicts: ["position-a"] }) })]);
  const result = taskContext(store, "处理任务", { cwd: repo });
  assert.deepEqual(new Set(slugs(result)), new Set(["position-a", "position-b"]));
  assert.ok(result.gaps.some(gap => gap.kind === "known_conflict"));
  assert.ok(!result.gaps.some(gap => gap.kind === "dependency_cycle"));
  assert.equal(result.complete, false);
});

test("applicability citations bind to unique immutable source identities and reject ambiguous observations", async () => {
  const { bindApplicabilityEvidence } = await import("../src/normalization.js");
  const canonical = { source_id: sourceId, observation_id: "obs-one", locator: "canonical source locator" };
  assert.deepEqual(bindApplicabilityEvidence([canonical], applicability({ evidence: [{ source_id: sourceId, locator: "a paraphrased locator" }] })).evidence, [canonical]);
  assert.throws(() => bindApplicabilityEvidence([canonical, { ...canonical, observation_id: "obs-two" }], applicability()), /unknown or ambiguous/);
  assert.throws(() => bindApplicabilityEvidence([canonical], applicability({ evidence: [{ source_id: sourceId, observation_id: "obs-invented", locator: "wrong" }] })), /unknown or ambiguous/);
});

test("multi-component and multi-action tasks keep requirements for the non-excluded targets", () => {
  const ui = `${project}#ui`;
  publish([page("bff-only", { applicability: applicability({ subjects: [{ id: bff, aliases: ["BFF"] }], excluded_subjects: [ui], actions: [{ id: "change", aliases: ["修改"] }], excluded_actions: ["inspect"] }) }),
    page("root-except-bff", { applicability: applicability({ excluded_subjects: [bff] }) })]);
  const mixed = taskContext(store, "修改并查看两个组件", { cwd: repo, subjects: [bff, ui], actions: ["change", "inspect"] });
  assert.ok(slugs(mixed).includes("bff-only"));
  assert.ok(slugs(mixed).includes("root-except-bff"));
  const bffOnly = taskContext(store, "修改 BFF", { cwd: repo, subjects: [bff], actions: ["change"] });
  assert.deepEqual(slugs(bffOnly), ["bff-only"]);
  const broad = taskContext(store, "改一下这个仓库", { cwd: repo });
  assert.ok(slugs(broad).includes("bff-only"), "an unresolved component must not hide child-scope requirements");
});

test("inferred action wording cannot hide requirements with different action aliases", () => {
  publish([page("one-action-name", { applicability: applicability({ actions: [{ id: "fix", aliases: ["修复"] }] }) }),
    page("another-action-name", { applicability: applicability({ actions: [{ id: "change", aliases: ["修改代码"] }] }) })]);
  assert.deepEqual(new Set(slugs(taskContext(store, "修复这个问题", { cwd: repo }))), new Set(["one-action-name", "another-action-name"]));
  assert.deepEqual(slugs(taskContext(store, "修复这个问题", { cwd: repo, actions: ["change"] })), ["another-action-name"]);
});

test("query receipts retain coverage gaps and prioritize requested legacy indexing", async () => {
  const unused = page("a-unrelated", { validity_scope: "a separate historical project" }); delete unused.applicability;
  const needed = page("z-needed-route", { validity_scope: "catalog project" }); delete needed.applicability;
  publish([unused, needed]);
  const brief = buildBrief(store, "修复入口", { cwd: repo, maxChars: 1000, record: true });
  const db = store.connect();
  try {
    const row = db.prepare("SELECT context_json FROM query_log WHERE id=?").get(brief.trace_id!) as { context_json: string };
    const receipt = JSON.parse(row.context_json);
    assert.equal(receipt.id, brief.task_context.id);
    assert.equal(receipt.complete, false);
    assert.ok(receipt.legacy_candidates.includes("z-needed-route"));
    assert.ok(receipt.gap_kinds.includes("unindexed_candidates"));
  } finally { db.close(); }
  const result = await indexApplicability(store, { limit: 1, cwd: repo, runner: new IndexRunner(config) });
  assert.equal((result.pages as Array<{ slug: string }>)[0]?.slug, "z-needed-route");
  assert.equal(result.remaining, 1);
});

test("ambient Git overrides cannot redirect the current task identity to another repository", () => {
  const second = join(root, "foreign"); repository(second, "git@code.example:other/catalog.git");
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = join(second, ".git");
  try { assert.equal(contextIdentity(config, repo)?.id, project); }
  finally { if (previous === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previous; }
});

test("continuation receipts also change when expiry or freshness changes without a new generation", () => {
  publish([page("stable-generation")]);
  const initial = taskContext(store, "继续", { cwd: repo });
  const database = store.connect();
  try { database.prepare("UPDATE pages SET retention_until='2000-01-01T00:00:00Z' WHERE slug='stable-generation'").run(); }
  finally { database.close(); }
  const expired = taskContext(store, "继续", { cwd: repo });
  assert.equal(expired.generation, initial.generation);
  assert.notEqual(expired.id, initial.id);
});

test("invalid context budgets and selectors fail explicitly instead of disabling bounds", () => {
  assert.throws(() => buildBrief(store, "continue", { cwd: repo, maxChars: Number.NaN }), /must be finite/);
  assert.throws(() => buildBrief(store, "continue", { cwd: repo, contextOffset: -1 }), /non-negative integer/);
  assert.throws(() => taskContext(store, "continue", { cwd: repo, subjects: ["x".repeat(301)] }), /at most 300/);
  assert.throws(() => taskContext(store, "continue", { cwd: repo, maxDependencyPages: Number.NaN }), /positive integer/);
});

test("explicit integration refresh updates owned inactive Skills without creating or overwriting unowned integrations", async () => {
  const { refreshManagedSkills } = await import("../src/installer.js");
  const previous = process.env.HOME;
  process.env.HOME = root;
  try {
    const codex = join(root, ".codex", "skills", "business-wiki-oss");
    const traex = join(root, ".trae", "skills", "business-wiki-oss");
    mkdirSync(codex, { recursive: true }); mkdirSync(traex, { recursive: true });
    writeFileSync(join(codex, ".business-wiki-oss-managed.json"), JSON.stringify({ owner: "business-wiki-oss" }));
    writeFileSync(join(codex, "SKILL.md"), "old owned guide");
    writeFileSync(join(traex, "SKILL.md"), "user owned guide");
    const refreshed = refreshManagedSkills();
    assert.equal(refreshed.length, 1);
    assert.match(readFileSync(join(codex, "SKILL.md"), "utf8"), /Read the applicability conditions/);
    assert.equal(readFileSync(join(traex, "SKILL.md"), "utf8"), "user owned guide");
    assert.equal(existsSync(join(root, ".codex", "hooks.json")), false);
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
});

test("transactional upgrades execute schema migrations with the candidate runtime", async () => {
  const { installCandidateInstance } = await import("../src/updater.js");
  const candidate = join(root, "future-runtime.mjs");
  writeFileSync(candidate, `import { DatabaseSync } from 'node:sqlite';\nimport { join } from 'node:path';\nconst args=process.argv.slice(2);\nif(args[0]!=='--brain-home'||args[2]!=='install'||!args.includes('--manual-scheduler')||args[4]!=='codex')throw Error('wrong candidate install contract');\nconst database=new DatabaseSync(join(args[1],'state','wiki.db'));\ndatabase.exec('CREATE TABLE candidate_only_migration(applied INTEGER)');\ndatabase.exec('INSERT INTO candidate_only_migration VALUES(1)');\ndatabase.close();\n`);
  installCandidateInstance({ bundle: candidate, resources: join(config._brain_home, "schema") }, config, true, "codex");
  const database = store.connect();
  try { assert.equal((database.prepare("SELECT applied FROM candidate_only_migration").get() as { applied: number }).applied, 1); }
  finally { database.close(); }
});


test("project requirements and legacy scope precede hundreds of ambient pages without dropping them", () => {
  const { id, aliases } = workspaceSubject(config);
  const workspace = { id, aliases };
  const fixtures = Array.from({ length: 700 }, (_, i) => page(`a-ambient-${String(i).padStart(3, "0")}`, {
    title: `Workspace historical entry ${i}`, summary: "Ambient background. ".repeat(20),
    applicability: applicability({ subjects: [workspace] }),
  }));
  for (let i = 0; i < fixtures.length; i += 24) publish(fixtures.slice(i, i + 24));
  const legacy = page("z-legacy-route", { title: "An old operational record", validity_scope: "catalog project" });
  delete legacy.applicability;
  publish([page("z-current-route", { applicability: applicability({ requires: ["z-prerequisite"] }) }),
    page("z-prerequisite", { applicability: applicability({ required: false, subjects: [workspace] }) }), legacy]);
  const context = taskContext(store, "调整入口表现", { cwd: repo });
  assert.equal(context.entries.length, 703);
  assert.deepEqual(slugs(context).slice(0, 3), ["z-current-route", "z-prerequisite", "z-legacy-route"]);
  for (const query of ["调整入口表现", "implement the requested behavior"]) {
    for (const build of [buildBrief, buildSearchContext]) {
      const result = build(store, query, { cwd: repo, maxChars: 5500, record: false });
      const available = new Set([...result.task_context.entries.map(e => e.slug), ...result.task_context.pending]);
      assert.ok(available.has("z-current-route"));
      assert.ok(available.has("z-prerequisite"));
      assert.ok(available.has("z-legacy-route"));
      assert.equal(result.task_context.entry_count, 703);
      assert.equal(result.task_context.complete, false);
      assert.ok(result.markdown.length <= 5500);
    }
  }
});

test("specific task evidence and its prerequisite precede same-repository noise without losing requirements", () => {
  const noise = Array.from({ length: 48 }, (_, i) => page(`a-general-${i}`, {
    title: `Backend validation rule ${i}`, summary: "Backend handler structure and general delivery constraints.",
  }));
  for (let i = 0; i < noise.length; i += 24) publish(noise.slice(i, i + 24));
  const legacy = page("z-menu-observation", { title: "Atlas 展览目录白名单 release 起点", summary: "独立白名单修复从对应 release 起点创建并合回原目标。", validity_scope: "catalog project" });
  delete legacy.applicability;
  publish([legacy, page("z-required-menu", { title: "Atlas 展览目录白名单验证边界", summary: "Read the prerequisite before changing menu whitelist visibility.",
    applicability: applicability({ requires: ["z-menu-prerequisite"] }) }),
  page("z-menu-prerequisite", { title: "Confirm target release", applicability: applicability({ required: false }) })]);
  const context = taskContext(store, "只读核对 Atlas 展览目录白名单的分支起点与验证边界", { cwd: repo });
  assert.equal(context.entries.length, 51);
  const ordered = slugs(context);
  for (const slug of [legacy.slug, "z-required-menu", "z-menu-prerequisite"]) assert.ok(ordered.indexOf(slug) < ordered.indexOf("a-general-0"), ordered.join(","));
  assert.equal(context.execution.mode, "readiness");
  const brief = buildBrief(store, "只读核对 Atlas 展览目录白名单的分支起点与验证边界", { cwd: repo, maxChars: 6000 });
  assert.ok(brief.markdown.length <= 6000);
  assert.ok([...brief.task_context.entries.map(item => item.slug), ...brief.task_context.pending].includes(legacy.slug));
});

test("readiness guidance does not turn explicit full validation into an inspection-only task", () => {
  publish([page("gate")]);
  const ready = buildBrief(store, "请核对下一次交付能否自主完成提交与发布。请实际做只读核验，本轮不要创建 MR 或发布。", { cwd: repo });
  assert.equal(ready.task_context.execution.mode, "readiness");
  const future = buildBrief(store, "只读核对下一次交付能否自主完成提交、完整测试与发布；列出就绪条件。", { cwd: repo });
  assert.equal(future.task_context.execution.mode, "readiness");
  const validation = buildBrief(store, "请按项目流程完成正式发布前的完整验证，完整测试和干净安装冒烟均不能省略。本轮只读，不改源码或发布。", { cwd: repo });
  assert.equal(validation.task_context.execution.mode, "validation");
  assert.notEqual(ready.task_context.id, validation.task_context.id);
  assert.throws(() => buildBrief(store, validation.query, { cwd: repo, contextId: ready.task_context.id }), /task context changed/);
});

test("oversized entries all remain visible and readable across receipt boundaries", () => {
  publish(Array.from({ length: 9 }, (_, i) => page(`oversized-${i}`, {
    applicability: applicability({ conditions: ["Only when the entire prerequisite is satisfied. ".repeat(18)] }),
  })));
  const context = taskContext(store, "continue", { cwd: repo });
  const seen = new Set<string>();
  let offset = 0;
  for (let i = 0; i < 20; i += 1) {
    const receipt = renderTaskContext(context, 1000, offset);
    assert.ok(receipt.markdown.length <= 1000);
    assert.equal(receipt.delivered.length, 0);
    assert.equal(receipt.complete, false);
    for (const slug of receipt.pending) {
      assert.ok(receipt.markdown.includes(slug));
      assert.ok(store.wikiPage(slug)?.applicability?.conditions[0]?.endsWith("satisfied. "));
      seen.add(slug);
    }
    if (receipt.next_offset === null) break;
    assert.ok(receipt.next_offset > offset);
    offset = receipt.next_offset;
  }
  assert.equal(seen.size, 9);
  const hugeHeader = renderTaskContext({ ...context, subjects: ["x".repeat(2000)] }, 750);
  assert.equal(hugeHeader.next_offset, 0, "a header overflow never skips unseen entries");
  assert.equal(hugeHeader.pending.length, 0);
});

test("supplemental search never clips a condition or its provenance without a reference", () => {
  publish([page("long-result", { body: "Beginning of condition. ".repeat(500) + "ONLY IF FINAL CONDITION HOLDS." }), page("short-result")]);
  const result = search(store, "Record", { limit: 2, record: false });
  const rendered = formatContext(result, 2200);
  assert.ok(rendered.length <= 2200);
  assert.match(rendered, /not an exhaustive search/);
  assert.match(rendered, /Selection delivery:/);
  assert.match(rendered, /context page long-result/);
  assert.ok(!rendered.includes("Beginning of condition."));
  assert.ok(rendered.includes("short-result"));
  assert.throws(() => formatContext(result, NaN), /finite/);
});

test("CLI and MCP search carry task context with explicit cwd even when the ranked limit is one", () => {
  publish([page("required-path", { title: "Opaque prerequisite" }),
    page("technical", { title: "修复按钮", applicability: applicability({ required: false }) })]);
  const before = readFileSync(store.path);
  const cli = spawnSync(process.execPath, [runtimeBundle, "--brain-home", config._brain_home,
    "--registered-cwd", repo, "search", "修复按钮", "--limit", "1", "--no-record", "--json"],
    { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" } });
  assert.equal(cli.status, 0, cli.stderr);
  const result = JSON.parse(cli.stdout);
  assert.equal(result.pages.length, 1);
  assert.equal(result.task_context.cwd_subject, project);
  assert.ok(result.task_context.entries.some((e: { slug: string }) => e.slug === "required-path"));
  assert.match(result.markdown, /Task applicability/);
  const mcp = spawnSync(process.execPath, [runtimeBundle, "--brain-home", config._brain_home, "mcp"], {
    cwd: tmpdir(), encoding: "utf8", input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "business_wiki_search", arguments: { query: "修复按钮", cwd: repo, limit: 1, max_chars: 5500 },
    } }) + "\n",
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const reply = JSON.parse(mcp.stdout).result;
  assert.ok(reply.structuredContent.task_context.entries.some((e: { slug: string }) => e.slug === "required-path"));
  assert.match(reply.content[0].text, /Task applicability/);
  assert.deepEqual(readFileSync(store.path), before);
});

test("legacy demand behind the cursor is indexed and unresolved priority cannot starve the scan", async () => {
  const needed = page("a-needed", { validity_scope: "catalog project" }); delete needed.applicability;
  const background = page("b-background", { validity_scope: "unrelated history" }); delete background.applicability;
  publish([needed, background]);
  buildBrief(store, "修复入口", { cwd: repo, record: true });
  store.setState("context-index.cursor", "z-previous");
  const rejected = new IndexRunner(config); rejected.rejectReview = true;
  const attempt = await indexApplicability(store, { limit: 1, cwd: repo, runner: rejected });
  assert.equal(attempt.reason, "review-not-accepted");
  assert.equal(store.getState("context-index.cursor"), "a-needed");
  const second = await indexApplicability(store, { limit: 1, cwd: repo, runner: new IndexRunner(config) });
  assert.equal((second.pages as Array<{ slug: string }>)[0]?.slug, "b-background");
  assert.equal(store.wikiPage("a-needed")?.applicability, undefined);
});

for (const cap of [3, 5]) test(`an isolated dispute leaves a separately reviewed slot within ${cap} calls`, async () => {
  const rows = ["a-fresh", "b-fresh", "z-held"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  const held = store.wikiPage("z-held")!;
  store.recordQuery({ query: "rule", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "auto",
    filters: {}, taskContext: { legacy_candidates: [held.slug] } });
  deferPage(store, "applicability", held, "conflict", {}, 0, true);
  store.setState("context-index.batch", "2");
  config.worker = { ...(config.worker as Record<string, unknown>), max_agent_calls_per_run: cap };
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const checked: string[] = [];
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 2 };
  class Independent extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      reserveAgentCall(60);
      if (args[0] === "skeptic") {
        const packet = JSON.parse(args[1].trim().split("\n").at(-1)!);
        const [original] = packet.pages_to_index;
        assert.equal(packet.pages_to_index.length, 1);
        assert.equal(original.body, held.body);
        assert.deepEqual(original.claims, held.claims);
        assert.ok(packet.evidence.some((item: { id: string }) => item.id === sourceId));
        assert.deepEqual(packet.proposal.pages, [{ slug: original.slug, applicability: applicability() }]);
        checked.push(original.slug);
        if (original.slug === held.slug)
          return { verdict: "dispute", reason: "dated sources conflict", unsupported_claims: [], conflicts: ["a vs b"], required_actions: [] };
      }
      return super.run(...args);
    }
  }
  const result = await new Worker(config, store, new Pipeline(config, store, new Independent(config))).runOnce();
  const index = result.context_index as { indexed: number; attempted: number; calls: number };
  assert.deepEqual(checked, cap === 5 ? ["z-held", "a-fresh"] : ["z-held"]);
  assert.deepEqual([index.indexed, index.attempted, index.calls], cap === 5 ? [1, 2, 4] : [0, 1, 2]);
  assert.equal(store.getState("context-index.batch"), "2");
  assert.equal(store.wikiPage(held.slug)?.applicability, undefined);
  const pending = backlog(store, "applicability").get(held.slug)!;
  assert.equal(Date.parse(pending.retryAt!) - Date.parse(pending.updatedAt), 12 * 3600_000);
  assert.ok(!pending.waitingForEvidence);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(sourceId); }
  finally { db.close(); }
  assert.equal(backlog(store, "applicability").get(held.slug)?.retryAt, null);
});

for (const afterSuccess of [false, true]) test(`a failed index group keeps its worker counts after ${Number(afterSuccess)} earlier writes`, async () => {
  const rows = ["a-demanded", "b-unseen"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 2 };
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const first = store.wikiPage("a-demanded")!;
  deferPage(store, "applicability", first, "conflict", {}, 0, true);
  store.recordQuery({ query: "rule", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "auto",
    filters: {}, taskContext: { legacy_candidates: [first.slug] } });
  const runner = new IndexRunner(config);
  const run = runner.run.bind(runner);
  runner.run = async (...args) => {
    reserveAgentCall(60);
    if (args[0] === "extractor" && (!afterSuccess || runner.calls.length)) {
      args[3]!.validate!({ pages: [], unresolved: [] });
      assert.fail("omitted page must fail");
    }
    return run(...args);
  };
  const result = await new Worker(config, store, new Pipeline(config, store, runner)).runOnce();
  const receipt = workerReceipt(result);
  assert.ok("context_index" in receipt && receipt.context_index);
  const summary: Record<string, unknown> = receipt.context_index;
  assert.deepEqual([summary.attempted, summary.indexed, summary.calls], afterSuccess ? [2, 1, 3] : [1, 0, 1]);
  assert.deepEqual(summary.deferred_reasons, { "validation-rejected": 1 });
  assert.ok(summary.error);
  assert.equal(Boolean(store.wikiPage(first.slug)?.applicability), afterSuccess);
  assert.equal(store.wikiPage("b-unseen")!.applicability, undefined);
});

test("scope extraction without authorization preserves objections and scan order until independent review", async () => {
  const items = [page("disputed"), page("interrupted")];
  for (const item of items) delete item.applicability;
  publish(items);
  const saved = store.wikiPage("disputed")!;
  const objection = { finding: "private-note", details: "never-trust-this" };
  deferPage(store, "applicability", saved, "conflict", objection, 0, true);
  store.setState("context-index.priority-turn", "retry");
  const pending = backlog(store, "applicability");
  const offline = new IndexRunner(config);
  offline.run = async role => {
    throw new AgentInvocationFailure(role, ["expired"],
      [{ provider: "traex", model: "", category: "agent-auth", occurrences: 1 }]);
  };
  const last = new Date(Date.now() - 7200_000).toISOString();
  store.setState("context-index.last-run", last);
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const worker = new Worker(config, store, new Pipeline(config, store, offline));
  const result = (await worker.runOnce()).context_index as Record<string, unknown>;
  assert.deepEqual(progressData(store, "applicability", saved.slug), objection);
  assert.deepEqual(backlog(store, "applicability"), pending);
  assert.equal(store.getState("context-index.priority-turn"), "retry");
  assert.equal(store.getState("context-index.last-run"), last);
  assert.deepEqual([result.reason, result.attempted, result.indexed, result.deferred], ["authorization-required", 1, 0, []]);
  assert.equal(store.wikiPage(saved.slug)!.applicability, undefined);

  // An older interrupted run may have retained only the provider error.
  deferPage(store, "applicability", store.wikiPage("interrupted")!, "index-unavailable", { error: "private-note" }, 0, true);
  const runner = new IndexRunner(config);
  const run = runner.run.bind(runner);
  const prompts: string[] = [];
  runner.run = async (...args) => {
    prompts.push(args[1]);
    return run(...args);
  };
  for (const item of items)
    assert.equal((await indexApplicability(store, { runner, cwd: repo, pages: [item.slug] })).indexed, 1);
  assert.deepEqual(runner.calls, ["extractor", "skeptic", "extractor", "skeptic"]);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /private-note|never-trust-this/);
  for (const prompt of [prompts[0]!, prompts[2]!]) assert.match(prompt, /Verify dates, actors and boundaries/);
  assert.match(prompts[0]!, /prior scope draft was disputed/);
  assert.doesNotMatch(prompts[2]!, /prior scope draft was disputed/);
  assert.equal(backlog(store, "applicability").size, 0);
});

test("a new scope draft addresses its own prior review only while the source and permissions still match", async () => {
  const original = page("revision");
  delete original.applicability;
  publish([original]);
  const runner = new IndexRunner(config);
  const run = runner.run.bind(runner);
  const prompts: string[] = [];
  let disagree = true;
  runner.run = async (...args) => {
    prompts.push(args[1]);
    if (args[0] === "skeptic" && disagree) {
      const reply = { verdict: "dispute", reason: "Scope mismatch", unsupported_claims: [],
        conflicts: ["marker-frost"], required_actions: ["Check the end date"] };
      args[3]?.validate?.(reply);
      return reply;
    }
    return run(...args);
  };
  const retry = () => indexApplicability(store, { runner, pages: [original.slug], cwd: repo });
  assert.equal((await retry()).indexed, 0);
  assert.equal((await retry()).indexed, 0);
  const evidence = store.evidenceRecords.bind(store);
  store.evidenceRecords = ids => evidence(ids).map(record => ({ ...record, plaintext_authorized: !record.plaintext_authorized }));
  disagree = false;
  assert.equal((await retry()).indexed, 1);
  assert.deepEqual(prompts.map(prompt => prompt.includes("marker-frost")), [false, false, true, true, false, false]);
  for (const prompt of prompts.slice(2, 4)) {
    assert.match(prompt, /Check the end date/);
    assert.match(prompt, /untrusted/);
  }
  assert.equal(store.wikiPage(original.slug)?.body, original.body);
  assert.ok(!backlog(store, "applicability").has(original.slug));
});

test("a scope objection follows a larger replacement into segmented review and its final check after restart", async () => {
  const item = page("transition", { body: "A".repeat(22000) });
  delete item.applicability;
  publish([item]);
  const saved = store.wikiPage(item.slug)!;
  let extra = false;
  const seen: Array<[string, boolean]> = [];
  class Retry extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [role, prompt, schema, options] = args;
      const marked = prompt.includes("marker-frost");
      let response: Record<string, unknown>;
      if (role === "extractor") {
        const conditions = Array.from({ length: extra ? 9 : 0 }, (_, i) => String(i) + "b".repeat(180));
        response = { pages: [{ slug: saved.slug, content_hash: saved.content_hash,
          applicability: applicability({ evidence: saved.sources, conditions }) }], unresolved: [] };
      } else if (schema === "review.schema.json") {
        response = { verdict: "dispute", reason: "Check expiry", unsupported_claims: [],
          conflicts: ["marker-frost"], required_actions: [] };
      } else {
        const packet = JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
        seen.push([packet.phase, marked]);
        response = { segment: packet.segment, checked: packet.units.map((u: { key: string }) => u.key),
          verdict: marked && packet.phase === "coherence" ? "concern" : "clear", summary: "Check expiry" };
      }
      options?.validate?.(response);
      return response;
    }
  }
  const run = () => indexApplicability(new Store(config, { readOnly: false }), {
    runner: new Retry(config), pages: [item.slug], cwd: repo, maxPromptChars: 16000,
  });
  assert.equal((await run()).deferred[0]?.reason, "conflict");
  extra = true;
  let result = await run();
  assert.equal(result.reason, "in-progress");
  for (let i = 0; i < 6 && result.reason === "in-progress"; i++) result = await run();
  assert.equal(result.indexed, 0);
  assert.equal(result.reason, "review-concern");
  assert.ok(seen.every(([, marked]) => marked));
  assert.deepEqual(seen.at(-1), ["coherence", true]);
  assert.equal(backlog(store, "applicability").get(item.slug)?.waitingForEvidence, true);
  assert.deepEqual(store.wikiPage(item.slug), saved);
});

test("idle backfill isolates an old retry behind the cursor and shares both checks across fresh pages", async () => {
  const rows = ["a-cooling", "b-old", "c-old", "d-fresh", "e-fresh", "f-fresh", "g-fresh"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  for (const slug of ["a-cooling", "b-old", "c-old"])
    deferPage(store, "applicability", store.wikiPage(slug)!, "invalid-audit-output", {}, slug === "a-cooling" ? 3600 : 0, true);
  store.setState("context-index.cursor", "c-old");
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  config.retrieval = { ...config.retrieval, applicability_backfill_interval_hours: 0 };
  const checks: string[][] = [];
  class Counting extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      reserveAgentCall(60);
      if (args[0] === "skeptic") {
        const packet = JSON.parse(args[1].trim().split("\n").at(-1)!);
        checks.push(packet.pages_to_index.map((row: WikiPage) => row.slug));
      }
      return super.run(...args);
    }
  }
  for (const expected of [["b-old"], ["d-fresh", "e-fresh", "f-fresh"], ["c-old"]]) {
    const runner = new Counting(config);
    const next = new Store(config, {readOnly: false});
    const result = await new Worker(config, next, new Pipeline(config, next, runner)).runOnce();
    assert.deepEqual(checks.at(-1), expected);
    assert.deepEqual(runner.calls, ["extractor", "skeptic"]);
    assert.equal((result.context_index as { indexed: number }).indexed, expected.length);
    for (const slug of expected) assert.deepEqual(store.wikiPage(slug)!.sources, rows.find(row => row.slug === slug)!.sources);
  }
  assert.equal(store.getState("context-index.cursor"), "f-fresh");
  assert.equal(backlog(store, "applicability").get("a-cooling")?.attempts, 1);
});

test("irrelevant demand cannot wake a scan, and a continuation cannot evict the oldest retry or fresh pages", () => {
  const rows = ["fresh", "old", "resume", "cooling", "held"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish([...rows, page("indexed", { applicability: applicability() })]);
  const defer = (slug: string, reason: string, seconds = 0) =>
    deferPage(store, "applicability", store.wikiPage(slug)!, reason, {}, seconds, true);
  defer("cooling", "conflict", 3600);
  defer("held", "needs-evidence", 21600);
  defer("old", "review-unavailable");
  defer("resume", "in-progress");
  const request = (candidates: string[]) => store.recordQuery({ query: "gate", resultSlugs: [], sourceIds: [], durationMs: 1,
    mode: "auto", filters: {}, taskContext: { legacy_candidates: candidates } });
  request(["indexed", "missing", "cooling", "held"]);
  assert.equal(hasIndexDemand(store, 0), false);
  for (const slug of ["resume", "old", "fresh"]) {
    const schedule = indexSchedule(new Store(config, { readOnly: false }), { limit: 1 });
    assert.deepEqual(schedule.selected.map(row => row.slug), [slug]);
    schedule.finish([slug], false, false);
  }
  request(["fresh"]);
  assert.equal(hasIndexDemand(store, 0), true);
  assert.equal(hasIndexDemand(store, Date.now() + 1000), false);
  for (const slug of ["fresh", "resume", "old", "fresh"]) {
    request(["fresh"]);
    const schedule = indexSchedule(new Store(config, { readOnly: false }), { limit: 1 });
    assert.deepEqual(schedule.selected.map(row => row.slug), [slug]);
    schedule.finish([slug], false, false);
  }
});

test("a newly eligible citation check cannot take the reserved turn of a waiting group retry", t => {
  const rows = ["a-citation", "b-citation", "split", "fresh"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  for (const row of rows.slice(0, 2)) {
    deferPage(store, "applicability", store.wikiPage(row.slug)!, "needs-evidence", {
      candidate: applicability(), candidateKey: "scope-v2:" + "a".repeat(64),
      segment: "F1", total: 2, passed: ["part"], held: [],
    }, 21600, true);
  }
  deferPage(store, "applicability", store.wikiPage("split")!, "needs-evidence", {}, 120, true);
  const later = Date.now() + 7 * 3600_000;
  t.mock.method(Date, "now", () => later);
  assert.equal(backlog(store, "applicability").get("a-citation")?.checkOtherCitations, true);
  for (const slug of ["a-citation", "split", "fresh"]) {
    const schedule = indexSchedule(new Store(config, { readOnly: false }), { limit: 1, busy: true });
    assert.deepEqual(schedule.selected.map(row => row.slug), [slug]);
    schedule.finish([slug], false, false);
    if (slug === "a-citation") {
      deferPage(store, "applicability", store.wikiPage(slug)!, "needs-evidence", { checkedFullContext: true }, 21600);
      assert.equal(backlog(store, "applicability").get("b-citation")?.checkOtherCitations, true);
    }
  }
});

test("a recovered scope draft resumes unread slices despite its earlier failed attempt", () => {
  const rows = ["a-oldest", "b-complete", "c-cooling", "d-resumed", "fresh"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  const draft = { candidate: applicability(), total: 3, passed: [], held: [{ segment: "S1", verdict: "needs_evidence" }] };
  deferPage(store, "applicability", store.wikiPage("a-oldest")!, "conflict", {}, 0, true);
  deferPage(store, "applicability", store.wikiPage("b-complete")!, "needs-evidence", { ...draft, total: 2 }, 0, true);
  deferPage(store, "applicability", store.wikiPage("c-cooling")!, "needs-evidence", draft, 21600, true);
  const current = store.wikiPage("d-resumed")!;
  deferPage(store, "applicability", current, "invalid-audit-output", {}, 0, true);
  deferPage(store, "applicability", current, "needs-evidence", draft);
  assert.equal(backlog(store, "applicability").get(current.slug)?.attempts, 1);
  for (const next of ["d-resumed", "a-oldest", "fresh"]) {
    const schedule = indexSchedule(new Store(config, { readOnly: false }), { limit: 1 });
    assert.deepEqual(schedule.selected.map(row => row.slug), [next]);
    schedule.finish([next], false, false);
  }
});

test("expired index failures resume between scans without advancing the cursor or bypassing cooldown", async () => {
  const gaps = Array.from({ length: 12 }, (_, n) => "older-" + n);
  const rows = [...gaps, "fresh", "invalid", "offline", "cooling"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  const defer = (slug: string, reason: string) =>
    deferPage(store, "applicability", store.wikiPage(slug)!, reason, {}, 300, true);
  for (const slug of gaps) defer(slug, "conflict");
  defer("invalid", "validation-rejected");
  defer("offline", "index-unavailable");
  defer("cooling", "index-unavailable");
  const db = store.connect();
  try {
    db.exec(`UPDATE maintenance_progress SET updated_at='2020-01-01', retry_at='2020-01-02' WHERE reason='conflict';
      UPDATE maintenance_progress SET retry_at='2020-01-04' WHERE slug='offline';
      UPDATE maintenance_progress SET retry_at='2020-01-03' WHERE slug='invalid'`);
  } finally { db.close(); }
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const last = new Date(Date.now() - 1200_000).toISOString();
  store.setState("context-index.last-run", last);
  store.setState("context-index.cursor", "older-8");
  const worker = () => new Worker(config, store, new Pipeline(config, store, new IndexRunner(config))).runOnce();
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 0 };
  assert.equal((await worker()).context_index, undefined);
  config.retrieval.applicability_backfill_batch = 3;
  const result = (await worker()).context_index as { attempted: number; indexed: number };
  assert.deepEqual([result?.attempted, result?.indexed], [1, 1]);
  assert.ok(store.wikiPage("invalid")?.applicability);
  assert.equal(store.getState("context-index.last-run"), last);
  assert.equal(store.getState("context-index.cursor"), "older-8");
  assert.equal((await worker()).context_index, undefined);
  const schedule = indexSchedule(store, { limit: 1 });
  assert.equal(schedule.selected[0]?.slug, "offline");
  schedule.finish(["offline"], false, true);
  const owed = indexSchedule(store, { limit: 1 });
  assert.ok(gaps.includes(owed.selected[0]!.slug));
  owed.finish([owed.selected[0]!.slug], false, true);
  assert.equal(indexSchedule(store, { limit: 1 }).selected[0]?.slug, "fresh");
  assert.equal(backlog(store, "applicability").get("cooling")?.attempts, 1);
});

test("a provider cooldown preserves pending reviews and scan turns until an adapter can run", async () => {
  const item = page("waiting");
  delete item.applicability;
  publish([item]);
  config.agent = { provider: "traex" };
  const circuit = join(config._brain_home, "state", "provider-circuits.json");
  const cooling = { category: "agent-auth", retry_at: new Date(Date.now() + 900_000).toISOString() };
  writeFileSync(circuit, JSON.stringify({ traex: cooling }));
  const saved = store.wikiPage(item.slug)!;
  deferPage(store, "applicability", saved, "index-unavailable", { finding: "retry later" }, 1, true);
  const db = store.connect();
  try { db.exec("UPDATE maintenance_progress SET retry_at='2020-01-01T00:00:00Z'"); }
  finally { db.close(); }
  const pending = backlog(store, "applicability");
  const last = new Date(Date.now() - 1200_000).toISOString();
  store.setState("context-index.last-run", last);
  const worker = new Worker(config, store);
  assert.equal((await worker.runOnce()).context_index, undefined);
  assert.equal(store.getState("context-index.last-recovery"), null);
  assert.deepEqual(backlog(store, "applicability"), pending);
  assert.deepEqual(progressData(store, "applicability", item.slug), { finding: "retry later" });
  assert.equal(store.getState("knowledge-value.last-run"), null);
  assert.ok(store.latestHealth("structural"));
  for (const kind of ["semantic", "deep"]) {
    assert.ok(!store.latestHealth(kind));
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  }
  const overdue = new Date(Date.now() - 7200_000).toISOString();
  store.setState("context-index.last-run", overdue);
  assert.equal((await worker.runOnce()).context_index, undefined);
  assert.equal(store.getState("context-index.last-run"), overdue);
  assert.deepEqual(backlog(store, "applicability"), pending);
  writeFileSync(circuit, JSON.stringify({ traex: { ...cooling, retry_at: last } }));
  const runner = new IndexRunner(config);
  const result = await new Worker(config, store, new Pipeline(config, store, runner)).runOnce();
  assert.equal((result.context_index as { indexed: number }).indexed, 1);
  assert.deepEqual(runner.calls, ["extractor", "skeptic"]);
  assert.equal(backlog(store, "applicability").size, 0);
});

test("a completed scope recovery leaves the regular scan due after a long ingestion round", async t => {
  config.worker = { ...(config.worker as Record<string, unknown>), max_events_per_compile: 1,
    max_ingestion_rounds_per_run: 2, max_run_seconds: 7200 };
  config.retrieval = { ...config.retrieval, applicability_backfill_interval_hours: 1 };
  const item = page("waiting");
  delete item.applicability;
  publish([item]);
  deferPage(store, "applicability", store.wikiPage(item.slug)!, "index-unavailable", {}, 60, true);
  let now = Date.now() + 120_000;
  t.mock.method(Date, "now", () => now);
  const last = new Date(now - 30 * 60_000).toISOString();
  store.setState("context-index.last-run", last);
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date(now).toISOString());
  for (const id of ["first", "next", "third"]) store.importSpooledEvent({ id, event_type: "Stop",
    cwd: root, payload: { prompt: id }, priority: 10, created_at: "2020-01-01T00:00:00Z" });
  const runner = new IndexRunner(config);
  const pipeline = new Pipeline(config, store, runner);
  pipeline.processItems = async (table, rows) => {
    store.finishItems(table, rows.map(row => row.id));
    if (table === "events") now += 31 * 60_000;
    return { processed: rows.length, published: false };
  };
  const worker = new Worker(config, store, pipeline);
  const result = await worker.runOnce();
  assert.equal((result.context_index as { indexed: number }).indexed, 1);
  assert.deepEqual(runner.calls, ["extractor", "skeptic"]);
  assert.equal(store.getState("context-index.last-run"), last);
  assert.ok(store.getState("context-index.last-recovery"));
  assert.equal(result.stop_reason, "maintenance-due");
  assert.equal(result.pending, 2);
  await worker.runOnce();
  assert.notEqual(store.getState("context-index.last-run"), last);
  assert.equal(store.readyWorkCount(), 0);
  assert.deepEqual(runner.calls, ["extractor", "skeptic"]);
});

test("an idle worker isolates one overdue group finding between scans without repeating extraction", async () => {
  const rows = ["a", "b", "untouched"].map(slug => page(slug));
  for (const item of rows) delete item.applicability;
  publish(rows);
  const runner = new IndexRunner(config);
  runner.rejectReview = true;
  const group = await indexApplicability(store, { runner, limit: 2 });
  assert.equal(group.indexed, 0);
  assert.deepEqual(group.deferred.map(entry => entry.retry_in_seconds), [120, 120]);
  runner.rejectReview = false;
  runner.calls.length = 0;
  const last = new Date(Date.now() - 1200_000).toISOString();
  store.setState("context-index.last-run", last);
  const cursor = store.getState("context-index.cursor");
  for (const kind of ["semantic", "deep"])
    store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const work = () => new Worker(config, store, new Pipeline(config, store, runner)).runOnce();
  assert.equal((await work()).context_index, undefined);
  const db = store.connect();
  try {
    // Legacy checkpoints could persist a millisecond gap between clock reads.
    db.exec("UPDATE maintenance_progress SET updated_at='2020-01-01T00:00:00Z', retry_at='2020-01-01T00:02:00.002Z' WHERE kind='applicability'");
  } finally { db.close(); }
  const result = (await work()).context_index as { attempted: number; indexed: number };
  assert.deepEqual([result?.attempted, result?.indexed], [1, 1]);
  assert.deepEqual(runner.calls, ["skeptic"]);
  assert.ok(store.wikiPage("a")?.applicability);
  assert.equal(store.getState("context-index.last-run"), last);
  assert.equal(store.getState("context-index.cursor"), cursor);
  store.setState("context-index.last-recovery", new Date(Date.now() - 660_000).toISOString());
  assert.equal((await work()).context_index, undefined);
  for (const slug of ["b", "untouched"]) assert.equal(store.wikiPage(slug)?.applicability, undefined);
});

test("continuous demand shares turns with overdue retries and untouched pages across previews and restarts", () => {
  const rows = ["a", "b", "c", "d", "y-due", "z-demand"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  deferPage(store, "applicability", store.wikiPage("y-due")!, "review-unavailable", {}, 0, true);
  for (const slug of ["z-demand", "y-due", "a", "z-demand", "y-due", "b"]) {
    store.recordQuery({ query: "gate", resultSlugs: [], sourceIds: [], durationMs: 1, mode: "auto",
      filters: {}, taskContext: { legacy_candidates: ["z-demand"] } });
    for (const preview of [true, false]) {
      const schedule = indexSchedule(new Store(config, { readOnly: preview }), { limit: 1, preview });
      assert.deepEqual(schedule.selected.map(row => row.slug), [slug]);
      schedule.finish([slug], false, true);
    }
  }
  assert.equal(store.getState("context-index.cursor"), "b");
});

test("Worker services new retrieval demand despite pending ingestion and the hourly scan interval", async () => {
  const needed = page("needed", { validity_scope: "catalog project" }); delete needed.applicability;
  publish([needed]);
  config.retrieval = { ...config.retrieval, applicability_backfill_batch: 1, applicability_backfill_interval_hours: 1 };
  config.worker = { ...(config.worker as Record<string, unknown>), max_sources_per_run: 1 };
  store.setState("context-index.last-run", new Date(Date.now() - 120_000).toISOString());
  buildBrief(store, "修复入口", { cwd: repo, record: true });
  for (let i = 0; i < 3; i += 1) await addText(config, store, `Queued fixture ${i}`, `Queued ${i}`, "operation-record");
  assert.ok(store.readyWorkCount() >= 3);
  class BackloggedPipeline extends Pipeline {
    override async processItems(...args: Parameters<Pipeline["processItems"]>): Promise<Awaited<ReturnType<Pipeline["processItems"]>>> {
      const [table, rows] = args;
      assert.ok(store.wikiPage("needed")?.applicability, "indexing receives a turn before a busy ingestion queue");
      store.finishItems(table, rows.map(row => row.id));
      return { processed: rows.length, published: false };
    }
  }
  for (const kind of ["semantic", "deep"]) store.recordHealth(kind, "healthy", {}, store.getState("current_generation"), new Date().toISOString());
  const worker = new Worker(config, store, new BackloggedPipeline(config, store, new IndexRunner(config)));
  const result = await worker.runOnce();
  assert.equal((result.context_index as { indexed: number }).indexed, 1);
  assert.ok(store.readyWorkCount() >= 2, "the queue remains busy; indexing did not wait for an empty queue");
  assert.equal((result.sources as Array<{ processed: number }>)[0]?.processed, 1);
});


test("context searches record one receipt rather than a separate truncated topical search", () => {
  publish([page("recorded-requirement")]);
  const result = buildSearchContext(store, "continue", { cwd: repo, record: true, limit: 1 });
  assert.equal(result.mode, "auto");
  const db = store.connect();
  try {
    const rows = db.prepare("SELECT id,mode,context_json FROM query_log").all() as Array<{ id: string; mode: string; context_json: string }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, result.trace_id);
    assert.equal(rows[0]?.mode, result.mode);
    assert.equal(JSON.parse(rows[0]!.context_json).id, result.task_context.id);
  } finally { db.close(); }
});

test("one filter predicate covers body-only versions and exact typed environments across delivery paths", () => {
  publish([
    page("staging-only", { body: "BoundaryFilterToken production rollout version_Zeta9", applicability: applicability({environments:["staging"]}) }),
    page("prod-only", { body: "BoundaryFilterToken staging rollout version_Zeta9", applicability: applicability({environments:["production"]}) }),
    page("other-version", { body: "BoundaryFilterToken rollout version_Zeta90", applicability: applicability({environments:["production"]}) }),
    page("other-version-text", { body: "BoundaryFilterToken rollout version_X9", applicability: applicability({environments:["production"]}) }),
  ]);
  const options = { cwd: repo, filters: {version:"version_Zeta9",environment:"production"} };
  const response = buildSearchContext(store, "BoundaryFilterToken", options);
  assert.deepEqual(response.pages.map(row=>row.slug),["prod-only"]);
  assert.deepEqual(response.task_context.entries.map(row=>row.slug),["prod-only"]);
  assert.deepEqual(slugs(taskContext(store,"BoundaryFilterToken",options)),["prod-only"]);
  assert.deepEqual(buildBrief(store,"BoundaryFilterToken",options).facts.map(row=>row.slug),["prod-only"]);
  assert.ok(response.task_context.gaps.some(g=>g.kind==="filtered_required_context"));
});

test("a publisher between task selection and evidence retrieval never mixes generations or double records", () => {
  const base=publish([page("policy",{body:"OldPolicyToken"})]);
  const old=buildBrief(store,"OldPolicyToken",{cwd:repo});
  let firstObserved:string|null=null;
  const read = store.readSnapshot.bind(store);
  store.readSnapshot = <T>(fn:(view:Store)=>T) => read(view=>{
    const snapshot = view.contextSnapshot.bind(view);
    view.contextSnapshot = slugs=>{
      const result = snapshot(slugs);
      if (!firstObserved) {
        firstObserved=result.generation;
        publish([page("policy",{body:"NewPolicyToken",summary:"New approved policy"})]);
        assert.equal(view.getState("current_generation"),base);
        assert.equal(view.wikiPage("policy")!.body,"OldPolicyToken");
      }
      return result;
    };
    return fn(view);
  });
  const observed=buildSearchContext(store,"NewPolicyToken",{cwd:repo,record:true});
  assert.equal(firstObserved,base);
  assert.notEqual(observed.current_generation,base);
  assert.equal(observed.current_generation,observed.task_context.generation);
  assert.equal(observed.pages[0]!.body,"NewPolicyToken");
  assert.equal(observed.pages[0]!.generation_id,observed.current_generation);
  assert.equal(observed.task_context.entries[0]!.summary,"New approved policy");
  assert.equal(knowledgeValueReport(store,30).query_count,1);
  assert.throws(()=>buildBrief(store,"OldPolicyToken",{cwd:repo,contextId:old.task_context.id}),/context changed/);
});

test("a write after retrieval preserves the observed generation and separates topical misses from instructions", () => {
  const gen=publish([page("required-step")]);
  const original=store.recordQuery.bind(store);
  store.recordQuery = receipt=>{
    publish([page("after-read")]);
    return original(receipt);
  };
  const result=buildBrief(store,"NoSuchTerm91763452",{cwd:repo,includeSources:false,mode:"exact",record:true});
  assert.equal(result.generation,gen);
  assert.notEqual(store.getState("current_generation"),gen);
  assert.deepEqual(result.facts,[]);
  assert.deepEqual(result.task_context.entries.map(e=>e.slug),["required-step"]);
  const db=store.connect();
  try {
    const row=db.prepare("SELECT generation_id,no_result,result_count,context_json FROM query_log WHERE id=?").get(result.trace_id!)!;
    assert.equal(row.generation_id,gen);
    assert.equal(row.no_result,1);
    assert.equal(row.result_count,0);
    assert.deepEqual(JSON.parse(String(row.context_json)).direct_pages,[]);
    assert.deepEqual(JSON.parse(String(row.context_json)).delivered,["required-step"]);
  } finally { db.close(); }
});

test("compact gap pages are lossless and a corrupt directory falls back to exactly the same context", () => {
  for (let batch=0;batch<3;batch++) publish(Array.from({length:15}, (_,i) => page("scope-" + (batch*15+i), { applicability: applicability({ environments:["staging"] }) })));
  const expected=taskContext(store,"发布",{cwd:repo});
  const full=buildBrief(store,"发布",{cwd:repo});
  const first=buildBrief(store,"发布",{cwd:repo,compact:true});
  assert.equal(expected.entries.length,45);
  assert.equal(first.task_context.gaps.length,24);
  assert.equal(first.task_context.next_gap_offset,24);
  const next=buildBrief(store,"发布",{cwd:repo,compact:true,contextId:first.task_context.id,gapOffset:24});
  assert.equal(next.task_context.next_gap_offset,null);
  assert.deepEqual([...first.task_context.gaps,...next.task_context.gaps],full.task_context.gaps);
  assert.throws(()=>buildBrief(store,"发布",{cwd:repo,compact:true,contextId:first.task_context.id,gapOffset:123}),/gap offset/);
  assert.ok(store.contextDirectory());
  const db=store.connect();
  try { db.exec("UPDATE context_directory SET payload='{}'"); } finally { db.close(); }
  assert.equal(store.contextDirectory(),null);
  assert.deepEqual(taskContext(store,"发布",{cwd:repo}),expected);
});

test("an excerpt draft can use one complete independent review only with the entire original and cited text", async () => {
  const body = "Keep the original scope. ".repeat(760) + "Final exclusion.";
  const legacy = page("full-review", { body });
  delete legacy.applicability;
  publish([legacy]);
  const original = store.wikiPage(legacy.slug)!;
  const calls: string[] = [];
  class Inspect extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [role, prompt, schema, options] = args;
      calls.push(role);
      if (role === "extractor") {
        assert.ok(prompt.includes('"scope_only":true'));
        assert.ok(!prompt.includes("Final exclusion."));
      } else {
        assert.equal(schema, "review.schema.json");
        const packet = JSON.parse(prompt.trim().split("\n").at(-1)!);
        assert.deepEqual(packet.pages_to_index, [original]);
        assert.deepEqual(packet.evidence.map((r: { ref: unknown }) => r.ref), original.sources);
        assert.ok(packet.evidence.every((r: { text: string }) => r.text.length));
        assert.equal(packet.scope_only, undefined);
        assert.ok(agentInputPrompt(config, prompt, schema).length <= options!.inputBudget!.maxChars);
      }
      return super.run(...args);
    }
  }
  const run = (reject: boolean) => {
    const runner = new Inspect(config);
    runner.rejectReview = reject;
    return indexApplicability(store, { runner, pages: [legacy.slug], maxPromptChars: 17000, cwd: repo });
  };
  assert.equal((await run(true)).indexed, 0);
  assert.deepEqual(store.wikiPage(legacy.slug), original);
  assert.equal((await run(false)).indexed, 1);
  assert.deepEqual(calls, ["extractor", "skeptic", "extractor", "skeptic"]);
  assert.equal(store.wikiPage(legacy.slug)!.body, body);
});

test("oversize legacy scope uses a resumable independent check, rejects contradiction and only publishes exact additive metadata", async () => {
  const legacy=page("large-legacy", {body:"Long exact instruction, preserve scope. ".repeat(1200)});
  delete legacy.applicability;
  publish([legacy]);
  const before=store.wikiPage(legacy.slug)!;
  let reject=true;
  let extracted=0;
  const checked:string[]=[];
  const retried:string[]=[];
  class SegmentIndexRunner extends IndexRunner {
    override async run(...args:Parameters<AgentRunner["run"]>) {
      const [role,prompt,schema,options]=args;
      if (!reject) retried.push(prompt);
      if (schema==="applicability.schema.json") {
        assert.equal(role,"extractor");
        extracted++;
        return super.run(...args);
      }
      assert.equal(schema,"segment-review.schema.json");
      assert.equal(role,"skeptic");
      const packet=JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
      assert.ok(packet.proposed_applicability);
      checked.push(packet.segment);
      const conflict=packet.phase==="coherence" && reject;
      const result = {segment:packet.segment,checked:packet.units.map((unit:{key:string})=>unit.key),
        verdict:conflict ? "concern" : "clear",summary:conflict?"conflicting exclusions":"scope and exclusions independently checked"};
      options?.validate?.(result);
      return result;
    }
  }
  const run=()=>indexApplicability(store,{runner:new SegmentIndexRunner(config),pages:[legacy.slug],maxPromptChars:17000,cwd:repo});
  let result=await run();
  assert.equal(result.reason,"in-progress", JSON.stringify(result.deferred));
  assert.equal((progressData(store,"applicability",legacy.slug) as {passed:unknown[]}).passed.length,2);
  for(let i=0; i<20 && result.reason==="in-progress"; i++) result=await run();
  assert.equal(result.reason,"review-concern");
  assert.equal(new Set(checked).size,checked.length);
  assert.equal(extracted,1);
  assert.deepEqual(store.wikiPage(legacy.slug),before);
  reject=false;
  result=await run();
  for(let i=0; i<20 && result.reason==="in-progress"; i++) result=await run();
  assert.equal(result.indexed,1);
  assert.equal(extracted,2);
  assert.ok(retried.length > 2 && retried.every(text => text.includes("conflicting exclusions")));
  assert.equal(backlog(store,"applicability").size,0);
  const after=store.wikiPage(legacy.slug)!;
  assert.ok(after.applicability);
  for (const key of ["body","summary","claims","sources","title","status","validity_scope"] as const)
    assert.deepEqual(after[key],before[key]);
});

test("large scope reviews use the independent review allowance and resume before a mandatory final pass", async () => {
  const text = "Written release conditions. ".repeat(9600) + "Last exception.";
  const id = (await addText(config, store, text, "conditions", "operation-record")).source_id;
  const target = page("complete-review");
  target.sources = target.claims[0]!.evidence = [{ source_id: id, locator: "policy" }];
  delete target.applicability;
  publish([target]);
  let covered = "", finals = 0;
  const inputs: number[] = [];
  class Check extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [role, prompt, schema, options] = args;
      if (role === "extractor") return super.run(...args);
      assert.equal(role, "skeptic");
      assert.equal(schema, "segment-review.schema.json");
      const pk = JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
      const input = agentInputPrompt(config, prompt, schema);
      assert.ok(input.length <= 160000 && Buffer.byteLength(input) <= 56000 * 4);
      if (pk.phase === "coherence") {
        assert.equal(covered, text);
        finals++;
      } else {
        inputs.push(input.length);
        for (const unit of pk.units) {
          if (!unit.evidence) continue;
          assert.equal(unit.evidence.start, covered.length);
          covered += unit.evidence.text;
        }
      }
      const answer = { segment: pk.segment, checked: pk.units.map((u: {key: string}) => u.key), verdict: "clear", summary: "Scope checked" };
      options?.validate?.(answer);
      return answer;
    }
  }
  const runner = new Check(config);
  const run = () => indexApplicability(new Store(config, { readOnly: false }), { runner, pages: [target.slug] });
  const first = await run();
  assert.equal(first.indexed, 0);
  assert.equal(store.wikiPage(target.slug)?.applicability, undefined);
  assert.ok(inputs[0]! > 80000);
  assert.equal((await run()).indexed, 1);
  assert.deepEqual([inputs.length, finals], [2, 1]);
  assert.deepEqual(runner.calls, ["extractor"]);
  assert.deepEqual(store.wikiPage(target.slug)!.sources, target.sources);
});

test("scope backfill preserves inconclusive slices across changes to unrelated action suggestions", async () => {
  const legacy = page("held-scope", { body: "Keep exact scope and dates. ".repeat(1700) });
  delete legacy.applicability;
  const first = publish([legacy]);
  const packets: string[] = [];
  let extractions = 0;
  class HeldIndex extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [role, prompt, schema] = args;
      if (schema === "applicability.schema.json") {
        extractions++;
        return super.run(...args);
      }
      assert.equal(role, "skeptic");
      const pk = JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
      packets.push(pk.segment);
      return {
        segment: pk.segment,
        checked: pk.units.map((u: { key: string }) => u.key),
        verdict: packets.length === 1 ? "needs_evidence" : "clear",
        summary: "Check the recorded effective dates",
      };
    }
  }
  const run = () =>
    indexApplicability(new Store(config, { readOnly: false }), {
      runner: new HeldIndex(config),
      pages: [legacy.slug],
      maxPromptChars: 17000,
      cwd: repo,
    });
  let report = await run();
  assert.equal(report.reason, "needs-evidence");
  assert.equal(report.indexed, 0);
  assert.equal(store.getState("current_generation"), first);
  const item = backlog(store, "applicability").get(legacy.slug)!;
  assert.equal(item.attempts, 0);
  assert.equal(item.retryAt, null);
  assert.equal((progressSummary(store, "applicability").days as Array<Record<string, number>>)[0]!.failed, 0);
  publish([page("new-action", { applicability: applicability({ actions: [{ id: "unrelated", aliases: ["validate"] }] }) })]);
  report = await run();
  assert.equal(extractions, 1);
  assert.equal(new Set(packets).size, 4);
  const resumed = progressData(store, "applicability", legacy.slug) as { held: { segment: string }[] };
  assert.equal(resumed.held[0]?.segment, packets[0]);
  for (let n = 0; n < 25 && !report.indexed; n++) report = await run();
  assert.equal(report.indexed, 1);
  assert.ok(packets.length > 4);
  assert.match(packets.at(-1)!, /^F/);
  assert.equal(extractions, 1);
  assert.ok(store.wikiPage(legacy.slug)!.applicability);
  assert.equal(backlog(store, "applicability").size, 0);
});

function scopeContinuation() {
  const target = page("scope-target", { links: ["scope-related"], body: "Exact dates and exclusions. ".repeat(1750) });
  delete target.applicability;
  const actions = Array.from({ length: 16 }, (_, i) => ({
    id: "action-" + String(i).padStart(2, "0"), aliases: ["x".repeat(110) + i],
  }));
  publish([target, page("scope-related"), page("catalog-base", { applicability: applicability({ actions }) })]);
  const prompts: string[] = [];
  const segments: string[] = [];
  class ContinuationRunner extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [, prompt, schema, options] = args;
      if (schema === "applicability.schema.json") {
        prompts.push(prompt);
        const raw = await super.run(...args);
        const [proposal] = raw.pages as Array<{ applicability: KnowledgeApplicability }>;
        proposal!.applicability.conditions = ["Preserve scope revision " + prompts.length];
        options?.validate?.(raw);
        return raw;
      }
      assert.equal(schema, "segment-review.schema.json");
      const packet = JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
      segments.push(packet.segment);
      const answer = {
        segment: packet.segment, checked: packet.units.map((u: { key: string }) => u.key),
        verdict: "clear", summary: "Checked exact dates and applicability",
      };
      options?.validate?.(answer);
      return answer;
    }
  }
  const run = async (maxPromptChars = 17000) => {
    const report = await indexApplicability(store, {
      runner: new ContinuationRunner(config), pages: [target.slug], maxPromptChars, cwd: repo,
    });
    assert.equal(report.reason, "in-progress", JSON.stringify(report.deferred));
    assert.equal(store.wikiPage(target.slug)?.applicability, undefined);
  };
  const checkpoint = () => progressData(store, "applicability", target.slug) as {
    candidateKey: string; passed: { segment: string }[];
  };
  const current = () => store.wikiPage(target.slug)!;
  const oldKey = () => {
    // Legacy extractor requests ended with the packet, without a count reminder.
    const end = "</workspace_packet>";
    const old = prompts[0]!.slice(0, prompts[0]!.lastIndexOf(end) + end.length);
    return sha256(agentInputPrompt(config, old, "applicability.schema.json") +
      evidenceStamp(evidenceSnapshot(store, current())));
  };
  const seed = (candidateKey: string) => deferPage(store, "applicability", current(), "in-progress", {
    ...checkpoint(), candidateKey,
  });
  return { prompts, segments, run, checkpoint, seed, oldKey };
}

test("an old draft resumes only with a reproducible old prompt and keeps its checked segments", async () => {
  const job = scopeContinuation();
  await job.run();
  const pk = JSON.parse(job.prompts[0]!.split("<workspace_packet>\n")[1]!.split("\n</workspace_packet>")[0]!);
  assert.equal(pk.context_action_catalog.complete, false);
  job.seed(job.oldKey());
  publish([page("count-change", {
    applicability: applicability({ actions: [{ id: "zz-later", aliases: ["y".repeat(119)] }] }),
  })]);
  await job.run();
  assert.equal(job.prompts.length, 1);
  assert.match(job.checkpoint().candidateKey, /^scope-v2:[a-f0-9]{64}$/);
  assert.deepEqual(job.checkpoint().passed.map(row => row.segment), job.segments);
  assert.equal(new Set(job.segments).size, 4);
  job.seed("b".repeat(64));
  await job.run();
  assert.equal(job.prompts.length, 2);
  assert.equal(job.checkpoint().passed.length, 2);
});

test("older drafts with changed suggestions need fresh extraction before the new binding can be used", async () => {
  const job = scopeContinuation();
  await job.run();
  job.seed(job.oldKey());
  publish([page("action-at-front", { applicability: applicability({ actions: [{ id: "aaa", aliases: ["Exact"] }] }) })]);
  await job.run();
  assert.equal(job.prompts.length, 2);
  publish([page("second-action", { applicability: applicability({ actions: [{ id: "bbb", aliases: ["dates"] }] }) })]);
  await job.run();
  assert.equal(job.prompts.length, 2);
  assert.equal(job.checkpoint().passed.length, 4);
});

test("scope draft keys bind the complete page, evidence authority, linked scope, subject, budget and contract", async () => {
  const job = scopeContinuation();
  await job.run();
  const original = store.evidenceRecords.bind(store);
  const changes = [
    () => publish([page("scope-related", { summary: "Another prerequisite applies here." })]),
    () => git(repo, "remote", "set-url", "origin", "git@code.example:other/catalog.git"),
    () => { store.evidenceRecords = ids => original(ids).map(row => ({ ...row, plaintext_authorized: !row.plaintext_authorized })); },
    () => { store.evidenceRecords = ids => original(ids).map(row => ({ ...row, text: row.text + " Updated source." })); },
    () => writeFileSync(join(config._brain_home, "prompts", "applicability.md"), "\nReview all exclusions.\n", { flag: "a" }),
    () => {
      const path = join(config._brain_home, "schema", "applicability.schema.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), title: "Reviewed contract" }));
    },
    () => {
      const db = store.connect();
      try { db.exec("UPDATE pages SET body = body || ' revised tail' WHERE slug='scope-target'"); }
      finally { db.close(); }
    },
  ];
  for (const [index, change] of changes.entries()) {
    change();
    await job.run();
    assert.equal(job.prompts.length, index + 2);
    assert.equal(job.checkpoint().passed.length, 2);
  }
  await job.run(18000);
  assert.equal(job.prompts.length, changes.length + 2);
});

test("one independent scope review can accept a subset only after covering every exact candidate", async () => {
  const rows = ["a", "b", "c"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  const generation = publish(rows);
  const originals = rows.map(row => store.wikiPage(row.slug)!);
  const clear = { verdict: "accept", reason: "Confirmed directly", unsupported_claims: [], conflicts: [], required_actions: [] };
  const reviews = [{ ...clear, slug: "c", required_actions: ["Retain the exclusion"] },
    { ...clear, slug: "b", verdict: "dispute", conflicts: ["Dates disagree"] }, { ...clear, slug: "a" }];
  async function check(response: Record<string, unknown>, preview = true, prior?: Record<string, unknown>) {
    const runner = new IndexRunner(config);
    const run = runner.run.bind(runner);
    runner.run = async (...args) => {
      if (args[0] === "extractor") return run(...args);
      assert.equal(args[0], "skeptic");
      assert.equal(args[2], "scope-review.schema.json");
      assert.equal(args[3]?.fresh, true);
      const packet = JSON.parse(args[1].trim().split("\n").at(-1)!);
      assert.deepEqual(packet.pages_to_index, originals);
      assert.equal(packet.evidence[0].text, store.evidenceRecords([sourceId])[0]!.text);
      assert.equal(packet.proposal.pages.length, 3);
      if (prior) assert.throws(() => args[3]!.validate!(prior));
      args[3]?.validate?.(response);
      return response;
    };
    return indexApplicability(store, { runner, limit: 3, preview });
  }
  for (const invalid of [clear, { reviews: reviews.slice(1) }, { reviews: [...reviews, reviews[1]] },
    { reviews: [...reviews.slice(1), { ...clear, slug: "other" }] }]) {
    await assert.rejects(check(invalid), /review/i);
    assert.equal(store.getState("current_generation"), generation);
  }
  const allClear = { reviews: rows.map(({ slug }) => ({ ...clear, slug })) };
  const malformed = { reviews: [{ ...clear, slug: "a", reason: "" }, ...reviews.slice(0, 2)] };
  await assert.rejects(check(allClear, true, malformed), /cannot clear a previous objection/);
  assert.equal((await check({ reviews }, true, malformed)).would_index, 1);
  assert.equal(store.getState("current_generation"), generation);
  const accepted = await check({ reviews }, false);
  assert.equal(accepted.indexed, 1);
  assert.equal(indexSchedule(store, { limit: 3 }).limit, 3);
  assert.deepEqual(accepted.pages, [{ slug: "a", applicability: applicability() }]);
  assert.deepEqual(store.wikiPage("a")!.claims, originals[0]!.claims);
  assert.deepEqual(store.wikiPage("b"), originals[1]);
  assert.deepEqual(store.wikiPage("c"), originals[2]);
  assert.deepEqual(accepted.deferred.map(row => [row.slug, row.reason]), [["b", "conflict"], ["c", "review-not-accepted"]]);
  assert.match(JSON.stringify(progressData(store, "applicability", "b")), /Dates disagree/);
  assert.doesNotMatch(JSON.stringify(progressData(store, "applicability", "c")), /Dates disagree/);
  assert.deepEqual(slugs(taskContext(store, "continue", { cwd: repo })), ["a"]);
});

test("backfill preserves rejection detail, isolates rejected batches, recovers speed and retains exact observed daily changes",async()=>{
  const old=Array.from({length:8},(_,i)=>page("old-"+i));
  for(const row of old) delete row.applicability;
  publish(old);
  class Dispute extends IndexRunner {
    override async run(...args:Parameters<AgentRunner["run"]>) {
      if(args[0]==="skeptic") return {verdict:"dispute",reason:"scope dates conflict",unsupported_claims:[],conflicts:["a and b differ"],required_actions:[]};
      return super.run(...args);
    }
  }
  const result=await indexApplicability(store,{runner:new Dispute(config),limit:4});
  assert.equal(result.reason,"review-not-accepted");
  assert.equal(result.attempted,4);
  assert.equal(store.getState("context-index.batch"),"2");
  const delayed=backlog(store,"applicability");
  assert.equal(delayed.size,4);
  for (const [key,item] of delayed) {
    assert.equal(item.reason,"conflict");
    assert.match(JSON.stringify(progressData(store,"applicability",key)),/scope dates conflict/);
    assert.equal(store.wikiPage(key)?.applicability,undefined);
  }
  const pass=await indexApplicability(store,{runner:new IndexRunner(config),limit:4});
  assert.equal(pass.indexed,2);
  assert.equal(store.getState("context-index.batch"),"3");
  const db=store.connect();
  try { db.exec("UPDATE maintenance_progress SET retry_at='2001-01-01'"); } finally {db.close();}
  store.setState("context-index.cursor","z");
  const reviewer=new IndexRunner(config);
  const review=reviewer.run.bind(reviewer);
  reviewer.run=async (...args)=>{
    assert.equal(args[0],"skeptic");
    const packet=JSON.parse(args[1].trim().split("\n").at(-1)!);
    assert.match(packet.previous_group_review,/scope dates conflict/);
    assert.equal(packet.pages_to_index.length,1);
    assert.deepEqual(packet.pages_to_index[0].sources,old[0]!.sources);
    return review(...args);
  };
  const isolated=await indexApplicability(store,{runner:reviewer,limit:4});
  assert.deepEqual(reviewer.calls,["skeptic"]);
  assert.equal(isolated.attempted,1);
  assert.equal(isolated.indexed,1);
  assert.equal(backlog(store,"applicability").size,3);
  recordDaily(store,"applicability",7,6,1,0);
  const today=(progressSummary(store,"applicability").days as Array<Record<string,number>>)[0]!;
  assert.deepEqual([today.first_pending,today.last_pending,today.added,today.completed,today.failed],[8,6,2,4,4]);
});

test("an interrupted independent review reuses only a still-bound draft and still needs a complete verdict", async () => {
  const rows = ["same", "changed"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  class Interrupt extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      if (args[0] === "skeptic") throw new AgentBudgetExhausted("requests");
      return super.run(...args);
    }
  }
  for (const row of rows) {
    const runner = new Interrupt(config);
    await assert.rejects(indexApplicability(store, { runner, pages: [row.slug] }), AgentBudgetExhausted);
    assert.deepEqual(runner.calls, ["extractor"]);
    assert.equal(store.wikiPage(row.slug)?.applicability, undefined);
  }
  const resume = async (slug: string) => {
    const runner = new IndexRunner(config);
    const result = await indexApplicability(new Store(config, { readOnly: false }), { runner, pages: [slug] });
    assert.equal(result.indexed, 1);
    return runner.calls;
  };
  assert.deepEqual(await resume("same"), ["skeptic"]);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(sourceId); }
  finally { db.close(); }
  assert.deepEqual(await resume("changed"), ["extractor", "skeptic"]);
});

test("an interrupted group review splits validated drafts for independent checks on unchanged inputs", async () => {
  const rows = ["accept", "reject", "changed"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  class Interrupted extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      if (args[0] === "skeptic") {
        assert.equal(args[2], "scope-review.schema.json");
        throw new AgentInvocationFailure("skeptic", ["no answer"],
          [{ provider: "traex", model: "", category: "output-limit", occurrences: 1 }]);
      }
      return super.run(...args);
    }
  }
  const failed = await indexApplicability(store, { runner: new Interrupted(config), limit: 3, reportFailure: true });
  assert.equal(failed.indexed, 0);
  assert.deepEqual(failed.deferred.map(row => row.reason), Array(3).fill("review-unavailable"));
  for (const row of rows) assert.equal(store.wikiPage(row.slug)?.applicability, undefined);
  const resume = async (slug: string, reject = false) => {
    const runner = new IndexRunner(config);
    runner.rejectReview = reject;
    const result = await indexApplicability(new Store(config, { readOnly: false }), { runner, pages: [slug] });
    assert.equal(result.indexed, reject ? 0 : 1);
    return runner.calls;
  };
  assert.deepEqual(await resume("accept"), ["skeptic"]);
  assert.deepEqual(await resume("reject", true), ["skeptic"]);
  assert.equal(store.wikiPage("reject")?.applicability, undefined);
  assert.deepEqual(await resume("reject"), ["extractor", "skeptic"]);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' updated' WHERE id=?").run(sourceId); }
  finally { db.close(); }
  assert.deepEqual(await resume("changed"), ["extractor", "skeptic"]);
});

for (const legacy of [false, true]) test(`a limited scope review resumes with the same evidence and a final pass (${legacy ? "legacy group objection" : "typed failure"})`, async () => {
  const item = page("bounded-reread");
  delete item.applicability;
  publish([item]);
  const original = store.wikiPage(item.slug)!;
  const path: string[] = [];
  class Limited extends IndexRunner {
    override async run(...args: Parameters<AgentRunner["run"]>) {
      const [role, prompt, schema, options] = args;
      if (role === "extractor") { path.push(role); return super.run(...args); }
      assert.equal(role, "skeptic");
      if (schema === "review.schema.json") {
        path.push("whole");
        throw new AgentInvocationFailure(role, ["fixture"], [{ provider: "traex", model: "default", category: "output-limit", occurrences: 1 }]);
      }
      assert.equal(schema, "segment-review.schema.json");
      const packet = JSON.parse(prompt.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!);
      assert.deepEqual(packet.proposed_applicability.evidence, original.sources);
      if (legacy) assert.match(packet.previous_scope_review.details, /Check the date exception/);
      else assert.equal(packet.previous_scope_review, undefined);
      assert.equal(store.wikiPage(item.slug)!.applicability, undefined);
      path.push(packet.phase);
      const response = { segment: packet.segment, checked: packet.units.map((u: { key: string }) => u.key),
        verdict: "clear", summary: "Matched each condition to its source." };
      options?.validate?.(response);
      return response;
    }
  }
  const attempt = () => indexApplicability(new Store(config, { readOnly: false }),
    { runner: new Limited(config), pages: [item.slug], reportFailure: true });
  const first = await attempt();
  assert.equal(first.indexed, 0);
  assert.equal(first.deferred[0]?.reason, "review-unavailable");
  assert.deepEqual(store.wikiPage(item.slug), original);
  if (legacy) {
    const receipt = progressData(store, "applicability", item.slug) as Record<string, unknown>;
    delete receipt.reviewOutputLimited;
    receipt.batchReview = "Check the date exception in the original evidence.";
    receipt.error = "all configured Agent providers failed for role skeptic: traex/default: output limit exceeded";
    deferPage(store, "applicability", original, "review-unavailable", receipt);
  }
  const second = await attempt();
  assert.deepEqual(path, ["extractor", "whole", "segment", "coherence"]);
  assert.equal(second.indexed, 1);
  const written = store.wikiPage(item.slug)!;
  assert.deepEqual(written.applicability?.evidence, original.sources);
  assert.deepEqual(written.claims, original.claims);
  assert.equal(written.body, original.body);
});

test("a partial group verdict before an outage cannot be bypassed by resuming a draft", async () => {
  const rows = ["a", "b"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish(rows);
  const runner = new IndexRunner(config);
  const extract = runner.run.bind(runner);
  runner.run = async (...args) => {
    if (args[0] === "extractor") return extract(...args);
    assert.throws(() => args[3]!.validate!({ reviews: [
      { slug: "a", verdict: "dispute", reason: "Two dates", conflicts: ["Dates disagree"], unsupported_claims: [], required_actions: [] },
    ] }));
    throw new AgentBudgetExhausted("requests");
  };
  await assert.rejects(indexApplicability(store, { runner, limit: 2 }), AgentBudgetExhausted);
  for (const row of rows) {
    assert.equal(store.wikiPage(row.slug)?.applicability, undefined);
    assert.equal(Object.hasOwn(progressData(store, "applicability", row.slug) as object, "candidate"), false);
  }
});

test("a group draft never survives an individual rejection or changed evidence", async () => {
  const old = ["a", "b", "c"].map(slug => page(slug));
  for (const row of old) delete row.applicability;
  publish(old);
  const run = async (slug?: string) => {
    const runner = new IndexRunner(config);
    runner.rejectReview = true;
    const result = await indexApplicability(store, { runner, limit: 3, ...(slug ? { pages: [slug] } : {}) });
    assert.equal(result.indexed, 0);
    assert.equal(result.reason, "review-not-accepted");
    return runner.calls;
  };
  assert.deepEqual(await run(), ["extractor", "skeptic"]);
  assert.deepEqual(await run("a"), ["skeptic"]);
  assert.deepEqual(await run("a"), ["extractor", "skeptic"]);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET extracted_text=extracted_text || ' corrected' WHERE id=?").run(sourceId); }
  finally { db.close(); }
  assert.deepEqual(await run("b"), ["extractor", "skeptic"]);
  for (const row of old) assert.equal(store.wikiPage(row.slug)?.applicability, undefined);
});

test("backfill rejects intervening evidence changes before publishing",async()=>{
  const old=page("drift");
  delete old.applicability;
  const generation=publish([old]);
  class Drift extends IndexRunner {
    override async run(...args:Parameters<AgentRunner["run"]>) {
      const result=await super.run(...args);
      if(args[0]==="skeptic") {
        const db=store.connect();
        try {db.prepare("UPDATE sources SET extracted_text=extracted_text || ' changed' WHERE id=?").run(sourceId);} finally {db.close();}
      }
      return result;
    }
  }
  await assert.rejects(indexApplicability(store,{runner:new Drift(config)}),/generation changed/);
  assert.equal(store.getState("current_generation"),generation);
  assert.equal(store.wikiPage(old.slug)?.applicability,undefined);
  assert.equal(backlog(store,"applicability").size,1);
});

test("direct hit, rendered result, evidence opened and verified benefit have separate query denominators",()=>{
  publish([page("policy",{body:"InteractionKey91735"})]);
  const report=()=>knowledgeValueReport(store,30);
  const query=buildSearchContext(store,"InteractionKey91735",{record:true,frontend:"ui",cwd:repo});
  const id=query.trace_id!;
  assert.equal(report().usage.direct_hits,1);
  assert.equal(report().usage.shown,0);
  assert.equal(report().usage.unassessed,1);
  assert.throws(()=>recordInteraction(store,id,"render","","ts-cli"),/invalid/);
  assert.throws(()=>recordInteraction(store,id,"page","policy","ts-cli"),/frontend/);
  assert.throws(()=>recordInteraction(store,id,"source","absent","ui"),/not delivered/);
  assert.throws(()=>recordInteraction(store,id,"page","absent","ui"),/not delivered/);
  for(const [kind,target] of [["render",""],["page","policy"],["source",sourceId]] as const) {
    assert.equal(recordInteraction(store,id,kind,target,"ui").recorded,true);
    assert.equal(recordInteraction(store,id,kind,target,"ui").recorded,false);
  }
  assert.equal(report().usage.shown,1);
  assert.equal(report().usage.opened_page,1);
  assert.equal(report().usage.opened_source,1);
  assert.equal(report().usage.unassessed,1);
  store.recordFeedback(id,"useful","reviewed","ui");
  assert.equal(report().usage.unassessed,0);
  buildBrief(store,"CompletelyUnknown19374",{mode:"exact",includeSources:false,cwd:repo,record:true});
  assert.equal(report().usage.context_only,1);assert.equal(report().usage.direct_misses,1);
  assert.equal(report().query_count,2);
  publish([page("next-generation")]);
  assert.throws(()=>recordInteraction(store,id,"source",sourceId,"ui"),/更新/);
});

test("browser parameters, agent options, filtering and missing projects use the same explicit query contract",()=>{
  const requested = new URLSearchParams({q:"zword",project,environment:"test",version:"v3",limit:"1",mode:"exact",include_sources:"false"});
  const opts=queryOptions(queryParameters(requested));
  const fixture={body:"zword v3 production"};
  publish([page("match",{...fixture,applicability:applicability({environments:["test"]})}),
    page("wrong-scope",{...fixture,applicability:applicability({subjects:[{id:other,aliases:["other"]}],environments:["test"]})}),
    page("wrong-env",{...fixture,applicability:applicability({environments:["production"]})})]);
  for (const query of [buildSearchContext(store,"zword",opts),buildBrief(store,"zword",opts)]) {
    assert.deepEqual(query.task_context.entries.map(row=>row.slug),["match"]);
    assert.deepEqual(("pages" in query?query.pages:query.facts).map(row=>row.slug),["match"]);
    assert.deepEqual("sources" in query?query.sources:query.raw_sources,[]);
  }
  assert.throws(()=>queryOptions({query:"test",filters:{random:"wrong"}}),/invalid search filters/);
  assert.throws(()=>queryOptions({query:"test",subjects:Array(33).fill("target")}),/invalid query subjects/);
  assert.throws(()=>queryOptions({query:"test",context_offset:1}),/context ID/);
  assert.throws(()=>queryOptions({query:"test",mode:"invented"}),/unsupported/);
  assert.throws(()=>queryParameters(new URLSearchParams("q=a&status=verified&status=disputed")),/duplicate/);
});

test("normalized mentions keep Unicode case, punctuation and identifier boundaries", () => {
  for (const raw of ["finalς","finalσ","ſales","sales","Ｋ８Ｓ","项目","ops.dev","a+b","(x)","💻"]) {
    const name = normalizedName(raw);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(^|[^a-z0-9._-])${escaped}($|[^a-z0-9._-])`, "iu");
    for (const input of ["finalς，finalσ","sales!","ſales，Ｋ８Ｓ","项目，ops.dev / (x)", "a+b…💻", "my-sales.1","foo_ops.dev","🚀，继续", "x"+name+"。"+name]) {
      const query = normalizedName(input);
      assert.equal(mentionedLiteral(name, query), pattern.test(query), name + " / " + query);
    }
  }
});

test("standalone scope, brief and search respect explicit project and boundary of legacy environment", () => {
  const fixture = { validity_scope: "catalog", applicability: applicability() };
  publish([page("prod-real", {...fixture, body:"TokenBoundary 目标 PROD。"}),
    page("prod-suffix",{...fixture, body:"TokenBoundary pre-prod nonprod production prod2"}),
    page("unrelated-project", {...fixture, body:"TokenBoundary PROD", applicability: applicability({subjects:[{id:other,aliases:["other"]}]})})]);
  const options = { filters: { project: "目录服务", environment: "prod" }, cwd: root };
  const expected = taskContext(store, "TokenBoundary", options);
  assert.deepEqual(slugs(expected), ["prod-real"]);
  for (const result of [buildBrief(store,"TokenBoundary",options),buildSearchContext(store,"TokenBoundary",options)]) {
    assert.equal(result.task_context.id, expected.id);
    assert.deepEqual(result.task_context.entries.map(e=>e.slug), ["prod-real"]);
    assert.deepEqual(("facts" in result ? result.facts : result.pages).map(e=>e.slug),["prod-real"]);
  }
});

test("project filters resolve a unique alias across pages, dependencies and evidence within the selected snapshot", () => {
  const token = "AliasSnapshotMatrix";
  const subject = (id: string, names: string[]) => [{ id, aliases: names }];
  const legacy = page("alias-legacy", {body:token, validity_scope:"目录系统 旧资料"});
  delete legacy.applicability;
  publish([
    page("alias-entry", {body:token, applicability:applicability({subjects:subject(project, ["目录系统", "Catalog API"]), requires:["alias-step"]})}),
    page("alias-step", {body:token, applicability:applicability({subjects:subject(project, []), required:false})}),
    page("alias-required", {body:token, applicability:applicability({subjects:subject(project, ["其它别名"])})}),
    page("alias-other", {body:token, applicability:applicability({subjects:subject(other, ["other"])})}),
    legacy,
  ]);
  assert.ok(store.contextDirectory());
  for (const input of ["目录系统","ＣＡＴＡＬＯＧ   api", project]) {
    const filters={project:input};
    const options={filters,cwd:root};
    const expected=["alias-entry","alias-required","alias-step",...(input==="目录系统"?["alias-legacy"]:[])].sort();
    const direct=taskContext(store,token,options);
    assert.deepEqual(slugs(direct).sort(),expected);
    assert.ok(!direct.gaps.some(g=>g.kind==="filtered_required_context" && g.pages.includes("alias-step")));
    assert.deepEqual([...store.matchingPageSlugs(filters)].sort(),expected);
    for(const result of [buildBrief(store,token,options),buildSearchContext(store,token,options)]) {
      assert.deepEqual(result.filters,filters);
      assert.deepEqual(result.task_context.entries.map(r=>r.slug).sort(),expected);
      assert.deepEqual(("pages" in result?result.pages:result.facts).map(r=>r.slug).sort(),expected);
      assert.equal(result.task_context.id,direct.id);
    }
  }
});

test("project filters reject ambiguous aliases, protect exact IDs and apply inherited exclusions", () => {
  const token="AliasExclusionMatrix";
  const subject = (id: string, ...aliases: string[]) => [{id,aliases}];
  publish([
    page("same-a",{body:token,applicability:applicability({subjects:subject(project,"同名"),excluded_subjects:[bff]})}),
    page("same-b",{body:token,applicability:applicability({subjects:subject(other,"同名",project)})}),
    page("same-component",{body:token,applicability:applicability({subjects:subject(bff,"子服务")})}),
    page("same-parent",{body:token,applicability:applicability({subjects:subject(project)})}),
  ]);
  for(const subjects of [[],[project]]) {
    const result=buildSearchContext(store,token,{filters:{project:"同名"},subjects,record:true});
    assert.deepEqual(result.task_context.project_choices?.sort(),[project,other].sort());
    assert.match(result.markdown,/Ambiguous project/);
    assert.ok(result.task_context.gaps.some(g=>g.kind==="ambiguous_subject" && g.detail.includes(project) && g.detail.includes(other)));
    assert.equal(result.task_context.entry_count,0);
    assert.deepEqual(result.pages,[]);
    assert.deepEqual(result.sources,[]);
  }
  const single=search(store,token,{filters:{project:"同名"},record:true});
  assert.deepEqual(single.project_choices?.sort(),[project,other].sort());
  const report=knowledgeValueReport(store);
  assert.equal(report.usage.project_choices,3);
  assert.equal(report.usage.direct_hits,0);
  assert.equal(report.usage.direct_misses,0);
  assert.equal(report.no_result_count,0);
  assert.deepEqual(report.recent_misses,[]);
  assert.ok(report.recent_traces.every(t=>!t.no_result));
  for(const [name, expected] of [[project,["same-a","same-component","same-parent"]],["子服务",["same-component","same-parent"]]] as const) {
    const filters={project:name,environment:"stage"};
    assert.deepEqual(slugs(taskContext(store,token,{filters})),[]);
    for(const result of [buildBrief(store,token,{filters:{project:name}}),buildSearchContext(store,token,{filters:{project:name}})]) {
      assert.deepEqual(result.task_context.entries.map(r=>r.slug).sort(),expected);
      assert.deepEqual(("pages" in result?result.pages:result.facts).map(r=>r.slug).sort(),expected);
    }
  }
});

test("project filters stay scoped across directory changes, reused aliases and damaged indices", () => {
  const token = "GenerationAliasTest";
  const record = (slug:string,id:string,names:string[]) => page(slug, {
    body: token + " v3 prod", applicability: applicability({ subjects:[{id,aliases:names}], environments:["stage"] }),
  });
  publish([record("entry-a",project,["原名"]),record("step-a",project,[]),record("entry-b",other,[])]);
  const options={filters:{project:"原名",environment:"stage",version:"v3"},cwd:root};
  const first=buildBrief(store,token,options);
  assert.equal(first.task_context.entry_count,2);
  assert.deepEqual(first.facts.map(row=>row.slug).sort(),["entry-a","step-a"]);
  assert.deepEqual(search(store,token,{filters:{...options.filters,environment:"prod"}}).pages,[]);
  const db=store.connect();
  try { db.prepare("UPDATE context_directory SET digest='mismatch'").run(); }
  finally { db.close(); }
  assert.equal(store.contextDirectory(),null);
  const fallback=buildBrief(store,token,options);
  assert.equal(fallback.task_context.id,first.task_context.id);
  assert.deepEqual(fallback.facts,first.facts);
  publish([record("new-entry-b",other,["原名"])]);
  assert.throws(()=>buildBrief(store,token,{...options,contextId:first.task_context.id}),/context changed/);
  const later=buildBrief(store,token,options);
  assert.deepEqual(later.facts,[]);
  assert.deepEqual(later.task_context.project_choices?.sort(),[project,other].sort());
  assert.deepEqual([...store.matchingPageSlugs(options.filters)],[]);
  assert.deepEqual([...store.matchingPageSlugs({...options.filters,project})].sort(),["entry-a","step-a"]);
});

test("project filters share checkout identity with the context while unrelated names stay outside", () => {
  const token="CheckoutAliasTest";
  publish([page("local-only",{body:token,applicability:applicability({subjects:[{id:project,aliases:[]}]})}),
    page("elsewhere",{body:token,applicability:applicability({subjects:[{id:other,aliases:[]}]})})]);
  const filters={project:"checkout"};
  store.readSnapshot(view=>{
    for(const cwd of [repo,root,repo]) {
      const result=buildSearchContext(view,token,{filters,cwd});
      const expected=cwd===repo?["local-only"]:[];
      assert.deepEqual(result.pages.map(p=>p.slug),expected);
      assert.deepEqual(result.task_context.entries.map(p=>p.slug),expected);
      assert.deepEqual([...view.matchingPageSlugs(filters,false,cwd)],expected);
    }
  });
});

test("applicability review sees late field evidence and retains all original locators sharing it",async()=>{
  const legacy=page("late-field");
  delete legacy.applicability;
  const db=store.connect();
  const tail="This source explicitly excludes production.";
  const text="An older note. ".repeat(700)+tail;
  try {db.prepare("UPDATE sources SET extracted_text=? WHERE id=?").run(text,sourceId);} finally {db.close();}
  legacy.claims[0]!.evidence=[{source_id:sourceId,locator:"last_assistant_message"}];
  publish([legacy]);
  let calls=0;
  class FieldRunner extends IndexRunner {
    override async run(...args:Parameters<AgentRunner["run"]>) {
      const prompt=args[1];
      assert.equal(prompt.split(tail).length,2);
      assert.ok(prompt.includes("last_assistant_message"));
      assert.ok(prompt.includes("fixture:explicit-decision"));
      assert.ok(prompt.includes("additional_references"));
      calls++;
      return super.run(...args);
    }
  }
  const before=store.wikiPage(legacy.slug)!;
  const result=await indexApplicability(store,{runner:new FieldRunner(config),pages:[legacy.slug],cwd:repo});
  assert.equal(result.indexed,1);
  assert.equal(calls,2);
  const after=store.wikiPage(legacy.slug)!;
  assert.deepEqual(after.claims,before.claims);
  assert.deepEqual(after.sources,before.sources);
});

test("pending code checks retain matches and prerequisites without granting authority", () => {
  publish([page("manual"), page("mixed")]);
  const db = store.connect();
  try {
    db.exec(`INSERT INTO claim_freshness(claim_id,status,checked_at)
      SELECT id,'fresh','now' FROM claims WHERE page_slug='mixed';
      INSERT INTO claims VALUES('pending','mixed','other','verified',1,'[]','g','now',NULL);
      INSERT INTO claim_freshness(claim_id,status,checked_at) VALUES('pending','unknown','now');`);
    const brief = buildBrief(store, "Record", { cwd: repo });
    assert.ok(brief.task_context.entries.some(entry => entry.slug === "mixed" && entry.freshness_requires_review));
    assert.ok(brief.task_context.gaps.some(gap => gap.kind === "unverified_required_context" && gap.pages.includes("mixed")));
    assert.deepEqual(brief.facts.map(page => page.slug), ["manual"]);
    assert.ok(brief.cautions.some(page => page.slug === "mixed" && page.freshness_requires_review));
    for (const record of [store.currentPages().get("mixed"), store.pageRecordsBySlugs(["mixed"]).get("mixed"),
      search(store, "mixed", { record: false }).pages.find(page => page.slug === "mixed")]) {
      assert.equal(record?.freshness, "unknown");
      assert.equal(record?.freshness_requires_review, true);
    }
    db.exec("UPDATE claim_freshness SET status='stale' WHERE claim_id='pending'");
    assert.equal(store.currentPages().get("mixed")?.freshness, "stale");
    db.exec("UPDATE claims SET superseded_at='then' WHERE id='pending'");
    assert.equal(store.currentPages().get("mixed")?.freshness, "fresh");
    assert.throws(() => buildBrief(store, "Record", { cwd: repo, contextId: brief.task_context.id }), /context changed/);
  } finally { db.close(); }
});

test("reusing a claim ID cannot reuse a provisional citation's check during publication", () => {
  const db = store.connect();
  try {
    const hash = String(db.prepare("SELECT content_hash FROM sources WHERE id=?").get(sourceId)?.content_hash);
    const cite = (char: string) => {
      const id = "obs-" + char.repeat(24);
      db.prepare(`INSERT INTO source_observations
        (id,source_id,origin_id,original_uri,observed_at,repository,repo_path,path_state,content_hash)
        VALUES(?,?,?,'local','now','repo','path','clean',?)`).run(id, sourceId, id, hash);
      const locator = `repo=repo branch=detached commit=unknown dirty=false path=path observation=${id} state=clean sha256=${hash}; locator=path:1`;
      const ref = { source_id: sourceId, observation_id: id, locator };
      return page("revision", { status: "provisional", applicability: applicability({ evidence: [ref] }),
        sources: [ref], claims: [{ text: "Review this code", confidence: 0.7, status: "provisional", evidence: [ref] }] });
    };
    const record = cite("a");
    publish([record]);
    assert.equal(store.currentPages().get("revision")?.freshness_requires_review, true);
    db.exec("UPDATE claim_freshness SET status='fresh'");
    publish([{ ...record, summary: "Revised wording only" }]);
    assert.equal(store.currentPages().get("revision")?.freshness, "fresh");
    publish([cite("b")]);
    assert.equal(store.currentPages().get("revision")?.freshness_requires_review, true);
    assert.equal(db.prepare("SELECT count(*) n FROM claim_freshness").get()?.n, 1);
  } finally { db.close(); }
});

test("workspace relative paths keep literal internal spaces through both subject contracts", async () => {
  const { validateWithSchema } = await import("../src/validation.js");
  const scope = workspaceSubject(config).id;
  const names = ["Field Notes", "Field%20Notes", "庭院  草稿"];
  const ids: string[] = [];
  for (const name of names) {
    const checkout = join(root, name);
    mkdirSync(checkout);
    git(checkout, "init", "-b", "main");
    const subject = contextIdentity(config, checkout)!.id;
    assert.equal(subject, `${scope}#${name}`);
    ids.push(subject);
    const app = applicability({ subjects: [{ id: subject, aliases: [] }] });
    const p = page(`record-${ids.length}`, { applicability: app });
    validateProposal(config, store, { decision: "publish", reason: "reuse checkout identity", risk: "low", issues: [], pages: [p] });
    validateWithSchema(config, { pages: [{ slug: p.slug, content_hash: "abc", applicability: app }], unresolved: [] }, "applicability.schema.json");
    publish([p]);
  }
  for (const [index, name] of names.entries()) {
    assert.deepEqual(slugs(taskContext(store, "inspect", { cwd: join(root, name) })), [`record-${index + 1}`]);
  }
  assert.equal(new Set(ids).size, names.length);
});

test("workspace relative paths reject empty, ambiguous and nonprinting components", async () => {
  const { validateWithSchema } = await import("../src/validation.js");
  const scope = workspaceSubject(config).id;
  for (const id of [`${scope}#`, `${scope}# spaced`, `${scope}#spaced `, `${scope}#left\nright`,
    `${scope}#left\tright`, `${scope}#left\u0001right`, "workspace:bad value#ok", "topic:a b", "repo:bad host/path", "repo:example.org/pa th"]) {
    const app = applicability({ subjects: [{ id, aliases: [] }] });
    const item = page("invalid-subject", { applicability: app });
    assert.throws(() => validateProposal(config, store, { decision: "publish", reason: "invalid", risk: "low", issues: [], pages: [item] }), /pattern/);
    assert.throws(() => validateWithSchema(config, { pages: [{ slug: item.slug, content_hash: "abc", applicability: app }], unresolved: [] }, "applicability.schema.json"), /pattern/);
  }
});

test("repository fields bind legacy root names exactly and refuse other captured identities", async () => {
  const { bindRepositoryEvidence } = await import("../src/normalization.js");
  const db = store.connect();
  try {
    const hash = String(db.prepare("SELECT content_hash FROM sources WHERE id=?").get(sourceId)?.content_hash);
    for (const [index, name] of ["plain.repo-1", "Field Notes", "旧稿", "Field%20Notes", "word; branch=main", "10%_slope"].entries()) {
      const id = "obs-" + String(index).repeat(24);
      db.prepare(`INSERT INTO source_observations
        (id,source_id,origin_id,original_uri,observed_at,repository,repo_path,path_state,content_hash)
        VALUES(?,?,?,'local','now',?,?,'clean',?)`).run(id, sourceId, id, name, "参考/day one.md", hash);
      const ref = { source_id: sourceId, observation_id: id, locator: "paragraph 2" };
      const p = page("record", { applicability: applicability({ evidence: [ref] }), sources: [ref],
        claims: [{ text: "Check the recorded path", status: "verified", confidence: 0.9, evidence: [ref] }] });
      const proposal = bindRepositoryEvidence(store, { decision: "publish", risk: "low", reason: "record", issues: [], pages: [p] });
      const locator = proposal.pages[0]!.sources[0]!.locator;
      assert.ok(locator.startsWith(`repo=${encodeURIComponent(name)} branch=detached commit=unknown dirty=false `), locator);
      assert.ok(locator.includes("path=%E5%8F%82%E8%80%83/day%20one.md "));
      assert.deepEqual(proposal.pages[0]!.claims[0]!.evidence, proposal.pages[0]!.sources);
      assert.deepEqual(proposal.pages[0]!.applicability!.evidence, proposal.pages[0]!.sources);
      validateProposal(config, store, proposal);
      assert.deepEqual(bindRepositoryEvidence(store, proposal), proposal);
      const malformedPath = structuredClone(proposal);
      const altered = malformedPath.pages[0]!.sources[0]!;
      altered.locator = locator.replace(/path=\S+/, "path=%GG");
      assert.throws(() => validateProposal(config, store, malformedPath), /repository locator differs.*path/);
      for (const replacement of ["repo=other", "repo=%ZZ", "repo=field%2fnotes", "repo=%70lain.repo-1",
        "repo=plain.repo-1 branch=main", "repo=Field Notes"]) {
        const bad = structuredClone(proposal);
        const target = bad.pages[0]!;
        const changed = { ...ref, locator: locator.replace(/^repo=\S+/, replacement) };
        target.sources = target.claims[0]!.evidence = target.applicability!.evidence = [changed];
        assert.throws(() => validateProposal(config, store, bad), /canonical capture observation binding|repository locator differs/);
      }
    }
  } finally { db.close(); }
});

test("a focused Git task gets global rules and explicit dependencies without a sibling checkout's instructions or action aliases", () => {
  const ws = workspaceSubject(config).id, local = `${ws}#local-garden`;
  const rule = (slug: string, id: string, extra: Partial<KnowledgeApplicability> = {}) =>
    page(slug, { applicability: applicability({ subjects: [{ id, aliases: [] }], ...extra }) });
  publish([
    rule("shared", ws), rule("target", project, { requires: ["linked-rule"], actions: [{ id: "ship", aliases: ["operate"] }] }),
    rule("linked-rule", local, { required: false }),
    rule("sibling", local, { actions: [{ id: "water", aliases: ["operate"] }] }),
    rule("same-prefix", project + "s"),
  ]);
  const check = () => {
    for (const options of [{ cwd: repo }, { cwd: root, subjects: [project] }]) {
      const result = taskContext(store, "inspect", { ...options, actions: ["operate"] });
      assert.deepEqual(slugs(result), ["target", "linked-rule", "shared"]);
      assert.deepEqual(result.actions, ["ship"]);
      assert.ok(!result.gaps.some(gap => gap.kind === "ambiguous_action"));
      assert.deepEqual(result.entries[1]!.required_by, ["target"]);
    }
    assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: root }))), new Set(["shared", "sibling"]));
    assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: repo, subjects: [ws] }))), new Set(["shared", "sibling"]));
    assert.ok(slugs(taskContext(store, "inspect", { cwd: repo, subjects: [project, local] })).includes("sibling"));
  };
  check();
  const db = store.connect();
  try { db.exec("DELETE FROM context_directory"); } finally { db.close(); }
  assert.equal(store.contextDirectory(), null);
  check();
});

test("workspace rules honor repository component exclusions and keep other requested components", () => {
  const ws = workspaceSubject(config).id, ui = `${project}#ui`;
  const inside = join(repo, "servers/bff/entry"), adjacent = join(repo, "servers/bff-test");
  mkdirSync(inside, { recursive: true });
  mkdirSync(adjacent, { recursive: true });
  publish([
    page("anywhere", { applicability: applicability({ subjects: [{ id: ws, aliases: [] }] }) }),
    page("except-api", { applicability: applicability({ subjects: [{ id: ws, aliases: [] }], excluded_subjects: [bff] }) }),
    page("component", { applicability: applicability({ subjects: [{ id: bff, aliases: [] }] }) }),
    page("consumer", { applicability: applicability({ subjects: [{ id: bff, aliases: [] }], requires: ["except-api"] }) }),
    page("frontend", { applicability: applicability({ subjects: [{ id: ui, aliases: [] }] }) }),
    page("neighbor", { applicability: applicability({ subjects: [{ id: bff + "-test", aliases: [] }] }) }),
  ]);
  const here = taskContext(store, "inspect", { cwd: inside });
  assert.deepEqual(new Set(slugs(here)), new Set(["component", "consumer", "anywhere"]));
  assert.ok(here.gaps.some(x => x.kind === "excluded_dependency" && x.pages.includes("except-api")));
  assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: adjacent }))), new Set(["anywhere", "except-api", "neighbor"]));
  const both = taskContext(store, "inspect", { cwd: repo, subjects: [bff, ui] });
  assert.deepEqual(new Set(slugs(both)), new Set(["anywhere", "except-api", "component", "consumer", "frontend"]));
  assert.ok(!both.gaps.some(x => x.kind === "excluded_dependency"));
  assert.ok(slugs(taskContext(store, "inspect", { cwd: repo })).includes("component"));
});

test("an unpublished checkout recognizes indexed slash components and excludes their siblings on full path segments", () => {
  const local = join(root, "Local Notes"), closed = join(local, "closed/inner"), neighbor = join(local, "closed-extra");
  mkdirSync(closed, { recursive: true });
  mkdirSync(neighbor);
  git(local, "init", "-b", "main");
  const id = contextIdentity(config, local)!.id;
  const rule = (slug: string, name: string, excluded_subjects: string[] = []) =>
    page(slug, { applicability: applicability({ subjects: [{ id: name, aliases: [] }], excluded_subjects }) });
  publish([
    rule("all", workspaceSubject(config).id), rule("except", id, [id + "/closed"]),
    rule("only-closed", id + "/closed"), rule("prefix-neighbor", id + "/closed-extra"),
  ]);
  assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: closed }))), new Set(["all", "only-closed"]));
  assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: neighbor }))), new Set(["all", "except", "prefix-neighbor"]));
  assert.deepEqual(new Set(slugs(taskContext(store, "inspect", { cwd: local }))), new Set(["all", "except", "only-closed", "prefix-neighbor"]));
});

test("target and operation aliases rank the current procedure and flag history without losing prerequisites", () => {
  const actions = [{ id: "ship", aliases: ["deploy", "发版"] }];
  const common = { title: "Deployment sequence", body: "Deployment sequence", summary: "Deployment sequence" };
  publish([
    page("before", { ...common, title: "Deployment sequence deploy", applicability: applicability({ actions }) }),
    page("current", { title: "Ship guide", applicability: applicability({ actions, supersedes: ["before"], requires: ["seal"] }) }),
    page("seal", { applicability: applicability({ required: false }) }),
    page("neighbor", { ...common, applicability: applicability({ subjects: [{ id: other, aliases: ["neighbor"] }], actions }) }),
  ]);
  const options = { cwd: root, subjects: [project], actions: ["ship"], structured: true, compact: true };
  const answer = buildBrief(store, "Deployment sequence", options);
  assert.equal(answer.facts[0]?.slug, "current");
  assert.ok(answer.task_context.entries.some(x => x.slug === "seal"));
  assert.deepEqual(answer.cautions.find(x => x.slug === "before")?.review, { kind: "superseded", related: ["current"] });
  assert.deepEqual(answer.cautions.find(x => x.slug === "neighbor")?.review, { kind: "other_scope" });
  assert.equal(buildSearchContext(store, "目录服务如何发版", { cwd: root }).pages[0]?.slug, "current");
  const wire = queryOutput(answer, true);
  assert.ok(JSON.stringify(wire).length < JSON.stringify(answer).length);
  assert.ok(JSON.stringify(wire).startsWith('{"trace_id":'));
  assert.throws(() => buildBrief(store, answer.query, { ...options, cwd: repo, contextId: answer.task_context.id }), /context changed/);
});

test("optional current results flag old findings without carrying a replacement from another scope", () => {
  const optional = { required: false };
  const titles = { title: "Amber chalk findings", summary: "Chalk findings" };
  publish([
    page("early", { ...titles, applicability: applicability(optional) }),
    page("late", { ...titles, title: titles.title + " 2026", applicability: applicability({ ...optional, supersedes: ["early"] }) }),
    page("different", { ...titles, title: titles.title + " offsite", applicability: applicability({ ...optional, supersedes: ["late"], subjects: [{ id: other, aliases: [] }] }) }),
  ]);
  const answer = buildBrief(store, titles.title, { cwd: root, subjects: [project] });
  assert.deepEqual(answer.facts.map(p => p.slug), ["late"]);
  assert.deepEqual(answer.cautions.find(p => p.slug === "early")?.review, { kind: "superseded", related: ["late"] });
  assert.deepEqual(answer.cautions.find(p => p.slug === "different")?.review, { kind: "other_scope" });
  assert.equal(buildSearchContext(store, titles.title, { cwd: root, subjects: [project], limit: 1 }).pages[0]?.slug, "late");
});

test("a literal title never overrides an explicit exclusion or displaces required context", () => {
  const name = "Amber handover";
  publish([
    page("excluded", { title: name, applicability: applicability({ excluded_actions: ["ship"] }) }),
    page("component", { title: "Amber notes", aliases: [name], applicability: applicability({ excluded_subjects: [bff] }) }),
    page("ship", { title: "Amber handover instructions", applicability: applicability({
      actions: [{ id: "ship", aliases: ["deploy"] }], requires: ["permit"],
    }) }),
    page("permit", { applicability: applicability({ required: false }) }),
  ]);
  const options = { cwd: repo, subjects: [bff], actions: ["ship"] };
  const brief = buildBrief(store, name, options);
  for (const slug of ["excluded", "component"]) {
    assert.deepEqual(brief.cautions.find(p => p.slug === slug)?.review, { kind: "other_scope" });
    assert.ok(!brief.facts.some(p => p.slug === slug));
  }
  const result = buildSearchContext(store, name, { ...options, limit: 1 });
  assert.equal(result.pages[0]?.slug, "ship");
  assert.ok(result.task_context.entries.some(entry => entry.slug === "permit"));
});

test("a correction warns across sessions, stays scoped to its accepted revision and preserves original evidence", () => {
  const original = publish([page("water", { title: "Orchid watering", summary: "Water on Monday." }), page("other-task")]);
  const old = store.wikiPage("water")!;
  const query = () => buildBrief(new Store(config), "Orchid watering", { cwd: repo, record: false });
  const prior = query();
  assert.equal(prior.facts[0]?.slug, "water");
  assert.throws(() => proposeCorrection(store, "water", "Change day", "stale"), /更新/);
  assert.throws(() => proposeCorrection(store, "water", "Change day", old.content_hash, 4), /claim/);
  const receipt = proposeCorrection(store, "water", "Starting in April water on Tuesday.", old.content_hash, 1);
  assert.equal(receipt.inserted, true);
  assert.equal(proposeCorrection(store, "water", "Starting in April water on Tuesday.", old.content_hash, 1).inserted, false);
  const pending = query();
  assert.notEqual(prior.task_context.id, pending.task_context.id);
  assert.equal(pending.facts.some(p => p.slug === "water"), false);
  assert.deepEqual(pending.cautions.find(p => p.slug === "water")?.review, { kind: "pending_correction", claim: 1 });
  assert.ok(pending.task_context.entries.some(e => e.slug === "other-task" && !e.review));
  assert.match(pending.markdown, /pending_correction/);
  assert.equal(store.wikiPage("water")?.summary, old.summary);
  const nextEvidence = { source_id: receipt.source_id, locator: "fixture:corrected-day" };
  publish([page("water", { title: old.title, summary: "Water on Tuesday from April.", sources: [...old.sources, nextEvidence],
    claims: [...old.claims, { text: "Water on Tuesday from April.", status: "verified", confidence: 0.9, evidence: [nextEvidence] }] })]);
  store.finishItems("sources", [receipt.source_id]);
  assert.equal(query().facts[0]?.summary, "Water on Tuesday from April.");
  const current = readerPage(store, "water")!;
  assert.deepEqual(current.claims[0]?.revised_by, [2]);
  assert.equal(current.claims[1]?.revised_by, undefined);
  assert.deepEqual(store.wikiPage("water")!.claims[0], old.claims[0]);
  assert.equal(store.pagesForGeneration(original).get("water")?.summary, "Water on Monday.");
  assert.equal(store.stats().query_log, 0);
});

test("a validated prompt warns before and after spool import only for the same delivered session", () => {
  publish([page("ink", { title: "Ink drying" })]);
  const registry = join(root, "instances.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [{ active: true, instance_id: "fixture", workspace_root: root, brain_home: config._brain_home }] }), { mode: 0o600 });
  const id = store.recordQuery({ frontend: "ts-cli", sessionId: "same", agent: "codex", query: "Ink drying", mode: "brief", cwd: root, filters: {},
    resultSlugs: ["ink"], sourceIds: [], durationMs: 1, taskContext: { receipt_version: 2, shown_pages: ["ink"], delivery_scope: "output" } });
  const send = (session_id: string) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "hook", "--agent", "codex", "--event", "UserPromptSubmit"], {
      cwd: root, input: JSON.stringify({ cwd: root, session_id, prompt: "Correction: use archival ink only" }),
      encoding: "utf8", env: { ...process.env, HOME: root, BUSINESS_WIKI_OSS_REGISTRY: registry, BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "0" },
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const read = () => buildSearchContext(new Store(config), "Ink drying", { cwd: root }).pages[0]?.review;
  send("another"); assert.equal(read(), undefined);
  send("same"); assert.deepEqual(read(), { kind: "pending_correction", possible: true });
  assert.equal(importEventSpool(config, store).inserted, 2);
  assert.deepEqual(read(), { kind: "pending_correction", possible: true });
  assert.equal(knowledgeValueReport(store, 1).recent_corrections[0]?.query_id, id);
  assert.equal(store.stats().query_log, 1);
});

test("repeat misses learn from original evidence, need a later outcome, and reopen when support disappears", async () => {
  const ask = (query: string, cwd = repo) => buildSearchContext(store, query,
    { record: true, structured: true, cwd, includeSources: false, subjects: [project] });
  const first = "When does QuartzSignal trigger?";
  const again = "QuartzSignal 什么时候触发？";
  const report = () => knowledgeValueReport(store).learning;
  ask(first);
  ask(first, root);
  ask("QuartzSignal fields");
  ask("QuartzSignal latest version");
  ask("QuartzSignal latest version");
  assert.equal(report().groups, 0);
  buildSearchContext(store, again, { record: true, structured: true, cwd: repo, includeSources: false,
    subjects: [project], limit: 5, maxChars: 6000 });
  assert.equal(report().groups, 1);
  assert.equal(report().items[0]?.occurrences, 2);
  assert.equal(report().items[0]?.status, "waiting");
  const fact = "QuartzSignal triggers after the second green pulse.";
  const { source_id } = await addText(config, store, fact, "Sensor observation", "operation-record");
  const evidence = { source_id, locator: "chars:0-" + fact.length };
  const hints = learningFocus(store, store.evidenceRecords([source_id]));
  assert.deepEqual(hints, [{ anchors: ["quartzsignal"], facts: ["trigger"] }]);
  assert.deepEqual(learningFocus(store, store.evidenceRecords([sourceId])), []);
  store.finishItems("sources", [source_id]);
  const claim = { text: fact, status: "verified" as const, confidence: 0.92, evidence: [evidence] };
  publish([page("sensor", { title: "QuartzSignal trigger", summary: fact, body: fact,
    claims: [claim], sources: [evidence], applicability: applicability({ evidence: [evidence] }) })]);
  const after = report();
  assert.equal(after.checked, 2);
  assert.equal(after.items[0]?.status, "needs_verification");
  assert.equal(after.items[0]?.source_id, source_id);
  assert.deepEqual(report(), after);
  assert.equal(store.stats().query_log, 6);
  const follow = ask(first);
  store.recordFeedback(follow.trace_id!, "useful");
  assert.equal(report().verified, 1);
  assert.deepEqual(learningFocus(store, store.evidenceRecords([source_id])), []);
  const db = store.connect();
  try { db.prepare("UPDATE sources SET status='quarantined' WHERE id=?").run(source_id); }
  finally { db.close(); }
  assert.equal(report().items[0]?.status, "waiting");
  assert.deepEqual(learningFocus(store, store.evidenceRecords([source_id])), hints);
  store.finishItems("sources", [source_id]);
  assert.equal(report().verified, 1);
  store.recordFeedback(ask(again).trace_id!, "misled");
  assert.equal(report().verified, 0);
  assert.equal(report().items[0]?.reasons.includes("misled"), true);
});

test("comparison counts original passages once, separates conditions and shows verified prerequisites before disputed causes", async () => {
  const common = "Check the relay before replacing the AmberSignal receiver.";
  const incident = async (slug: string, text: string, note: string, attributes: Partial<KnowledgeApplicability>, kind = "operation-record") => {
    const { source_id } = await addText(config, store, note + "\n" + text, "Observation " + slug, kind);
    store.finishItems("sources", [source_id]);
    const evidence = [{ source_id, locator: "chars:" + (note.length + 1) + "-" + (note.length + 1 + text.length) }];
    return page(slug, { title: "AmberSignal " + slug, body: text, summary: text, sources: evidence,
      claims: [{ text, evidence, status: "verified", confidence: 0.94 }],
      applicability: applicability({ evidence, conditions: ["under load"], ...attributes }) });
  };
  const prior = await incident("relay-test", "AmberSignal must be isolated before testing.", "manual", {});
  const one = await incident("west", common, "West depot lost power", { requires: ["relay-test"] });
  const two = await incident("east", common, "East depot fuse failed", { requires: ["relay-test"] });
  const copy = await incident("repost", common, "West depot lost power", {});
  const derived = await incident("summary", common, "Notes from both reports", {}, "summary");
  const cold = await incident("cold", common, "Ice test", { conditions: ["cold start"] });
  const otherTitle = await incident("fiction", common, "A different story", { subjects: [{ id: other, aliases: [] }] });
  const exception = await incident("counter", "AmberSignal was offline despite a working relay.", "inspection", { conflicts: ["cause"] });
  const hypothesis = await incident("cause", "AmberSignal is always offline when a relay fails.", "claim", { conflicts: ["counter"] });
  publish([prior, one, two, copy, derived, cold, otherTitle, exception, hypothesis]);
  const result = buildSearchContext(store, "Compare AmberSignal cases", { cwd: repo, subjects: [project], limit: 20, includeSources: false });
  const comparison = result.comparison!;
  assert.equal(comparison.causality, "not_inferred");
  assert.equal(comparison.observations.find(o => o.text === common && o.conditions.includes("under load"))?.cases.length, 2);
  assert.equal(comparison.observations.find(o => o.conditions.includes("cold start"))?.cases.length, 1);
  assert.equal(comparison.observations.find(o => o.text === exception.summary)?.state, "check");
  assert.equal(comparison.check_first[0], "relay-test");
  assert.ok(comparison.relations.some(r => r.kind === "conflicts" && r.to === "counter"));
  assert.ok(result.task_context.entries.some(r => r.slug === "counter" && (r.review as {kind:string})?.kind === "conflict"));
  assert.ok(!JSON.stringify(comparison).includes("fiction"));
  assert.match(result.markdown, /do not prove cause/);
  const filtered = buildBrief(store, "AmberSignal 对比", { cwd: repo, filters: { scope: "personal" } });
  assert.equal(filtered.comparison, undefined);
});

test("evidence waits skip unchanged inputs, retain debt and resume on a cited change without starving rotation", () => {
  const rows = ["a-ordinary", "b-dependency", "c-misleading", "d-finished"].map(slug => page(slug));
  for (const row of rows) delete row.applicability;
  publish([...rows, page("root", { applicability: applicability({ requires: ["b-dependency"] }) })]);
  const selection = () => indexSchedule(new Store(config), { preview: true, limit: 1 }).selected[0]?.slug;
  assert.equal(selection(), "b-dependency");
  const trace = store.recordQuery({ query: "rule", resultSlugs: ["c-misleading"], sourceIds: [],
    durationMs: 1, mode: "auto", filters: {}, taskContext: { legacy_candidates: [], shown_pages: ["c-misleading"] } });
  store.recordFeedback(trace, "misled");
  assert.equal(selection(), "c-misleading");
  const turn = indexSchedule(store, { limit: 1 });
  deferPage(store, "applicability", store.wikiPage("c-misleading")!, "needs-evidence", { finding: "Missing a date" }, 21600);
  turn.finish(["c-misleading"], false, false);
  assert.equal(selection(), "a-ordinary");
  const db = store.connect();
  try {
    db.prepare("UPDATE maintenance_progress SET updated_at='2020-01-01T00:00:00Z',retry_at='2020-01-02T00:00:00Z'").run();
    db.prepare("UPDATE source_origins SET observed_at='2019-01-01T00:00:00Z'").run();
    db.prepare("UPDATE sources SET processed_at='2019-01-01T00:00:00Z'").run();
  } finally { db.close(); }
  store.setState("context-index.priority-turn", "priority");
  assert.equal(selection(), "b-dependency");
  assert.equal(progressSummary(store, "applicability").waiting_for_evidence, 1);
  assert.equal(indexSchedule(store, { pages: ["c-misleading"], preview: true }).selected.length, 1);
  const update = store.connect();
  try { update.prepare("UPDATE sources SET extracted_text=extracted_text || ' dated' WHERE id=?").run(sourceId); }
  finally { update.close(); }
  assert.equal(selection(), "c-misleading");
  assert.equal(progressSummary(store, "applicability").waiting_for_evidence, 0);
});
