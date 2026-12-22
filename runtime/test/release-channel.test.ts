import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { RELEASE_CHANNEL, releaseRegistry, updateGitSource } from "../src/release-channel.js";
import { VERSION } from "../src/version.js";
import { requestUpdateNotice, updateNotice } from "../src/update-notice.js";
import { candidateFailureDetail, candidateValidationEnvironment, createUpdateSnapshot, npmRelease, pruneUpdateHistory, restoreUpdateSnapshot,
  rollbackLatestUpdate, updateRuntime, updateStatus } from "../src/updater.js";

const keys = ["HOME", "BUSINESS_WIKI_OSS_MACHINE_HOME", "BUSINESS_WIKI_OSS_REGISTRY", "BUSINESS_WIKI_OSS_UPDATE_REMOTE",
  "BUSINESS_WIKI_OSS_NPM_REGISTRY", "BUSINESS_WIKI_OSS_UPDATE_NOTIFY"];
let previous: NodeJS.ProcessEnv;
let root: string;
let machine: string;
let journal: string;
beforeEach(() => {
  previous = { ...process.env };
  root = mkdtempSync(join(tmpdir(), "wiki-release-channel-"));
  machine = join(root, "machine");
  journal = join(machine, "update", "active.json");
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
  for (const key of keys) delete process.env[key];
  process.env.HOME = root;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = machine;
  process.env.BUSINESS_WIKI_OSS_REGISTRY = join(root, "instances.json");
});
afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  rmSync(root, { recursive: true, force: true });
});

test("failed upgrade checks identify the first failed test even when the TAP summary or warnings fill the diagnostic", () => {
  const failures = Array.from({ length: 8 }, (_, i) => `not ok ${i + 1} - sample case ${i + 1}`).join("\n");
  const output = `TAP version 13\n${failures}\n${"another line\n".repeat(1700)}# fail 8`;
  for (const warning of ["", "build warning\n".repeat(500)]) {
    const detail = candidateFailureDetail(output, warning);
    assert.match(detail, /not ok 1 - sample case 1/);
    assert.match(detail, warning ? /build warning/ : /# fail 8/);
    assert.ok(detail.length <= 4000);
    assert.doesNotMatch(detail, /sample case 8/);
  }
  assert.equal(candidateFailureDetail("", "build failed"), "build failed");
});

test("the default update channel matches the installable package and selects Git only for a revision", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.name, RELEASE_CHANNEL.package);
  assert.equal(RELEASE_CHANNEL.registry, "https://registry.npmjs.org");
  assert.equal(manifest.publishConfig.registry, RELEASE_CHANNEL.registry);
  assert.equal(RELEASE_CHANNEL.tag, VERSION.includes("-") ? "next" : "latest");
  assert.equal(manifest.publishConfig.tag, RELEASE_CHANNEL.tag);
  assert.equal(updateGitSource(), undefined);
  if (!VERSION.includes("-")) assert.equal(RELEASE_CHANNEL.confirmed, true);
  if (RELEASE_CHANNEL.confirmed) {
    assert.equal(RELEASE_CHANNEL.gitRemote, "https://github.com/xinhaizhixue/business-wiki-oss.git");
    assert.equal(manifest.repository.url, "git+" + RELEASE_CHANNEL.gitRemote);
    assert.equal(manifest.repository.type, "git");
  }
});

test("confirmed sources reject conflicting arguments and unconfirmed sources fail closed", async () => {
  if (RELEASE_CHANNEL.confirmed) {
    assert.equal(releaseRegistry(), RELEASE_CHANNEL.registry);
    assert.equal(updateGitSource(undefined, "main"), RELEASE_CHANNEL.gitRemote);
    await assert.rejects(updateRuntime({ check: true, revision: "main", registry: "https://registry.example.org" }), /cannot be combined/);
    await assert.rejects(updateRuntime({ check: true, revision: "main", packageVersion: "1.2.3" }), /cannot be combined/);
    process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY = "0";
    const before = readdirSync(machine);
    requestUpdateNotice("1.2.3", true);
    assert.deepEqual(readdirSync(machine), before);
  } else {
    assert.equal(releaseRegistry(), undefined);
    assert.throws(() => updateGitSource(undefined, "main"), /--revision requires/);
    await assert.rejects(updateRuntime({ check: true, revision: "main" }), /--revision requires/);
    await assert.rejects(updateRuntime({ check: true }), /no confirmed public update channel/);
    await assert.rejects(updateRuntime(), /no confirmed public update channel/);
    requestUpdateNotice("1.2.3", true);
    assert.equal(existsSync(join(machine, "update-notice.json")), false);
  }
  await assert.rejects(updateRuntime({ check: true, rollback: true }), /cannot be combined/);
  assert.equal(existsSync(journal), false);
});

