import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const runtime = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const machine = await mkdtemp(join(tmpdir(), "wiki-unit-machine-"));
try {
  const tests = (await readdir(join(runtime, "dist/test"))).filter(name => name.endsWith(".test.js")).sort();
  // The release gate reads TAP counts. Node 23+ defaults to the spec reporter.
  const child = spawn(process.execPath, ["--test", "--test-reporter=tap", ...tests.map(name => join(runtime, "dist/test", name))], {
    cwd: runtime, stdio: "inherit",
    // An update of the developer's installation must not preempt fixture workers.
    env: { ...process.env, BUSINESS_WIKI_OSS_MACHINE_HOME: machine, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0" },
  });
  process.exitCode = await new Promise((done, reject) => {
    child.once("error", reject);
    child.once("exit", code => done(code ?? 1));
  });
} finally {
  await rm(machine, { recursive: true, force: true });
}
