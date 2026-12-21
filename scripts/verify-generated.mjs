import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifacts = ["business-wiki-oss.mjs", "runtime-build.json"];
const hashes = async () => Promise.all(artifacts.map(async name =>
  createHash("sha256").update(await readFile(join(root, "src/brainwiki/resources/runtime-ts", name))).digest("hex")));
if (!process.argv.includes("--built")) execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], { cwd: root, stdio: "inherit" });
const expected = await hashes();
const elsewhere = await mkdtemp(join(tmpdir(), "wiki-build-cwd-"));
try {
  execFileSync(process.execPath, [join(root, "runtime/scripts/bundle.mjs")], { cwd: elsewhere, stdio: "inherit" });
  assert.deepEqual(await hashes(), expected, "runtime bundle depends on the caller's working directory");
} finally {
  await rm(elsewhere, { recursive: true, force: true });
}
execFileSync("git", ["diff", "--exit-code", "--", "src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", "src/brainwiki/resources/runtime-ts/runtime-build.json", "src/brainwiki/resources/ui"], { cwd: root, stdio: "inherit" });
const additional = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", "src/brainwiki/resources/runtime-ts", "src/brainwiki/resources/ui"], { cwd: root, encoding: "utf8" });
assert.equal(additional.trim(), "", "untracked generated output cannot be reproduced from committed files");
console.log("Generated assets match; runtime build is independent of caller cwd.");
