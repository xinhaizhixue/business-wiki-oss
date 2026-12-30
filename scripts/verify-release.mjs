#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const executionEnvironment = { ...process.env };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete executionEnvironment[key];
const git = (...args) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: executionEnvironment });
  if (r.status !== 0) throw new Error(r.stderr.trim() || `git ${args[0]} failed`);
  return r.stdout.trim();
};
function sourceHead() {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    { cwd: root, encoding: 'utf8', env: executionEnvironment });
  if (result.status === 0) return result.stdout.trim();
  // Only a staged initial tree can run the pre-commit gates without a HEAD.
  // --revision still requires an actual commit and a clean checkout.
  if (result.status === 1 && git('symbolic-ref', 'HEAD').startsWith('refs/heads/') &&
      !git('for-each-ref', '--format=%(refname)', 'refs/heads/') && git('ls-files', '--stage')) return null;
  throw new Error('cannot resolve source HEAD');
}
function sourceFingerprint() {
  const files = [...new Set(git('ls-files', '-c', '-o', '--exclude-standard', '-z').split('\0').filter(Boolean))].sort();
  const index = git('ls-files', '--stage', '-z');
  return digest(index + '\0' + files.map(name => {
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      return `${name}\0${digest(stat.isSymbolicLink() ? `link:${readlinkSync(path)}` : readFileSync(path))}`;
    } catch (error) { if (error.code === 'ENOENT') return `${name}\0deleted`; throw error; }
  }).join('\n'));
}
function argumentsFor(values) {
  const args = {};
  for (let i = 0; i < values.length; i++) {
    const key = values[i];
    if (!['--output-dir', '--revision', '--step-timeout-seconds'].includes(key) || !values[i + 1]) throw new Error(`unknown or incomplete option ${key}`);
    args[key] = values[++i];
  }
  return args;
}
function environmentFingerprint() {
  const values = Object.fromEntries(['PATH', 'NODE_OPTIONS', 'NODE_ENV', 'CI', 'npm_config_registry', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_USERCONFIG'].map(key => [key, process.env[key] ?? '']));
  const configs = [join(root, '.npmrc'), process.env.NPM_CONFIG_USERCONFIG || join(homedir(), '.npmrc')].map(path => {
    try { return digest(readFileSync(path)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  });
  return digest(JSON.stringify({ values, configs, umask: process.umask() }));
}

function readPackResult(output, stage) {
  const results = JSON.parse(readFileSync(join(output, stage + '.stdout.log'), 'utf8'));
  const result = results?.[0];
  if (!Array.isArray(results) || results.length !== 1 || !result || !Array.isArray(result.files) ||
      typeof result.filename !== 'string' || !/^[^/\\\0]+\.tgz$/.test(result.filename)) throw new Error('unsafe npm pack response');
  const seen = new Set();
  for (const { path } of result.files) {
    if (typeof path !== 'string' || isAbsolute(path) || /[\\\0\r\n]/.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..') || seen.has(path)) throw new Error('unsafe or duplicate packed path');
    if (/(?:^|\/)(?:\.business-wiki(?:-oss)?|\.git|node_modules|raw|state|logs)(?:\/|$)|\.(?:sqlite|db|pem|key)$/i.test(path)) throw new Error('private data path in package');
    seen.add(path);
  }
  return result;
}

// npm preserves read bits from the checkout. A restrictive umask on just one
// build step must not change the archive or require chmod on the source tree.
async function packRelease(npm, output, stage) {
  await stage('pack-list', npm, ['pack', '--dry-run', '--ignore-scripts', '--json']);
  const plan = readPackResult(output, 'pack-list');
  const modes = new Map();
  for (const entry of git('ls-files', '--stage', '-z').split('\0')) {
    const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/s.exec(entry);
    if (match) modes.set(match[2], match[1] === '100755' ? 0o755 : 0o644);
  }
  const expected = new Map();
  const staging = mkdtempSync(join(output, 'package-'));
  try {
    const base = realpathSync(root);
    for (const { path } of plan.files) {
      const source = join(base, path);
      const mode = modes.get(path);
      if (!mode || !lstatSync(source).isFile() || realpathSync(source) !== source) throw new Error('package member must be a tracked regular file: ' + path);
      const target = join(staging, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 });
      chmodSync(target, mode);
      expected.set(path, mode);
    }
    if (!expected.has('package.json')) throw new Error('missing package manifest');
    await stage('pack', npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', output], staging);
    const packed = readPackResult(output, 'pack');
    if (packed.filename !== plan.filename || packed.files.length !== expected.size ||
        packed.files.some(file => !expected.has(file.path) || expected.get(file.path) !== file.mode)) throw new Error('package membership or modes changed');
    return packed;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function verifyRelease(args = argumentsFor(process.argv.slice(2))) {
  const directory = args['--output-dir'] ? resolve(args['--output-dir']) : mkdtempSync(join(tmpdir(), 'business-wiki-oss-validation-'));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const output = realpathSync(directory);
  const rel = relative(realpathSync(root), output);
  if (!rel || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('validation receipts must be outside the source repository');
  const receiptPath = join(output, 'validation.json');
  try { readFileSync(receiptPath); throw new Error('output already contains a validation receipt; select a fresh directory'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const seconds = Number(args['--step-timeout-seconds'] ?? 600);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('step timeout must be positive');
  const receipt = { started_at: new Date().toISOString(), source: root, output, node: process.version,
    node_executable: process.execPath, umask: process.umask().toString(8).padStart(4, '0'), stages: [], passed: false };
  const started = performance.now();
  const save = () => writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  const stage = async (name, command, argv, cwd = root) => {
    const item = { name, command, argv, started_at: new Date().toISOString(), stdout: `${name}.stdout.log`, stderr: `${name}.stderr.log` };
    receipt.stages.push(item); save();
    const stdout = openSync(join(output, item.stdout), 'wx', 0o600);
    const stderr = openSync(join(output, item.stderr), 'wx', 0o600);
    const begin = performance.now();
    let timer;
    let killer;
    try {
      const child = spawn(command, argv, { cwd, stdio: ['ignore', stdout, stderr], detached: process.platform !== 'win32',
        env: { ...executionEnvironment, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '0' } });
      timer = setTimeout(() => {
        item.timed_out = true;
        try { process.platform === 'win32' ? child.kill('SIGTERM') : process.kill(-child.pid, 'SIGTERM'); } catch {}
        killer = setTimeout(() => {
          try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {}
        }, 1500);
        killer.unref();
      }, seconds * 1000);
      const end = await new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })); });
      clearTimeout(timer);
      item.exit_code = end.code; item.signal = end.signal; item.duration_ms = Math.round((performance.now() - begin) * 1000) / 1000;
      item.finished_at = new Date().toISOString(); save();
      process.stdout.write(`${name}: ${item.timed_out ? 'timeout' : `exit ${end.code}`} (${item.duration_ms} ms)\n`);
      if (end.code !== 0 || item.timed_out) throw new Error(`${name} failed; see ${item.stderr}`);
    } catch (error) { item.error = error.message; throw error; }
    finally {
      clearTimeout(timer); clearTimeout(killer);
      item.duration_ms ??= Math.round((performance.now() - begin) * 1000) / 1000;
      item.finished_at ??= new Date().toISOString(); save();
      closeSync(stdout); closeSync(stderr);
    }
  };
  try {
    receipt.head = sourceHead();
    if (args['--revision'] && git('rev-parse', `${args['--revision']}^{commit}`) !== receipt.head) throw new Error('source HEAD differs from the requested revision');
    receipt.source_fingerprint = sourceFingerprint();
    receipt.environment_fingerprint = environmentFingerprint();
    receipt.status_before = git('status', '--porcelain=v1', '--untracked-files=all'); save();
    if (args['--revision'] && receipt.status_before) throw new Error('fixed revision validation requires a clean tree');
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const npmVersion = spawnSync(npm, ['--version'], { cwd: root, encoding: 'utf8', env: executionEnvironment });
    if (npmVersion.status !== 0) throw new Error('npm version readback failed');
    receipt.npm = npmVersion.stdout.trim();
    await stage('install', npm, ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
    await stage('verify', npm, ['run', 'verify']);
    const verifyLog = readFileSync(join(output, 'verify.stdout.log'), 'utf8');
    receipt.test_summary = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].flatMap(key => {
      const value = [...verifyLog.matchAll(new RegExp(`^# ${key} (\\d+)$`, 'gm'))].at(-1)?.[1];
      return value === undefined ? [] : [[key, Number(value)]];
    }));
    if (!receipt.test_summary.tests || receipt.test_summary.tests !== receipt.test_summary.pass ||
        receipt.test_summary.fail !== 0 || receipt.test_summary.cancelled !== 0 ||
        receipt.test_summary.skipped !== 0 || receipt.test_summary.todo !== 0) throw new Error('incomplete test receipts');
    const packed = await packRelease(npm, output, stage);
    const tarball = join(output, packed.filename);
    const files = new Set();
    for (const item of packed.files) {
      const path = join(root, item.path);
      if (!lstatSync(path).isFile()) throw new Error('non-regular source package member');
      const member = spawnSync('tar', ['-xOf', tarball, `package/${item.path}`], { maxBuffer: 50 * 1024 * 1024 });
      if (member.status !== 0 || digest(member.stdout) !== digest(readFileSync(path))) throw new Error(`package bytes differ: ${item.path}`);
      files.add(item.path);
    }
    for (const file of ['package.json','LICENSE','THIRD_PARTY_NOTICES.md','README.md','README.zh-CN.md','SECURITY.md','bin/business-wiki-oss.mjs','src/brainwiki/resources/runtime-ts/business-wiki-oss.mjs',
      'src/brainwiki/resources/runtime-ts/runtime-build.json','src/brainwiki/resources/ui/app.js',
      'src/brainwiki/resources/skill/SKILL.md','src/brainwiki/resources/skill/delivery.md',
      'src/brainwiki/resources/skill/evidence.md','src/brainwiki/resources/skill/sharing.md',
      'src/brainwiki/resources/prompts/segment-review.md',
      'src/brainwiki/resources/schema/scope-review.schema.json',
      'src/brainwiki/resources/schema/segment-review.schema.json']) {
      if (!files.has(file)) throw new Error('missing package file ' + file);
    }
    const archive = readFileSync(tarball);
    const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
    if (integrity !== packed.integrity) throw new Error('archive integrity differs from npm pack');
    receipt.package = { version: packed.version, filename: packed.filename, files: files.size, sha256: digest(archive), integrity };
    save();
    await stage('clean-room-smoke', process.execPath, ['scripts/smoke-npm.mjs', tarball]);
    receipt.source_fingerprint_after = sourceFingerprint();
    receipt.head_after = sourceHead();
    receipt.environment_fingerprint_after = environmentFingerprint();
    receipt.status_after = git('status', '--porcelain=v1', '--untracked-files=all');
    if (receipt.head !== receipt.head_after || receipt.source_fingerprint !== receipt.source_fingerprint_after ||
        receipt.status_before !== receipt.status_after) throw new Error('source changed during validation');
    if (receipt.environment_fingerprint !== receipt.environment_fingerprint_after) throw new Error('build environment changed during validation');
    receipt.passed = true;
  } catch (error) { receipt.error = error.message; }
  receipt.finished_at = new Date().toISOString();
  receipt.duration_ms = Math.round((performance.now() - started) * 1000) / 1000;
  save();
  if (receipt.passed) {
    process.stdout.write(`TAP ${JSON.stringify(receipt.test_summary)}\nPackage SHA-256 ${receipt.package.sha256}\n`);
  }
  process.stdout.write(`Validation ${receipt.passed ? 'PASS' : 'FAIL'}: ${receiptPath}\n`);
  return receipt;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = (await verifyRelease()).passed ? 0 : 1; }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