test("registry selection allows secure mirrors and local rehearsals while avoiding secret-bearing URLs", () => {
  process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY = "https://registry.example.org/mirror/";
  assert.equal(releaseRegistry(), "https://registry.example.org/mirror");
  assert.equal(releaseRegistry("http://127.0.0.1:4301"), "http://127.0.0.1:4301");
  assert.equal(releaseRegistry("http://[::1]:4301/"), "http://[::1]:4301");
  for (const unsafe of ["http://registry.example.org", "file:///tmp/release", "https://user@registry.example.org",
    "https://registry.example.org/a?query", "https://registry.example.org/#part", ""]) {
    assert.throws(() => releaseRegistry(unsafe), /registry/);
  }
  for (const selector of ["*", "^2.3.4", "1.2", "--latest", "2.1.0 /tmp", "1.0.0@other"]) {
    assert.throws(() => npmRelease(selector, "https://registry.example.org"), /exact version/);
  }
});

test("Git selection accepts explicit trusted forms and rejects conflicting sources before invoking native tools", async () => {
  for (const remote of ["/tmp/fixture", "./project", "file:///tmp/fixture", "https://git.example.org/owner/repo.git",
    "git@git.example.org:owner/repo.git", "ssh://git@git.example.org/owner/repo.git"]) {
    assert.equal(updateGitSource(remote, "feature/release"), remote);
  }
  for (const remote of ["--unexpected-option", "http://git.example.org/owner/repo.git", "https://user@git.example.org/repo.git", "invalid::repo"]) {
    assert.throws(() => updateGitSource(remote, "main"));
  }
  assert.throws(() => updateGitSource(root, "--help"), /revision/);
  assert.throws(() => updateGitSource(root, "source:destination"), /revision/);
  process.env.BUSINESS_WIKI_OSS_UPDATE_REMOTE = root;
  assert.equal(updateGitSource(undefined, "main"), root);
  await assert.rejects(updateRuntime({ registry: "https://registry.example.org" }), /cannot be combined/);
  await assert.rejects(updateRuntime({ packageVersion: "1.2.3" }), /cannot be combined/);
});

test("candidate builds and validation cannot inherit a machine installation or provider settings", () => {
  const checkout = join(root, "stage", "checkout");
  const fixture = {
    PATH: "/usr/bin:/bin",
    HOME: join(root, "unrelated-profile"),
    BUSINESS_WIKI_OSS_MACHINE_HOME: machine,
    BUSINESS_WIKI_OSS_REGISTRY: join(root, "unrelated-registry"),
    BUSINESS_WIKI_OSS_UPDATE_REMOTE: "fixture-source",
    CLAUDE_CONFIG_DIR: join(root, "unrelated-configuration"),
    LARK_CLI_CONFIG_DIR: join(root, "another-profile"),
    npm_config_userconfig: join(root, "user.npmrc"),
    npm_config_registry: "https://unrelated.example.org",
    PROVIDER_SETTING: "private sample",
  };
  const isolated = candidateValidationEnvironment(checkout, fixture);
  assert.equal(isolated.HOME, join(root, "stage", ".candidate-home"));
  assert.equal(isolated.TMPDIR, isolated.HOME);
  assert.equal(isolated.npm_config_registry, RELEASE_CHANNEL.registry);
  assert.equal(isolated.BUSINESS_WIKI_OSS_UPDATE_NOTIFY, "0");
  assert.equal(isolated.PATH, fixture.PATH);
  for (const [key, value] of Object.entries(fixture)) {
    if (key !== "PATH") assert.notEqual(isolated[key], value, key);
  }
  assert.equal(existsSync(isolated.HOME!), false, "constructing the environment must not install anything");
});

