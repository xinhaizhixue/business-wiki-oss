import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../../../scripts/verify-release.mjs", import.meta.url));
function runFixture(mode: "pass" | "fail" | "mutate" | "untracked", permissions = 0o644) {
  const base = mkdtempSync(join(tmpdir(), "wiki-release-receipts-"));
  const root = join(base, "source"); const output = join(base, "receipts");
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(script, join(root, "scripts/verify-release.mjs"));
  const shipped = ["LICENSE","THIRD_PARTY_NOTICES.md","README.md","README.zh-CN.md","SECURITY.md","bin/business-wiki-oss.mjs",...["runtime-ts/business-wiki-oss.mjs","runtime-ts/runtime-build.json",
    "ui/app.js","prompts/segment-review.md","schema/segment-review.schema.json","schema/scope-review.schema.json",
    "skill/SKILL.md","skill/delivery.md","skill/evidence.md","skill/sharing.md"].map(path=>"src/brainwiki/resources/"+path)];
  for (const path of shipped) {
    mkdirSync(join(root,path,".."),{recursive:true});
    writeFileSync(join(root,path),"fixture");
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "wiki-verification-fixture", version: "1.0.0", private: true, type: "module",
    files: ["package.json", "payload.txt", "extra.txt", ...shipped], scripts: { verify: "node scripts/gate.mjs" } }));
  writeFileSync(join(root, ".gitignore"), "node_modules\n*.count\nextra.txt\n");
  writeFileSync(join(root, "payload.txt"), "immutable package bytes\n");
  chmodSync(join(root, "payload.txt"), permissions);
  chmodSync(join(root, "bin/business-wiki-oss.mjs"), 0o755);
  if (mode === "untracked") writeFileSync(join(root, "extra.txt"), "local file");
  writeFileSync(join(root, "scripts/gate.mjs"), `import{appendFileSync,writeFileSync}from'node:fs';appendFileSync('verify.count','x');console.log('# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0');${mode === "fail" ? "process.exit(7)" : mode === "mutate" ? "writeFileSync('payload.txt','changed during verification')" : ""}`);
  writeFileSync(join(root, "scripts/smoke-npm.mjs"), "import{appendFileSync,existsSync}from'node:fs';if(!existsSync(process.argv[2]))process.exit(8);appendFileSync('smoke.count','x');");
  const cmd = (exe: string, args: string[]) => {
    const result = spawnSync(exe, args, { cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  cmd("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--offline"]);
  cmd("git", ["init", "-b", "main"]); cmd("git", ["add", "."]);
  cmd("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]);
  const head = cmd("git", ["rev-parse", "HEAD"]);
  const result = spawnSync(process.execPath, [join(root, "scripts/verify-release.mjs"), "--output-dir", output, "--revision", head], { cwd: root, encoding: "utf8", timeout: 40_000 });
  return { base, root, output, result, receipt: JSON.parse(readFileSync(join(output, "validation.json"), "utf8")) };
}

test("portable release verification records actual finite timings and executes covered gates once", () => {
  const fixture = runFixture("pass");
  try {
    assert.equal(fixture.result.status, 0, fixture.result.stdout + fixture.result.stderr);
    assert.equal(fixture.receipt.passed, true);
    assert.deepEqual(fixture.receipt.stages.map((s: { name: string }) => s.name), ["install", "verify", "pack-list", "pack", "clean-room-smoke"]);
    for (const stage of fixture.receipt.stages) { assert.equal(stage.exit_code, 0); assert.ok(Number.isFinite(stage.duration_ms) && stage.duration_ms > 0); }
    assert.equal(readFileSync(join(fixture.root, "verify.count"), "utf8"), "x");
    assert.equal(readFileSync(join(fixture.root, "smoke.count"), "utf8"), "x");
    assert.equal(fixture.receipt.source_fingerprint_after, fixture.receipt.source_fingerprint);
  } finally { rmSync(fixture.base, { recursive: true, force: true }); }
});

test("the same release has identical bytes with private and standard checkout permissions", (t) => {
  const archives = [0o600, 0o644].map((mode) => {
    const { root, base, output, receipt, result } = runFixture("pass", mode);
    t.after(() => rmSync(base, { recursive: true, force: true }));
    assert.equal(result.status, 0, receipt.error);
    assert.equal(statSync(join(root, "payload.txt")).mode & 0o777, mode);
    assert.ok(!readdirSync(output).some(name => name.startsWith("package-")));
    const packed = JSON.parse(readFileSync(join(output, "pack.stdout.log"), "utf8"))[0];
    const modes = Object.fromEntries(packed.files.map((x: { path: string; mode: number }) => [x.path, x.mode]));
    assert.equal(modes["payload.txt"], 0o644);
    assert.equal(modes["bin/business-wiki-oss.mjs"], 0o755);
    return readFileSync(join(output, receipt.package.filename));
  });
  assert.deepEqual(archives[0], archives[1]);
});

test("a local ignored file selected by npm fails before packing and leaves no staged copy", () => {
  const { base, root, output, result, receipt } = runFixture("untracked");
  try {
    assert.equal(result.status, 1);
    assert.equal(receipt.passed, false);
    assert.match(receipt.error, /tracked regular file: extra\.txt/);
    assert.equal(receipt.stages.at(-1).name, "pack-list");
    assert.ok(!readdirSync(output).some(name => name.startsWith("package-") || name.endsWith(".tgz")));
    assert.ok(!existsSync(join(root, "smoke.count")));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("release verification preserves the failed gate exit and does not run later gates", () => {
  const fixture = runFixture("fail");
  try {
    assert.equal(fixture.result.status, 1);
    assert.equal(fixture.receipt.passed, false);
    assert.equal(fixture.receipt.stages.at(-1).exit_code, 7);
    assert.equal(fixture.receipt.stages.length, 2);
  } finally { rmSync(fixture.base, { recursive: true, force: true }); }
});

test("successful tools cannot certify a source tree that changed during verification", () => {
  const fixture = runFixture("mutate");
  try {
    assert.equal(fixture.result.status, 1);
    assert.equal(fixture.receipt.passed, false);
    assert.match(fixture.receipt.error, /source changed/);
    assert.notEqual(fixture.receipt.source_fingerprint_after, fixture.receipt.source_fingerprint);
  } finally { rmSync(fixture.base, { recursive: true, force: true }); }
});
