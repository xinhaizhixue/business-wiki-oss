import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { afterEach, beforeEach } from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { contextIdentity } from "../src/context-identity.js";
import { Store } from "../src/store.js";
import { Publisher } from "../src/publisher.js";
import { addText } from "../src/ingest.js";
import { linkedWorktree } from "../src/linked-worktree.js";

let root: string, workspace: string, repo: string, worktree: string, brain: string, registry: string, source: string;
const project = "repo:code.example/team/catalog";
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "wiki-linked-query-")); workspace = join(root, "workspace"); repo = join(workspace, "catalog");
  mkdirSync(repo, { recursive: true });
  brain = String(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home);
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "remote", "add", "origin", "git@code.example:team/catalog.git"); git(repo, "commit", "-qm", "initial", "--allow-empty");
  worktree = join(root, "outside", "linked checkout"); git(repo, "worktree", "add", "-q", "--detach", worktree);
  const config = loadConfig(brain), store = new Store(config, { readOnly: false });
  const added = await addText(config, store, "Prepare the local association before verification.", "Project procedure", "operation-record"); source = added.source_id;
  store.finishItems("sources", [source]);
  const evidence = [{ source_id: source, locator: "fixture:project-procedure" }];
  new Publisher(config, store).publish({ decision: "publish", risk: "low", reason: "fixture", pages: [{
    slug: "required-procedure", page_type: "flow", title: "Opaque procedure", aliases: [], summary: "Prepare the association before verification.", body: "Prepare the association before verification.",
    memory_scope: "project", retention: "durable", retention_until: "", validity_scope: "Current catalog repository", status: "verified", confidence: 1, tags: [], links: [],
    claims: [{ text: "Prepare the association before verification.", status: "verified", confidence: 1, evidence }], sources: evidence,
    applicability: { version: 1, subjects: [{ id: project, aliases: [] }], actions: [], excluded_subjects: [], excluded_actions: [], environments: [], conditions: [], required: true, requires: [], supersedes: [], conflicts: [], evidence },
  }], issues: [] }, "fixture");
  registry = join(root, "instances.json");
  writeFileSync(registry, JSON.stringify({ version: 1, instances: [{ active: true, instance_id: config.instance_id, workspace_root: workspace, brain_home: brain }] }), { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function invoke(args: string[], cwd = worktree, input?: string) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: "utf8", env: { ...process.env, BUSINESS_WIKI_OSS_REGISTRY: registry, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0", BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "0" } });
}

test("read queries from a linked worktree retain the repository subject and required dependencies", () => {
  const before = readFileSync(registry);
  for (const command of ["brief", "search"]) {
    const result = invoke(["--registered-cwd", worktree, command, "继续验证", "--json", "--no-record"], root);
    assert.equal(result.status, 0, result.stderr);
    const packet = JSON.parse(result.stdout);
    assert.equal(packet.task_context.cwd_subject, project);
    assert.ok(packet.task_context.entries.some((entry: { slug: string }) => entry.slug === "required-procedure"));
    assert.ok(result.stdout.includes(source));
  }
  assert.equal(contextIdentity(loadConfig(brain), worktree)?.id, project);
  assert.deepEqual(readFileSync(registry), before);
});

test("an explicit unregistered cwd never falls back to the process cwd's library", () => {
  const unrelated = join(root, "unrelated"); mkdirSync(unrelated);
  const result = invoke(["--registered-cwd", unrelated, "brief", "继续验证", "--json", "--no-record"], workspace);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /no registered Business Wiki instance/);
});

test("an unpublished linked repository retains the primary checkout's persistent subject", () => {
  git(repo, "remote", "remove", "origin");
  const nested = join(worktree, "nested"); mkdirSync(nested);
  const config = loadConfig(brain), primary = contextIdentity(config, repo), linked = contextIdentity(config, nested);
  assert.ok(primary);
  assert.equal(linked?.id, primary.id);
  assert.equal(linked?.root, realpathSync(worktree));
  assert.equal(linked?.relative_path, "nested");
});

test("another clone, forged backlink and inactive instance cannot borrow a library", () => {
  const clone = join(root, "clone"); mkdirSync(clone); git(clone, "init", "-q"); git(clone, "remote", "add", "origin", "git@code.example:team/catalog.git");
  assert.equal(invoke(["--registered-cwd", clone, "brief", "继续验证", "--no-record"], root).status, 1);
  const forged = join(root, "forged"); mkdirSync(forged); writeFileSync(join(forged, ".git"), readFileSync(join(worktree, ".git")));
  assert.equal(linkedWorktree(forged), null);
  assert.equal(invoke(["--registered-cwd", forged, "brief", "继续验证", "--no-record"], root).status, 1);
  const nested = join(worktree, "nested-invalid"); mkdirSync(nested); writeFileSync(join(nested, ".git"), "gitdir: missing-admin\n");
  assert.equal(linkedWorktree(nested), null);
  const document = JSON.parse(readFileSync(registry, "utf8")); document.instances[0].active = false; writeFileSync(registry, JSON.stringify(document));
  assert.equal(invoke(["--registered-cwd", worktree, "brief", "继续验证", "--no-record"], root).status, 1);
});

test("linked worktrees receive a static reminder without expanding capture or write routing", () => {
  const config = loadConfig(brain), before = readFileSync(join(brain, "state", "wiki.db"));
  const spool = join(brain, "state", "event-spool"), spoolBefore = readdirSync(spool);
  const hook = invoke(["hook", "--event", "UserPromptSubmit", "--agent", "codex"], worktree, JSON.stringify({ cwd: worktree, prompt: "PRIVATE_LINKED_PROMPT", session_id: "linked-fixture" }));
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.ok(!hook.stdout.includes("PRIVATE_LINKED_PROMPT"));
  assert.deepEqual(readdirSync(spool), spoolBefore);
  assert.deepEqual(readFileSync(join(brain, "state", "wiki.db")), before);
  const write = invoke(["--registered-cwd", worktree, "remember", "Do not route this write implicitly"], root);
  assert.equal(write.status, 1); assert.equal(write.stdout, "");
  assert.equal(contextIdentity(config, worktree)?.id, project);
});

test("fresh MCP in a linked worktree serves the same scoped context", () => {
  const result = invoke(["--registered-cwd", worktree, "mcp"], worktree, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "business_wiki_brief", arguments: { query: "继续验证", cwd: worktree } } }) + "\n");
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.result.structuredContent.task_context.cwd_subject, project);
  assert.ok(response.result.structuredContent.task_context.entries.some((entry: { slug: string }) => entry.slug === "required-procedure"));
});
