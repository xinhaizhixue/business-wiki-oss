import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { initializeWorkspace } from "../src/bootstrap.js";
import { readPackage } from "../src/exchange.js";

const bundle = fileURLToPath(new URL("../../../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", import.meta.url));

test("clipboard text survives a CLI pipe or file with the same preview and protections as binary ZIP", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "wiki-clipboard-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = String(initializeWorkspace(workspace, { rootsMode: "none" }).brain_home);
  const run = (args: string[], input?: Buffer | string, status = 0) => {
    const result = spawnSync(process.execPath, ["--no-warnings", bundle, "--brain-home", home, ...args], {
      env: { HOME: workspace, PATH: process.env.PATH, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" },
      cwd: workspace, encoding: "utf8", timeout: 15_000, ...(input === undefined ? {} : { input }),
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return result.stdout;
  };
  run(["remember", "Use the north entrance after sunset.", "--title", "North entrance"]);
  const clipboard = run(["export", "--clipboard"]);
  assert.match(clipboard, /^BUSINESS-WIKI-PACKAGE-V1:/);
  const binary = Buffer.from(clipboard.slice(clipboard.indexOf(":") + 1), "base64");
  const stdin = ["import", "--stdin"];
  const preview = JSON.parse(run(stdin, clipboard));
  assert.equal(preview.safe_to_apply, true);
  assert.equal(preview.plan.duplicate_sources, 1);
  assert.deepEqual(JSON.parse(run(stdin, binary)), preview);
  const file = join(workspace, "paste.txt");
  writeFileSync(file, "\ufeff  " + clipboard.trimEnd() + "\r\n", { mode: 0o600 });
  assert.deepEqual(JSON.parse(run(["import", file])), preview);
  assert.equal((await readPackage(clipboard)).sha256, preview.package.package_sha256);
  assert.equal((await readPackage(binary.toString("base64"))).sha256, preview.package.package_sha256);
  const applied = JSON.parse(run([...stdin, "--apply", "--preview-id", preview.preview_id], clipboard));
  assert.equal(applied.inserted_sources, 0);
  assert.equal(applied.compiled_pages_overwritten, 0);
  run(stdin, clipboard.slice(0, -80), 1);
});
