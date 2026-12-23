#!/usr/bin/env node
// Exercise real npm tarballs and production launchers with a loopback registry
// and disposable workspaces. Without --previous, CI builds a synthetic predecessor.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { previous: { type: 'string' }, 'with-git': { type: 'boolean' } },
  allowPositionals: true,
});
if (positionals.length !== 1) throw new Error('Usage: node scripts/rehearse-upgrades.mjs CANDIDATE.tgz [--previous PREVIOUS.tgz] [--with-git]');
const source = dirname(dirname(fileURLToPath(import.meta.url)));
const candidate = resolve(positionals[0]);
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
const product = manifest.name;
const tag = manifest.publishConfig.tag;
assert.equal(tag, manifest.version.includes('-') ? 'next' : 'latest');
const root = await mkdtemp(join(tmpdir(), 'business-wiki-oss-upgrades-'));
const home = join(root, 'home');
const machine = join(home, '.config', product);
const journal = join(machine, 'update', 'active.json');
const launcher = join(machine, 'bin', product);
const cli = join(root, 'prefix', 'bin', product);
const digest = (bytes, method = 'sha256') => createHash(method).update(bytes).digest('hex');
const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const report = { started_at: new Date().toISOString(), node: process.version, platform: process.platform, checks: [], git: null };
const env = {
  PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  HOME: home, TMPDIR: root, LANG: 'en_US.UTF-8', CI: '1',
  npm_config_cache: join(root, 'cache'),
  npm_config_registry: 'https://registry.npmjs.org',
  npm_config_userconfig: join(home, 'empty-user.npmrc'),
  npm_config_globalconfig: join(home, 'empty-global.npmrc'),
  npm_config_fund: 'false', npm_config_audit: 'false', npm_config_update_notifier: 'false',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '0',
};
const run = (file, args, options = {}) => new Promise((ok, fail) => {
  const child = spawn(file, args, { cwd: options.cwd ?? root, env: { ...env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeout ?? 180_000 });
  const output = [], errors = [];
  child.stdout.on('data', data => output.push(data));
  child.stderr.on('data', data => errors.push(data));
  child.once('error', fail);
  child.once('close', (code, signal) => {
    if (options.interrupt && signal === 'SIGKILL') return ok('interrupted');
    if (code !== 0) {
      const diagnostic = Buffer.concat(errors).toString() || Buffer.concat(output).toString();
      return fail(new Error(basename(file) + ' exited ' + (signal ?? code) + '\n' + diagnostic.slice(-2000)));
    }
    ok(Buffer.concat(output).toString());
  });
  if (options.interrupt) {
    // Stop only this disposable coordinator after its new executable is live.
    // No crash hooks, flags or alternative branches exist in the product code.
    const timer = setInterval(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        const phase = JSON.parse(readFileSync(journal, 'utf8')).phase;
        const receipt = JSON.parse(readFileSync(join(machine, '.' + product + '-launcher.json'), 'utf8'));
        if (phase === 'installing' && receipt.version === manifest.version) {
          child.kill('SIGKILL');
          clearInterval(timer);
        }
      } catch { /* Wait for the atomic journal and launcher writes. */ }
    }, 4);
    child.once('close', () => clearInterval(timer));
  }
});
const invoke = async (args, options) => JSON.parse(await run(launcher, args, options));
const passed = name => { report.checks.push(name); process.stderr.write('PASS ' + name + '\n'); };
const installArgs = ['--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional', '--omit=dev'];

