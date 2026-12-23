import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import type { BusinessWikiConfig } from "../src/contracts.js";
import { packageResources } from "../src/assets.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { installationStatus, installInstance, installPortableSkill, integrationFrontends, refreshManagedSkills, uninstallInstance, uninstallSkill } from "../src/installer.js";

const distributionResources = packageResources();
let root: string, resources: string, target: string;
let oldResources: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wiki-portable-skill-"));
  resources = join(root, "package");
  mkdirSync(join(resources, "schema"), { recursive: true });
  mkdirSync(join(resources, "skill", "references"), { recursive: true });
  writeFileSync(join(resources, "default-config.json"), "{}");
  writeFileSync(join(resources, "skill", "SKILL.md"), "---\nname: business-wiki-oss\ndescription: Universal CLI skill\n---\nUse the CLI.\n");
  writeFileSync(join(resources, "skill", "references", "guide.md"), "First guide");
  target = join(root, "arbitrary-agent", "skills", "business-wiki-oss");
  oldResources = process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES;
  process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = resources;
});
afterEach(() => {
  if (oldResources === undefined) delete process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES;
  else process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = oldResources;
  rmSync(root, { recursive: true, force: true });
});

test("any named Agent can receive the common Skill without native integration", () => {
  const result = installPortableSkill(target);
  assert.equal(result.integration, "skill-and-cli");
  assert.equal(result.hooks_installed, false);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), readFileSync(join(resources, "skill", "SKILL.md"), "utf8"));
  assert.equal(readFileSync(join(target, "references", "guide.md"), "utf8"), "First guide");
  assert.ok(!existsSync(join(root, "arbitrary-agent", "hooks.json")));
  assert.ok(!existsSync(join(root, "arbitrary-agent", "config.json")));
  assert.deepEqual(integrationFrontends({} as BusinessWikiConfig, "none"), []);
});

test("portable updates preserve extra files and reject modified owned content", () => {
  installPortableSkill(target);
  writeFileSync(join(target, "my-notes.md"), "User customization");
  writeFileSync(join(resources, "skill", "references", "guide.md"), "Updated guide");
  installPortableSkill(target);
  assert.equal(readFileSync(join(target, "references", "guide.md"), "utf8"), "Updated guide");
  assert.equal(readFileSync(join(target, "my-notes.md"), "utf8"), "User customization");
  writeFileSync(join(target, "SKILL.md"), "My custom instruction");
  assert.throws(() => installPortableSkill(target), /locally modified Skill file/);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "My custom instruction");
});

test("portable updates do not take over unrelated paths", () => {
  assert.throws(() => installPortableSkill("relative/skill"), /absolute path/);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "Unmanaged instructions");
  assert.throws(() => installPortableSkill(target), /unmanaged portable Skill/);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "Unmanaged instructions");
  rmSync(target, { recursive: true });
  installPortableSkill(target);
  writeFileSync(join(target, "extra.md"), "My custom instruction");
  writeFileSync(join(resources, "skill", "extra.md"), "New package instruction");
  assert.throws(() => installPortableSkill(target), /unrelated Skill file/);
  assert.equal(readFileSync(join(target, "extra.md"), "utf8"), "My custom instruction");
});

test("portable install refuses symlinks and invalid ownership paths before writing", () => {
  mkdirSync(join(root, "elsewhere"));
  mkdirSync(join(root, "arbitrary-agent", "skills"), { recursive: true });
  symlinkSync(join(root, "elsewhere"), target);
  assert.throws(() => installPortableSkill(target), /real directory/);
  rmSync(target);
  installPortableSkill(target);
  const marker = join(target, ".business-wiki-oss-managed.json");
  const before = readFileSync(join(target, "SKILL.md"), "utf8");
  writeFileSync(marker, JSON.stringify({ owner: "business-wiki-oss", integration: "skill-and-cli", files: { "../outside": "a".repeat(64) } }));
  assert.throws(() => installPortableSkill(target), /invalid portable Skill ownership/);
  assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), before);
  assert.ok(!existsSync(join(root, "arbitrary-agent", "skills", "outside")));
});