test("notifications never reuse another registry's result or a future-dated cache", () => {
  const path = join(machine, "update-notice.json");
  const registry = "https://registry.example.org";
  const write = (checked_at: number) => writeFileSync(path, JSON.stringify({ registry, version: "2.0.0", checked_at }));
  write(Date.now());
  process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY = "https://another.example.org";
  assert.equal(updateNotice("1.0.0"), null);
  process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY = registry + "/";
  assert.equal(updateNotice("1.0.0")?.available_version, "2.0.0");
  writeFileSync(path, JSON.stringify({ registry, version: "2.0.0", checked_at: Date.now(), attempted_at: Date.now() }));
  const before = readdirSync(machine);
  requestUpdateNotice("1.0.0");
  assert.deepEqual(readdirSync(machine), before);
  writeFileSync(path, "null");
  assert.equal(updateNotice("1.0.0"), null);
  write(Date.now() + 60_000);
  assert.equal(updateNotice("1.0.0"), null);
  process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY = "invalid";
  assert.equal(updateNotice("1.0.0"), null);
});

test("interruption before installation never falls back to a different completed snapshot", async () => {
  const previousRoot = join(dirname(journal), "history", "earlier");
  const earlier = { commit: "fixture", version: "2.1.0", resources: root, bundle: root, database_compatibility: "unknown" };
  await createUpdateSnapshot(previousRoot, [], earlier, new Map());
  writeFileSync(join(previousRoot, "complete.json"), "{}");
  const sentinel = join(machine, "bin", "sentinel");
  mkdirSync(dirname(sentinel)); writeFileSync(sentinel, "unchanged");
  for (const phase of ["preempting-workers", "recovering-preempted-work", "snapshot"]) {
    writeFileSync(journal, JSON.stringify({ distribution: RELEASE_CHANNEL.package, format: 1, phase, instances: [] }));
    await assert.rejects(updateRuntime(), /incomplete/);
    const plan = await pruneUpdateHistory();
    assert.equal(plan.safe_to_apply, false);
    await assert.rejects(pruneUpdateHistory({ apply: true }));
    const restored = await rollbackLatestUpdate();
    assert.equal(restored.recovered, true);
    assert.equal(restored.rolled_back, false);
    assert.equal(restored.phase, phase);
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
    assert.equal(updateStatus().active, false);
  }
  writeFileSync(journal, JSON.stringify({ distribution: RELEASE_CHANNEL.package, format: 1, phase: "installing", snapshot: "missing" }));
  await assert.rejects(rollbackLatestUpdate(), /no matching/);
  assert.equal(existsSync(journal), true);
  assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
});

test("foreign journals and altered rollback paths are refused before changing managed files", async () => {
  writeFileSync(journal, JSON.stringify({ distribution: "other", format: 1, phase: "installing" }));
  await assert.rejects(rollbackLatestUpdate(), /another distribution/);
  assert.equal(existsSync(journal), true);
  const snapshotRoot = join(root, "snapshot");
  const origin = { commit: "fixture", version: "2.1.0", resources: root, bundle: root, database_compatibility: "unknown" };
  const snapshot = await createUpdateSnapshot(snapshotRoot, [], origin, new Map());
  const outside = join(root, "keep-me");
  writeFileSync(outside, "preserved");
  snapshot.entries[0]!.target = outside;
  writeFileSync(join(snapshotRoot, "snapshot.json"), JSON.stringify(snapshot));
  assert.throws(() => restoreUpdateSnapshot(snapshotRoot), /unexpected rollback target/);
  assert.equal(readFileSync(outside, "utf8"), "preserved");
});

test("global repair protects unrelated commands and symlinked install parents", () => {
  const script = fileURLToPath(new URL("../../../scripts/repair-global-install.mjs", import.meta.url));
  const moduleRoot = join(root, "lib", "node_modules", RELEASE_CHANNEL.package);
  const command = join(root, "bin", RELEASE_CHANNEL.package);
  mkdirSync(dirname(moduleRoot), { recursive: true }); mkdirSync(dirname(command));
  symlinkSync(join(root, "not-present"), moduleRoot);
  symlinkSync(join(moduleRoot, "bin", "other-file.mjs"), command);
  const apply = () => spawnSync(process.execPath, [script, "--prefix", root, "--apply"], { encoding: "utf8" });
  const unrelated = apply();
  assert.equal(unrelated.status, 2);
  assert.equal(JSON.parse(unrelated.stdout).safe_to_apply, false);
  rmSync(dirname(command), { recursive: true });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, dirname(command));
  symlinkSync(join(moduleRoot, "bin", RELEASE_CHANNEL.package + ".mjs"), join(elsewhere, RELEASE_CHANNEL.package));
  const linked = apply();
  assert.equal(linked.status, 2);
  assert.match(linked.stdout, /unsafe npm install parent/);
});
