import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("release metadata gate rejects the stale UI lock before builds or publication", () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-release-metadata-"));
  try {
    for (const dir of ["scripts", "runtime", "ui"]) mkdirSync(join(root, dir));
    const script = join(root, "scripts", "verify-versions.mjs");
    writeFileSync(script, readFileSync(fileURLToPath(new URL("../../../scripts/verify-versions.mjs", import.meta.url))));
    const version = "1.2.3";
    mkdirSync(join(root,"runtime","src"));
    const runtimeVersion = join(root,"runtime","src","version.ts");
    writeFileSync(runtimeVersion, 'export const VERSION = "1.2.3";');
    for (const path of ["package.json", "runtime/package.json", "ui/package.json"]) writeFileSync(join(root, path), JSON.stringify({ version }));
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ version, packages: { "": { version }, runtime: { version }, ui: { version } } }));
    const uiLock = join(root, "ui", "package-lock.json");
    const invoke = () => spawnSync(process.execPath, [script], { encoding: "utf8" });
    writeFileSync(uiLock, JSON.stringify({ version: "0.6.2", packages: { "": { version: "0.6.2" } } }));
    assert.notEqual(invoke().status, 0, "stale UI metadata must stop the gate");
    writeFileSync(uiLock, JSON.stringify({ version, packages: { "": { version: "0.6.2" } } }));
    assert.notEqual(invoke().status, 0, "a stale nested UI root must stop the gate too");
    writeFileSync(uiLock, JSON.stringify({ version, packages: { "": { version } } }));
    const consistent = invoke();
    assert.equal(consistent.status, 0, consistent.stderr);
    writeFileSync(runtimeVersion, 'export const VERSION = "1.2.2";');
    assert.notEqual(invoke().status, 0, "a stale runtime version must stop the gate");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