async function previousTarball() {
  if (values.previous) return resolve(values.previous);
  const match = manifest.version.match(/^(\d+\.\d+\.\d+)(?:-rc\.(\d+))?$/);
  if (!match) throw new Error('Supply a previous official or candidate tarball via --previous');
  // Keep the implementation and set the channel for the simulated version.
  // A lower SemVer is confined to the sandbox and needs no public release.
  const previous = match[2] === undefined ? match[1] + '-ci.0'
    : Number(match[2]) > 0 ? match[1] + '-rc.' + (Number(match[2]) - 1) : match[1] + '-0';
  process.stderr.write('Building synthetic same-source predecessor ' + previous + '\n');
  const work = join(root, 'prior-build');
  await mkdir(work);
  for (const entry of ['bin', 'runtime', 'ui', 'scripts', 'src', 'docs', 'examples', 'third_party', 'tsconfig.base.json',
    'LICENSE', 'README.md', 'README.zh-CN.md', 'ROADMAP.md', 'CHANGELOG.md', 'SECURITY.md',
    'CONTRIBUTING.md', 'THIRD_PARTY_NOTICES.md', 'package.json', 'package-lock.json']) {
    const path = join(source, entry);
    if (existsSync(path)) await cp(path, join(work, entry), {
      recursive: true,
      filter: item => !['node_modules', 'dist', 'build', '.git', '.env', '.' + product].includes(basename(item)),
    });
  }
  for (const path of ['package.json', 'runtime/package.json', 'ui/package.json', 'package-lock.json', 'ui/package-lock.json']) {
    const file = join(work, path);
    const data = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(data.version, manifest.version);
    data.version = previous;
    // The synthetic predecessor of a stable build is a prerelease. Its
    // notifier reads the preview tag even when the target uses latest.
    if (path === 'package.json') data.publishConfig.tag = previous.includes('-') ? 'next' : 'latest';
    if (data.packages) for (const name of ['', 'runtime', 'ui']) if (data.packages[name]) data.packages[name].version = previous;
    await writeFile(file, JSON.stringify(data, null, 2) + '\n');
  }
  await writeFile(join(work, 'runtime/src/version.ts'), 'export const VERSION = ' + JSON.stringify(previous) + ';\n');
  // Isolate dependency resolution. No machine-level npm preferences are loaded.
  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: work, timeout: 600_000 });
  await run('npm', ['run', 'build'], { cwd: work, timeout: 600_000 });
  const packed = JSON.parse(await run('npm', ['pack', '--json', '--ignore-scripts'], { cwd: work }));
  assert.equal(packed[0].version, previous);
  return join(work, packed[0].filename);
}

let registry, mode = 'normal', payload, published, advertisedTag = tag;
const requests = [];
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url ?? '');
  requests.push({ method: req.method, path, mode, tag: advertisedTag });
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  if (path === '/release.tgz') {
    res.end(mode === 'damaged' ? payload.subarray(0, 2048) : payload);
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  if (path === '/' + product) {
    res.end(JSON.stringify({ name: product, 'dist-tags': { [advertisedTag]: published.version },
      versions: { [published.version]: published } }));
  } else if (path === '/' + product + '/' + advertisedTag || path === '/' + product + '/' + published.version) {
    res.end(JSON.stringify(published));
  } else { res.statusCode = 404; res.end('{}'); }
});

