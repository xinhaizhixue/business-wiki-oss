import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { buildBrief } from "../src/intelligence.js";
import { directoryGuidance, renderDirectoryGuidance } from "../src/local-guidance.js";
import { Store } from "../src/store.js";

test("a nested repository receives its real workspace and enclosing guide references without reading their bodies", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wiki-current-guides-")));
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
    const repo = join(root, "repo"), component = join(repo, "component"); mkdirSync(component, { recursive: true });
    const paths = [join(root, "AGENTS.md"), join(repo, "AGENTS.md"), join(component, "AGENTS.md")];
    for (const path of paths) writeFileSync(path, "PRIVATE_GUIDE_BODY: preserve the conditional preparation order.");
    const store = new Store(config, { readOnly: false }); store.initialize(); const before = readFileSync(store.path);
    const packet = buildBrief(new Store(config), "核对工作流程的准备顺序", { cwd: component, maxChars: 12000 });
    assert.equal(packet.current_directory.workspace_root, root); assert.equal(packet.current_directory.cwd, component);
    assert.deepEqual(packet.current_directory.guide_paths, paths);
    for (const path of paths) assert.ok(packet.markdown.includes(path));
    assert.ok(packet.markdown.indexOf("Current directory association") < packet.markdown.indexOf("Task applicability"));
    assert.ok(!packet.markdown.includes("PRIVATE_GUIDE_BODY")); assert.deepEqual(readFileSync(store.path), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a deep checkout can use unspent task space for complete guide paths without displacing the task or exposing file bodies", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "wiki-long-guides-")));
  try {
    const root = join(base, "a".repeat(106), "b".repeat(106));
    const repo = join(root, "print room"), cwd = join(repo, "paper");
    mkdirSync(cwd, { recursive: true });
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const paths = [root, repo, cwd].map(path => join(path, "AGENTS.md"));
    for (const path of paths) writeFileSync(path, "EXCLUDED_GUIDE_BODY");
    const options = { cwd, maxChars: 12_000, record: false };
    const packet = buildBrief(store, "drying", options);
    assert.deepEqual(packet.current_directory.guide_paths, paths);
    for (const path of paths) assert.ok(packet.markdown.includes(JSON.stringify(path)));
    assert.ok(packet.markdown.includes("Task applicability and dependencies"));
    assert.ok(!packet.markdown.includes("EXCLUDED_GUIDE_BODY"));
    assert.ok(packet.markdown.length <= options.maxChars);
    const short = buildBrief(store, "drying", { ...options, maxChars: 4000 });
    assert.ok(!short.markdown.includes("Current directory association"));
    assert.ok(short.markdown.includes("Task applicability and dependencies"));
    assert.ok(short.markdown.length <= 4000);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("guide routing does not follow external symlinks or traverse a cwd outside the registered workspace", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wiki-guide-boundary-")));
  const other = realpathSync(mkdtempSync(join(tmpdir(), "wiki-outside-guide-")));
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
    writeFileSync(join(other, "AGENTS.md"), "OUTSIDE_PRIVATE_RULE"); symlinkSync(join(other, "AGENTS.md"), join(root, "AGENTS.md"));
    const local = directoryGuidance(config, root); assert.deepEqual(local.guide_paths, []);
    const outside = directoryGuidance(config, other); assert.equal(outside.cwd_inside_workspace, false); assert.deepEqual(outside.guide_paths, []);
    assert.ok(!JSON.stringify(outside).includes("OUTSIDE_PRIVATE_RULE"));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test("directory guidance delivery is bounded and small packets keep their existing context budget", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wiki-guide-budget-")));
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
    writeFileSync(join(root, "AGENTS.md"), "A current workspace guide.");
    const value = directoryGuidance(config, root);
    assert.equal(renderDirectoryGuidance(value, 500), "");
    assert.ok(renderDirectoryGuidance(value, 900).length <= 900);
    const store = new Store(config, { readOnly: false }); store.initialize();
    assert.ok(buildBrief(store, "readiness", { cwd: root, maxChars: 1000 }).markdown.length <= 1000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
