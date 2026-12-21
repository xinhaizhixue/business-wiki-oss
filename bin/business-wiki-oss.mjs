#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

let runtime = fileURLToPath(
  new URL("../src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs", import.meta.url),
);
const packaged = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const matches = (file, receipt) => receipt.distribution === 'business-wiki-oss' &&
  receipt.distribution === packaged.name && receipt.output === 'business-wiki-oss.mjs' &&
  lstatSync(file).isFile() && createHash('sha256').update(readFileSync(file)).digest('hex') === receipt.sha256;
let environment = process.env;
let selectedManaged = false;
// The transactional updater replaces the managed runtime, not this npm prefix.
// Prefer that runtime when newer, while allowing a newer npm install to bootstrap.
function newer(candidate, current) {
  const parse = value => value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/);
  const a = parse(candidate); const b = parse(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (+a[i] !== +b[i]) return +a[i] > +b[i];
  if (a[4] === b[4]) return false;
  if (!a[4] || !b[4]) return !a[4];
  const x = a[4].split('.'); const y = b[4].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    if (x[i] === undefined || y[i] === undefined) return y[i] === undefined;
    const xn = /^\d+$/.test(x[i]); const yn = /^\d+$/.test(y[i]);
    return xn && yn ? +x[i] > +y[i] : xn !== yn ? !xn : x[i] > y[i];
  }
  return false;
}
try {
  const machine = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME ?? join(homedir(), '.config', 'business-wiki-oss');
  const managed = join(machine, 'runtime', 'business-wiki-oss.mjs');
  const resources = join(machine, 'runtime', 'resources');
  const receipt = JSON.parse(readFileSync(join(resources, 'runtime-ts', 'runtime-build.json'), 'utf8'));
  const launcher = JSON.parse(readFileSync(join(machine, '.business-wiki-oss-launcher.json'), 'utf8'));
  if (launcher.owner === packaged.name && launcher.runtime_sha256 === receipt.sha256 &&
      launcher.version === receipt.version && newer(receipt.version, packaged.version) && matches(managed, receipt)) {
    runtime = managed;
    selectedManaged = true;
    environment = { ...process.env, BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: resources };
  }
} catch { /* First install and damaged managed runtimes use the npm package. */ }
if (!selectedManaged) {
  const receipt = JSON.parse(readFileSync(new URL('../src/brainwiki/resources/runtime-ts/runtime-build.json', import.meta.url), 'utf8'));
  if (receipt.version !== packaged.version || !matches(runtime, receipt)) {
    process.stderr.write("business-wiki-oss: runtime identity or integrity check failed. Reinstall the verified package.\n");
    process.exit(1);
  }
  environment = { ...process.env, BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: fileURLToPath(new URL('../src/brainwiki/resources', import.meta.url)) };
}
const result = spawnSync(
  process.execPath,
  ["--no-warnings", runtime, ...process.argv.slice(2)],
  { stdio: "inherit", env: environment },
);
if (result.error) {
  process.stderr.write(`business-wiki-oss: ${result.error.message}\n`);
  process.exitCode = 1;
} else if (result.signal) {
  process.kill(process.pid, result.signal);
} else {
  process.exitCode = result.status ?? 1;
}