try {
  await mkdir(home, { mode: 0o700 });
  const prior = await previousTarball();
  payload = await readFile(candidate);
  const previousBytes = await readFile(prior);
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  registry = 'http://127.0.0.1:' + server.address().port;
  env.BUSINESS_WIKI_OSS_NPM_REGISTRY = registry;
  published = { ...manifest, dist: { integrity: integrity(payload), shasum: digest(payload, 'sha1'), tarball: registry + '/release.tgz' } };
  await run('npm', ['install', '-g', '--prefix', join(root, 'prefix'), ...installArgs, '--offline', prior]);
  const old = JSON.parse(await run(cli, ['version']));
  assert.equal(old.name, product);
  assert.notEqual(old.version, manifest.version);
  const oldManifest = JSON.parse(await readFile(join(root, 'prefix', 'lib', 'node_modules', product, 'package.json'), 'utf8'));
  assert.equal(oldManifest.version, old.version);
  const oldTag = oldManifest.publishConfig.tag;
  assert.ok(['next', 'latest'].includes(oldTag));
  assert.equal(old.release_channel, old.version.includes('-') ? 'prerelease' : 'stable');
  assert.equal(oldTag, old.release_channel === 'prerelease' ? 'next' : 'latest',
    'the installed notifier and the published manifest must use the same channel');
  report.previous = { version: old.version, sha256: digest(previousBytes), supplied: Boolean(values.previous),
    kind: values.previous ? 'supplied archive' : 'synthetic same-source build' };
  report.candidate = { version: manifest.version, sha256: digest(payload) };
  const workspaces = ['editorial', 'gallery'].map(name => join(root, name));
  const skills = join(root, 'portable', product);
  const skill = join(skills, 'SKILL.md');
  const lines = [];
  const inWorkspace = (path, ...args) => invoke(['--brain-home', join(path, '.' + product), ...args], { cwd: path });
  const verifyVersion = async version => {
    assert.equal((await invoke(['version'])).version, version);
    assert.equal(JSON.parse(await run(cli, ['version'])).version, version);
    for (const path of workspaces) {
      const status = await inWorkspace(path, 'status');
      assert.equal(status.version, version);
      assert.equal(status.installation.manifest.frontends_mode, 'none');
      assert.equal(status.installation.manifest.scheduler.platform, 'manual');
    }
  };
  const verifyEvidence = async () => {
    for (const [path, word, id] of lines) {
      const item = await inWorkspace(path, 'context', 'source', id);
      assert.ok(item.text.includes(word));
    }
  };
  for (const [index, path] of workspaces.entries()) {
    await mkdir(path);
    await run(cli, ['init', '--workspace', path, '--repos', 'none'], { cwd: path });
    await run(cli, ['install', '--manual-scheduler', '--frontends', 'none',
      ...(index ? ['--skill-directory', skills] : [])], { cwd: path });
    const word = 'BeforeUpgradeProof' + index;
    lines.push([path, word, (await inWorkspace(path, 'remember', word, '--title', 'Before upgrade')).source_id]);
  }
  await verifyVersion(old.version);
  await verifyEvidence();
  passed('previous tarball installed globally in an isolated prefix, two manual instances and a portable Skill');
  // Isolate the old launcher's notification test on its own tag. The upgrade
  // that follows must work even if that tag is absent from the new registry.
  advertisedTag = oldTag;
  const noticeOptions = { BUSINESS_WIKI_OSS_NPM_REGISTRY: registry, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '1' };
  const ui = spawn(launcher, ['ui', '--host', '127.0.0.1', '--port', '0'], {
    cwd: workspaces[0], env: { ...env, ...noticeOptions }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const ready = await new Promise((ok, fail) => {
      let output = '';
      const timer = setTimeout(() => fail(new Error('isolated UI startup timed out')), 20_000);
      ui.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('\n')) { clearTimeout(timer); ok(JSON.parse(output.split('\n')[0])); }
      });
      ui.once('error', fail);
    });
    const info = async () => (await (await fetch(new URL('/api/update-notice', ready.url))).json()).update;
    let notice;
    for (let attempt = 0; attempt < 200 && !notice; attempt++) {
      notice = await info();
      if (!notice) await delay(100);
    }
    assert.equal(notice?.current_version, old.version);
    assert.equal(notice?.available_version, manifest.version);
    assert.equal(requests.filter(item => item.path === '/' + product).length, 1);
    assert.equal(requests.some(item => item.path === '/release.tgz'), false);
    assert.deepEqual(await info(), notice);
    // Run a real pseudo-terminal and verify daily throttling for both the
    // interactive command and the UI. No credentials are loaded.
    const tty = async settings => run('script', process.platform === 'darwin' ?
      ['-q', '/dev/null', launcher, 'version'] : ['-q', '-e', '-c', '"$TEST_LAUNCHER" version', '/dev/null'],
      { env: { ...settings, TEST_LAUNCHER: launcher } });
    const disabled = await tty({ ...noticeOptions, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '0' });
    assert.ok(disabled.includes(old.version) && !disabled.includes(product + ' update'));
    const first = await tty(noticeOptions);
    assert.ok(first.includes(old.version) && first.includes(manifest.version) && first.includes(product + ' update'));
    assert.equal((await tty(noticeOptions)).includes(product + ' update'), false);
    assert.equal(requests.filter(item => item.path === '/' + product).length, 1);
  } finally {
    if (ui.exitCode === null && ui.signalCode === null) {
      const closed = new Promise(ok => ui.once('close', ok));
      ui.kill('SIGTERM');
      await closed;
    }
  }
  await verifyVersion(old.version);
  passed('live UI and interactive terminal share a single background metadata check, opt-out and daily suppression');
  advertisedTag = tag;
  const options = ['update', '--registry', registry, '--package-version', manifest.version, '--keep-update-history'];
  const checked = await invoke([...options, '--check']);
  assert.equal(checked.source, 'npm');
  assert.equal(checked.available_version, manifest.version);
  assert.equal(checked.update_available, true);
  assert.equal(checked.integrity, integrity(payload));
  assert.equal(requests.some(item => item.path === '/release.tgz'), false);
  await verifyVersion(old.version);
  passed('metadata-only check verifies the exact release without installation');
  const offline = createServer();
  await new Promise(ok => offline.listen(0, '127.0.0.1', ok));
  const deadURL = 'http://127.0.0.1:' + offline.address().port;
  await new Promise(ok => offline.close(ok));
  await assert.rejects(invoke(['update', '--registry', deadURL], { env: { npm_config_fetch_retries: '0' } }), /ECONNREFUSED|fetch failed|connection refused/i);
  await verifyVersion(old.version);
  passed('unreachable registry leaves the previous installation intact');
  mode = 'damaged';
  await assert.rejects(invoke(options, { env: { npm_config_cache: join(root, 'damaged-cache'), npm_config_fetch_retries: '0' } }),
    /EINTEGRITY|TAR_BAD_ARCHIVE|TAR_ABORT|unexpected end|integrity checksum failed/i);
  assert.ok(requests.some(item => item.mode === 'damaged' && item.path === '/release.tgz'));
  mode = 'normal';
  await verifyVersion(old.version);
  passed('corrupt tarball is rejected before integration');
  const mismatched = join(root, 'mismatched');
  await run('npm', ['install', '--prefix', mismatched, ...installArgs, '--offline', candidate]);
  const checkout = join(mismatched, 'node_modules', product);
  const file = join(checkout, 'src', 'brainwiki', 'resources', 'runtime-ts', 'runtime-build.json');
  const receipt = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...receipt, distribution: 'unrelated-tool' }));
  const repacked = JSON.parse(await run('npm', ['pack', '--json', '--ignore-scripts'], { cwd: checkout }));
  const originalBytes = payload;
  payload = await readFile(join(checkout, repacked[0].filename));
  published.dist.integrity = integrity(payload);
  published.dist.shasum = digest(payload, 'sha1');
  mode = 'mismatched';
  await assert.rejects(invoke(options, { env: { npm_config_cache: join(root, 'mismatched-cache') } }), /identity differ/);
  assert.ok(requests.some(item => item.mode === 'mismatched' && item.path === '/release.tgz'));
  payload = originalBytes;
  published.dist.integrity = integrity(payload);
  published.dist.shasum = digest(payload, 'sha1');
  mode = 'normal';
  await verifyVersion(old.version);
  passed('valid tarball integrity cannot authorize a runtime from another distribution');
  const original = await readFile(skill, 'utf8');
  const edited = original + '\nLocal note to preserve.\n';
  await writeFile(skill, edited);
  await assert.rejects(invoke(options), /locally modified Skill file/);
  assert.equal(existsSync(journal), false);
  assert.equal(await readFile(skill, 'utf8'), edited);
  await verifyVersion(old.version);
  await verifyEvidence();
  await writeFile(skill, original);
  passed('second-instance installation failure restores both installations and preserves the local edit');
  assert.equal(await run(launcher, options, { interrupt: true }), 'interrupted');
  // Give any already-started installer child time to finish its atomic writes.
  await delay(800);
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).phase, 'installing');
  await assert.rejects(invoke(options), /previous update is incomplete/);
  await assert.rejects(invoke(['update', '--prune-history', '--apply']), /retained snapshot|previous update is incomplete/);
  const recovered = await invoke(['update', '--rollback']);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.restored_version, old.version);
  assert.equal(existsSync(journal), false);
  await verifyVersion(old.version);
  await verifyEvidence();
  passed('forced coordinator interruption, blocked overwrite and recovery from the exact active journal');
  const transaction = await invoke(options);
  assert.equal(transaction.previous_version, old.version);
  assert.equal(transaction.installed_version, manifest.version);
  assert.equal(transaction.active_instances, 2);
  assert.deepEqual(transaction.verified_instances.map(item => item.structural_status), ['healthy', 'healthy']);
  await verifyVersion(manifest.version);
  await verifyEvidence();
  const beforeDefaultCheck = requests.length;
  const current = await invoke(['update', '--check']);
  assert.equal(current.source, 'npm');
  assert.equal(current.registry, registry);
  assert.equal(current.installed_version, manifest.version);
  assert.equal(current.available_version, manifest.version);
  assert.equal(current.integrity, integrity(payload));
  assert.equal(current.update_available, false);
  assert.ok(requests.slice(beforeDefaultCheck).some(item => item.path === '/' + product && item.tag === tag));
  assert.ok(requests.slice(beforeDefaultCheck).every(item => item.path !== '/release.tgz'));
  passed('new launcher checks its default ' + tag + ' tag without fetching another tarball');
  for (const [i, path] of workspaces.entries()) {
    const word = 'AfterUpgradeProof' + i;
    lines.push([path, word, (await inWorkspace(path, 'remember', word, '--title', 'After upgrade')).source_id]);
  }
  await verifyEvidence();
  passed('two-version update verifies both managed instances and the old npm shim');
  const rollback = await invoke(['update', '--rollback']);
  assert.equal(rollback.rolled_back, true);
  assert.equal(rollback.restored_version, old.version);
  assert.equal(rollback.replaced_version, manifest.version);
  await verifyVersion(old.version);
  await verifyEvidence();
  report.evidence_checked = lines.length;
  passed('manual rollback retains old and new evidence in both libraries');
  assert.ok(requests.every(item => item.method === 'GET' && [('/' + product), '/release.tgz'].includes(item.path)));
  report.registry = { host: 'loopback', notification_tag: oldTag, upgrade_tag: tag,
    get_requests: requests.length, paths: [...new Set(requests.map(item => item.path))] };
  if (values['with-git']) {
    const git = (...args) => run('git', args, { cwd: source });
    const revision = (await git('rev-parse', 'HEAD')).trim();
    assert.equal((await git('status', '--porcelain=v1', '--untracked-files=all')).trim(), '', 'Git rehearsal requires an unmodified source revision');
    const remote = pathToFileURL(source).href;
    const gitHome = join(root, 'git-home');
    await mkdir(gitHome);
    const isolated = { ...env, HOME: gitHome };
    const prefix = join(root, 'git-prefix');
    await run('npm', ['install', '-g', '--prefix', prefix, '--install-links=true', ...installArgs,
      'git+' + remote + '#' + revision], { env: isolated, timeout: 600_000 });
    const gitVersion = JSON.parse(await run(join(prefix, 'bin', product), ['version'], { env: isolated }));
    assert.equal(gitVersion.version, manifest.version);
    const gitCheck = await invoke(['update', '--check', '--remote', remote, '--revision', revision]);
    assert.equal(gitCheck.source, 'git');
    assert.equal(gitCheck.candidate_commit, revision);
    const applied = await invoke(['update', '--remote', remote, '--revision', revision], { timeout: 2400000 });
    assert.equal(applied.candidate_commit, revision);
    await verifyVersion(manifest.version);
    await verifyEvidence();
    const reverted = await invoke(['update', '--rollback']);
    assert.equal(reverted.restored_version, old.version);
    await verifyVersion(old.version);
    await verifyEvidence();
    report.git = { revision, direct_install: gitVersion.version, candidate_tests: true, rollback: reverted.restored_version };
    passed('direct Git npm install, pinned Git source build, runtime tests, two-instance upgrade and rollback');
  }
  // Also exercise CLI discovery, linked worktrees, UI, MCP-related defaults,
  // native frontend deferral and the existing previous-tarball smoke path.
  await run(process.execPath, [join(source, 'scripts/smoke-npm.mjs'), candidate, prior], { timeout: 600_000 });
  passed('full clean npm smoke including its previous-package fixture');
  await run('npm', ['uninstall', '-g', '--prefix', join(root, 'prefix'), '--offline', '--ignore-scripts', product]);
  assert.equal(existsSync(cli), false);
  await verifyEvidence();
  passed('global npm removal leaves managed knowledge intact');
  report.passed = true;
  report.finished_at = new Date().toISOString();
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (server.listening) await new Promise(ok => server.close(ok));
  await rm(root, { recursive: true, force: true });
}
