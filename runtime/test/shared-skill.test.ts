import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packageResource } from "../src/assets.js";

test("explicit refresh updates an owned shared guide while leaving absent and unmanaged guides alone", () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-shared-skill-"));
  const target = join(root, ".agents", "skills", "business-wiki-oss");
  const module = new URL("../src/installer.js", import.meta.url).href;
  const run = (): unknown[] => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import {refreshManagedSkills} from ${JSON.stringify(module)}; process.stdout.write(JSON.stringify(refreshManagedSkills(new Set(['traex','codex','claude']))));`],
      { env: { ...process.env, HOME: root }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  try {
    assert.deepEqual(run(), []); assert.equal(existsSync(target), false);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "SKILL.md"), "user-owned custom guide");
    assert.deepEqual(run(), []); assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), "user-owned custom guide");
    writeFileSync(join(target, ".business-wiki-oss-managed.json"), JSON.stringify({ owner: "business-wiki-oss" }));
    const updated = run() as Array<Record<string, unknown>>;
    assert.equal(updated.length, 1); assert.equal(updated[0]?.frontend, "shared");
    assert.equal(readFileSync(join(target, "SKILL.md"), "utf8"), readFileSync(packageResource("skill/SKILL.md"), "utf8"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