test("explicit CLI-only instance install registers the workspace and retains portable integration", async () => {
  const keys = ["HOME", "BUSINESS_WIKI_OSS_MACHINE_HOME", "BUSINESS_WIKI_OSS_REGISTRY"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = distributionResources;
  process.env.HOME = root;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(root, "machine");
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(root, "registry", "instances.json");
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const config = loadConfig(String(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home));
    for (const frontend of ["traex", "codex", "claude"] as const) config[frontend] = { executable: join(root, `missing-${frontend}`) };
    const unrelated = join(root, ".codex", "skills", "business-wiki-oss");
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, ".business-wiki-oss-managed.json"), JSON.stringify({ owner: "business-wiki-oss" }));
    writeFileSync(join(unrelated, "SKILL.md"), "Do not refresh native integrations");
    const first = await installInstance(config, { frontends: "none", scheduler: "manual", skillDirectory: target });
    assert.deepEqual(installationStatus(config).scheduler, { platform: "manual", healthy: true, loaded: false });
    assert.deepEqual(first.frontends, []); assert.deepEqual(first.hooks, []);
    assert.equal(first.frontends_mode, "none"); assert.equal(first.skill_directory, target);
    assert.ok(existsSync(process.env.BUSINESS_WIKI_OSS_REGISTRY));
    assert.ok(existsSync(join(root, "machine", "bin", "business-wiki-oss")));
    assert.ok(existsSync(join(target, "SKILL.md")));
    assert.equal(readFileSync(join(unrelated, "SKILL.md"), "utf8"), "Do not refresh native integrations");
    assert.ok(!existsSync(join(root, ".codex", "hooks.json")));
    assert.ok(!existsSync(join(root, ".trae", "cli", "hooks.json")));
    assert.ok(!existsSync(join(root, ".claude", "settings.json")));
    writeFileSync(join(target, "my-notes.md"), "Keep across updates");
    const second = await installInstance(config, { frontends: "none", scheduler: "manual" });
    assert.equal(second.skill_directory, target);
    assert.equal(readFileSync(join(target, "my-notes.md"), "utf8"), "Keep across updates");
    const removed = await uninstallInstance(config);
    assert.deepEqual(removed.hooks, []);
    assert.deepEqual(removed.skills, [{ target, changed: false, retained: true, reason: "portable-skill-retained" }]);
    assert.equal(readFileSync(join(unrelated, "SKILL.md"), "utf8"), "Do not refresh native integrations");
    assert.equal(readFileSync(join(target, "my-notes.md"), "utf8"), "Keep across updates");
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

function withSkillHome(action: () => void): void {
  const previous = process.env.HOME;
  process.env.HOME = root;
  try { action(); }
  finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

test("refreshing a shared portable Skill preserves its manifest, extra content and repeated CLI updates", () => {
  withSkillHome(() => {
    const shared = join(root, ".agents", "skills", "business-wiki-oss");
    installPortableSkill(shared);
    writeFileSync(join(shared, "notes.md"), "Keep this addition");
    writeFileSync(join(resources, "skill", "references", "guide.md"), "Refreshed shared guide");
    const result = refreshManagedSkills(new Set(["traex", "codex", "claude"]));
    assert.equal(result.length, 1);
    assert.equal(result[0]?.frontend, "shared");
    assert.equal(readFileSync(join(shared, "references", "guide.md"), "utf8"), "Refreshed shared guide");
    installPortableSkill(shared);
    assert.equal(readFileSync(join(shared, "notes.md"), "utf8"), "Keep this addition");
    const marker = JSON.parse(readFileSync(join(shared, ".business-wiki-oss-managed.json"), "utf8"));
    assert.equal(marker.integration, "skill-and-cli");
    assert.match(marker.files["SKILL.md"], /^[0-9a-f]{64}$/);
  });
});

test("shared refresh refuses modified or malformed portable ownership without replacing the tree", () => {
  withSkillHome(() => {
    const shared = join(root, ".agents", "skills", "business-wiki-oss");
    const refresh = () => refreshManagedSkills(new Set(["traex", "codex", "claude"]));
    installPortableSkill(shared);
    writeFileSync(join(shared, "SKILL.md"), "Personal edits");
    assert.throws(refresh, /locally modified Skill/);
    const marker = join(shared, ".business-wiki-oss-managed.json");
    writeFileSync(marker, JSON.stringify({ owner: "business-wiki-oss", integration: "skill-and-cli" }));
    assert.throws(refresh, /unmanaged portable Skill/);
    assert.equal(readFileSync(join(shared, "SKILL.md"), "utf8"), "Personal edits");
  });
});

test("frontend refresh and removal respect a separately installed portable Skill", () => {
  withSkillHome(() => {
    const path = join(root, ".codex", "skills", "business-wiki-oss");
    installPortableSkill(path);
    writeFileSync(join(path, "local.md"), "Keep this file");
    refreshManagedSkills(new Set(["traex", "claude"]));
    assert.equal(uninstallSkill("codex").changed, false);
    assert.equal(readFileSync(join(path, "local.md"), "utf8"), "Keep this file");
    installPortableSkill(path);
  });
});
