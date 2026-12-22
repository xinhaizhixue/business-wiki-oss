#!/usr/bin/env node
// Clean-room package/update acceptance using a local npm registry fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const tarball = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node scripts/smoke-npm.mjs PACKAGE.tgz');
const bytes = await readFile(tarball);
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const tag = manifest.publishConfig.tag;
assert.equal(tag, manifest.version.includes('-') ? 'next' : 'latest');
const root = await mkdtemp(join(tmpdir(), 'business-wiki-oss-npm-smoke-'));
const env = {
  HOME: root, TMPDIR: root,
  PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  LANG: 'en_US.UTF-8', CI: '1', CLAUDE_CONFIG_DIR: join(root, 'fixture-claude'),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  BUSINESS_WIKI_OSS_MACHINE_HOME: join(root, 'machine'), BUSINESS_WIKI_OSS_REGISTRY: join(root, 'registry.json'),
  BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '0', npm_config_cache: join(root, 'npm-cache'),
  npm_config_userconfig: join(root, 'user.npmrc'), npm_config_globalconfig: join(root, 'global.npmrc'),
  npm_config_fund: 'false', npm_config_audit: 'false', npm_config_update_notifier: 'false',
};
const run = (command, args, cwd = root, input) => new Promise((done, reject) => {
  const child = spawn(command, args, { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (input !== undefined) child.stdin.end(input);
  let stdout = ''; let stderr = '';
  const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('smoke command timeout')); }, 90000);
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', reject);
  child.once('exit', code => { clearTimeout(timer); code === 0 ? done(stdout) : reject(new Error(`${command} ${args.join(' ')} failed (${code}): ${stderr}`)); });
});
let registry;
const server = createServer((req, res) => {
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
  if (req.url === '/release.tgz') { res.end(bytes); return; }
  const version = { ...manifest, dist: { tarball: `${registry}/release.tgz`, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, shasum: createHash('sha1').update(bytes).digest('hex') } };
  const path = decodeURIComponent(req.url ?? '');
  res.setHeader('Content-Type', 'application/json');
  if (path === '/' + manifest.name) res.end(JSON.stringify({ name: manifest.name, 'dist-tags': { [tag]: manifest.version }, versions: { [manifest.version]: version } }));
  else if (path === '/' + manifest.name + '/' + tag || path === '/' + manifest.name + '/' + manifest.version) res.end(JSON.stringify(version));
  else { res.statusCode = 404; res.end('{}'); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
registry = `http://127.0.0.1:${server.address().port}`;
env.npm_config_registry = registry;
env.BUSINESS_WIKI_OSS_NPM_REGISTRY = registry;
try {
  await run('npm', ['install', '--prefix', join(root, 'global'), '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', `--registry=${registry}`, `${manifest.name}@${tag}`]);
  const cli = join(root, 'global', 'node_modules', 'business-wiki-oss', 'bin', 'business-wiki-oss.mjs');
  assert.match(await run(process.execPath, [cli, '--version']), new RegExp(manifest.version.replaceAll('.', '\\.')));
  const checked = JSON.parse(await run(process.execPath, [cli, 'update', '--check', '--registry', registry]));
  assert.equal(checked.source, 'npm');
  assert.equal(checked.registry, registry);
  assert.equal(checked.available_version, manifest.version);
  const updated = JSON.parse(await run(process.execPath, [cli, 'update', '--registry', registry]));
  assert.equal(updated.installed_version, manifest.version);
  const installed = join(root, 'machine', 'bin', 'business-wiki-oss');
  assert.match(await run(installed, ['--version']), /business-wiki-oss/);
  const actualVersion = JSON.parse(await run(installed, ['version']));
  assert.equal(actualVersion.version, manifest.version);
  assert.equal(actualVersion.release_channel, tag === 'latest' ? 'stable' : 'prerelease');
  const current = JSON.parse(await run(installed, ['update', '--check']));
  assert.equal(current.registry, registry);
  assert.equal(current.installed_version, manifest.version);
  assert.equal(current.available_version, manifest.version);
  assert.equal(current.update_available, false);
  assert.equal((await run(actualVersion.runtime.node_executable, ['--version'])).trim(), actualVersion.runtime.node_version);
  const packageRoot = join(root, 'global', 'node_modules', 'business-wiki-oss');
  // Optional released tarball rehearsal. Use separate actual binaries, machine
  // roots and registries so the candidate cannot bootstrap the old fixture.
  if (process.argv[3]) {
    const previous = resolve(process.argv[3]);
    const backup = { ...env };
    const prev = join(root, 'from-previous');
    const fixture = join(prev, 'fixture');
    const home = join(fixture, '.business-wiki-oss');
    await mkdir(fixture, {recursive:true});
    Object.assign(env, {HOME:prev, BUSINESS_WIKI_OSS_MACHINE_HOME:join(prev,'machine'), BUSINESS_WIKI_OSS_REGISTRY:join(prev,'registry.json')});
    try {
      await run('npm',['install','--prefix',prev,'--ignore-scripts','--omit=dev','--omit=optional','--no-audit','--no-fund','--registry='+registry,previous]);
      const old = join(prev,'node_modules','business-wiki-oss');
      const prevVersion = JSON.parse(await readFile(join(old,'package.json'),'utf8')).version;
      assert.notEqual(prevVersion,manifest.version);
      const oldBundle=join(old,'src','brainwiki','resources','runtime-ts','business-wiki-oss.mjs');
      const candidate=join(packageRoot,'src','brainwiki','resources','runtime-ts','business-wiki-oss.mjs');
      const launch=join(prev,'machine','bin','business-wiki-oss');
      await run(process.execPath,[oldBundle,'init','--workspace',fixture,'--repos','none'],fixture);
      await run(process.execPath,[oldBundle,'--brain-home',home,'install','--manual-scheduler','--frontends','none'],fixture);
      const execute=async (...args)=>JSON.parse(await run(launch,['--brain-home',home,...args],fixture));
      assert.equal((await execute('status')).version,prevVersion);
      const prior=await execute('remember','RetainedPreviousWiki91735','--title','Before migration');
      const transaction=JSON.parse(await run(process.execPath,[candidate,'--brain-home',home,'update','--pin-provider','traex',
        '--registry',registry,'--keep-update-history','--package-version',manifest.version],fixture));
      assert.equal(transaction.previous_version,prevVersion);
      assert.equal((await execute('status')).version,manifest.version);
      const migrated=await execute('brief','RetainedPreviousWiki91735','--json','--compact','--no-record');
      assert.ok(migrated.raw_sources.some(item=>item.source_id===prior.source_id));
      const after=await execute('remember','RetainedNewWiki91735','--title','After migration');
      await run(launch,['update','--rollback'],fixture);
      assert.equal((await execute('status')).version,prevVersion);
      assert.equal((await execute('agent')).configured,'traex');
      for (const [id,word] of [[prior.source_id,'RetainedPreviousWiki91735'],[after.source_id,'RetainedNewWiki91735']])
        assert.ok((await execute('context','source',id)).text.includes(word));
      console.log('PASS: released package '+prevVersion+' to '+manifest.version+' to '+prevVersion+' with old and new evidence');
    } finally {Object.assign(env, backup);}
  }
  // A stale global npm entry must follow the newer transactionally installed runtime.
  const receiptDir = join(packageRoot, 'src', 'brainwiki', 'resources', 'runtime-ts');
  const bundle = join(receiptDir, 'business-wiki-oss.mjs');
  const receiptFile = join(receiptDir, 'runtime-build.json');
  const packagedReceipt = JSON.parse(await readFile(receiptFile, 'utf8'));
  const sample = 'console.log("OLD_PACKAGE_RUNTIME");';
  const setSample = async version => {
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ ...manifest, version }));
    await writeFile(bundle, sample);
    await writeFile(receiptFile, JSON.stringify({ ...packagedReceipt, version, sha256: createHash('sha256').update(sample).digest('hex') }));
  };
  await setSample('0.0.1');
  assert.match(await run(process.execPath, [cli, '--version']), new RegExp(manifest.version.replaceAll('.', '\\.')));
  const managedBuild = join(root, 'machine', 'runtime', 'resources', 'runtime-ts', 'runtime-build.json');
  const managedReceipt = JSON.parse(await readFile(managedBuild, 'utf8'));
  await writeFile(managedBuild, JSON.stringify({ ...managedReceipt, distribution: 'unrelated-tool' }));
  assert.match(await run(process.execPath, [cli, '--version']), /OLD_PACKAGE_RUNTIME/);
  await writeFile(managedBuild, JSON.stringify(managedReceipt));
  await setSample('99.0.0');
  assert.match(await run(process.execPath, [cli, '--version']), /OLD_PACKAGE_RUNTIME/);
  await writeFile(bundle, sample + ' // changed');
  await assert.rejects(run(process.execPath, [cli, '--version']), /integrity check failed/);
  await mkdir(join(root, 'workspace'));
  await run('git', ['init', '-q', join(root, 'workspace')]);
  await run(installed, ['init', '--workspace', join(root, 'workspace'), '--repos', 'none']);
  assert.equal((await run('git', ['check-ignore', '.business-wiki-oss/.gitignore'], join(root, 'workspace'))).trim(), '.business-wiki-oss/.gitignore');
  const ws = join(root, 'workspace');
  // Explicit install sees the test CLI. It disappears, including its own
  // settings, before the managed upgrade begins. No external account is used.
  const configPath = join(ws, '.business-wiki-oss', 'config.json');
  const profile = JSON.parse(await readFile(configPath, 'utf8'));
  const removable = join(root, 'fixture-claude-command');
  profile.claude = { ...profile.claude, executable: removable };
  // Keep native-tool auto-detection inside this fixture, even on machines
  // with desktop installations outside PATH.
  for (const agent of ['codex', 'traex']) profile[agent] = { ...profile[agent], executable: join(root, agent + '-not-installed') };
  await writeFile(removable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(configPath, JSON.stringify(profile));
  await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'install', '--manual-scheduler']);
  const actualStatus = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'status']));
  assert.deepEqual(actualStatus.runtime, actualVersion.runtime);
  const originalFrontends = actualStatus.installation.manifest.frontends;
  assert.ok(originalFrontends.includes('claude'));
  const registration = actualStatus.installation.manifest.hooks.find(record => record.frontend === 'claude');
  const hook = registration.installed.find(item => item.event === 'UserPromptSubmit');
  assert.ok(hook.command.endsWith("hook --event 'UserPromptSubmit' --agent claude --managed"));
  const invokeManaged = cwd => run(installed,
    ['hook', '--event', 'UserPromptSubmit', '--agent', 'claude', '--managed'], cwd,
    JSON.stringify({ cwd, session_id: 'enrollment', prompt: 'Synthetic managed Hook test.' }));
  assert.equal(JSON.parse(await invokeManaged(ws)).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  await readFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json'));
  await rm(removable);
  await rm(env.CLAUDE_CONFIG_DIR, { recursive: true });
  await assert.rejects(run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'install',
    '--manual-scheduler', '--frontends', originalFrontends.join(',')]), /Agent executable was not found for: claude/);
  const context = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'brief', 'inspect this workspace', '--no-record', '--json'], ws));
  assert.ok(context.task_context.id.startsWith('context-'));
  assert.ok(Array.isArray(context.task_context.gaps));
  const searched = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'search', 'inspect this workspace', '--no-record', '--json'], ws));
  assert.ok(Array.isArray(searched.pages));
  assert.equal(searched.task_context.id, context.task_context.id);
  assert.match(searched.markdown, /Task applicability/);
  await run('git', ['config', 'user.name', 'Package fixture'], ws);
  await run('git', ['config', 'user.email', 'fixture@example.invalid'], ws);
  await run('git', ['remote', 'add', 'origin', 'git@code.example:team/package-fixture.git'], ws);
  await run('git', ['commit', '-qm', 'initial', '--allow-empty'], ws);
  const linked = join(root, 'linked-worktree');
  await run('git', ['worktree', 'add', '-q', '--detach', linked], ws);
  const registryBefore = await readFile(env.BUSINESS_WIKI_OSS_REGISTRY);
  const linkedContext = JSON.parse(await run(installed, ['--registered-cwd', linked, 'brief', 'inspect this workspace', '--no-record', '--json'], root));
  assert.equal(linkedContext.task_context.cwd_subject, 'repo:code.example/team/package-fixture');
  assert.deepEqual(await readFile(env.BUSINESS_WIKI_OSS_REGISTRY), registryBefore);
  await assert.rejects(run(installed, ['--registered-cwd', root, 'brief', 'inspect this workspace', '--no-record'], ws), /no registered Business Wiki instance/);
  const recorded = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'brief', 'inspect this workspace', '--json'], ws));
  assert.ok(recorded.trace_id);
  assert.ok(recorded.markdown.includes(`Trace: ${recorded.trace_id}`));
  const value = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'value', '--assess', '--limit', '1'], ws));
  assert.equal(value.automatic.helpful_rate, null);
  assert.equal(value.automatic.unknown_count, 1);
  assert.equal(value.assessment.reason, 'awaiting-session-evidence');
  const indexStatus = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'context', 'status']));
  assert.equal(indexStatus.pages, 0);
  const preview = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'context', 'index', '--preview']));
  assert.equal(preview.indexed, 0);
  assert.equal(preview.reason, 'index-current');
  const emptyBackfill = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'coverage', 'backfill', '--max-windows', '1']));
  assert.equal(emptyBackfill.windows_processed, 0);
  assert.equal(emptyBackfill.complete, true);
  const longPath = join(root, 'long-source.txt');
  await writeFile(longPath, 'ordinary source text '.repeat(4000) + 'SMOKE_TAIL_91735');
  const imported = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'add', longPath]));
  const sourceTail = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'context', 'source', imported.sources[0].source_id, '--offset', '80000']));
  assert.match(sourceTail.text, /SMOKE_TAIL_91735/);
  assert.equal(sourceTail.next_offset, null);
  const selectedTail = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'context', 'source', imported.sources[0].source_id, '--query', 'SMOKE_TAIL_91735', '--max-chars', '4000']));
  assert.ok(selectedTail.offset > 70000);
  assert.match(selectedTail.text, /SMOKE_TAIL_91735/);
  const quotePath = join(root, 'quote-request.json');
  await writeFile(quotePath, JSON.stringify({ query: 'SMOKE_TAIL_91735', citations: [{ source_id: imported.sources[0].source_id, quote: 'SMOKE_TAIL_91735' }] }));
  const quoteCheck = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'citation', 'verify', '--file', quotePath]));
  assert.equal(quoteCheck.passed, true);
  assert.equal(quoteCheck.semantic_support, 'not_assessed');
  await writeFile(quotePath, JSON.stringify({ query: 'SMOKE_TAIL_91735', citations: [{ source_id: imported.sources[0].source_id,
    offset: selectedTail.offset, end_offset: selectedTail.offset + selectedTail.text.length, content_fingerprint: selectedTail.content_fingerprint }] }));
  const selectedQuote = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'citation', 'verify', '--file', quotePath]));
  assert.equal(selectedQuote.passed, true);
  assert.equal(selectedQuote.citations[0].quote, selectedTail.text);
  assert.ok(Array.isArray(JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'coverage'])).recent));
  const goldPath = join(root, 'gold.json');
  await writeFile(goldPath, JSON.stringify({version: 1, name: 'package negative fixture', gates: {min_claims: 0,
    claim_citation_coverage: 0, claim_evidence_resolvability: 0, all_claim_evidence_resolvable_rate: 0,
    page_citation_resolvability: 0}, cases: [{id: 'no-result', query: 'zzunfindable91735', expected_empty: true, answerable: false}]}));
  const template = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'eval', '--gold', goldPath, '--answer-template']));
  assert.equal(template.cases[0].review, null);
  const evaluation = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'eval', '--gold', goldPath]));
  assert.equal(evaluation.format, 2);
  assert.equal(evaluation.answers.status, 'not_assessed');
  assert.equal('fully_supported_claim_rate' in evaluation.evidence, false);
  const plaintext = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'remember', 'password=Smoke-Only-729', '--title', 'Plaintext fixture', '--allow-plaintext']));
  assert.equal(plaintext.plaintext_authorized, true);
  const normal = JSON.parse(await run(installed, ['--brain-home', join(ws, '.business-wiki-oss'), 'remember', 'password=Smoke-Only-729', '--title', 'Redacted fixture']));
  assert.equal(normal.plaintext_authorized, false);
  assert.notEqual(plaintext.source_id, normal.source_id);
  const home = join(ws, '.business-wiki-oss');
  const other = join(root, 'independent');
  await mkdir(other);
  await run(installed, ['init', '--workspace', other, '--repos', 'none']);
  const second = ['--brain-home', join(other, '.business-wiki-oss')];
  await run(installed, [...second, 'install', '--manual-scheduler', '--frontends', 'none']);
  await run(installed, [...second, 'agent', '--provider', 'claude']);
  assert.equal((await invokeManaged(other)).trim(), '');
  await assert.rejects(run(installed, ['update', '--pin-provider', 'traex', '--registry', registry]), /explicit --brain-home/);
  const activeUpdate = JSON.parse(await run(installed, ['--brain-home', home, 'update', '--registry', registry,
    '--pin-provider', 'traex', '--keep-update-history']));
  assert.equal(activeUpdate.active_instances, 2);
  const refreshed = JSON.parse(await run(installed, ['--brain-home', home, 'status'])).installation;
  assert.deepEqual(refreshed.manifest.frontends, originalFrontends);
  assert.deepEqual(refreshed.manifest.deferred_frontends, ['claude']);
  assert.deepEqual(refreshed.frontend_status.unavailable, ['claude']);
  assert.equal((await invokeManaged(ws)).trim(), '');
  assert.ok(activeUpdate.verified_instances.some(v=>v.frontend_status.unavailable.includes('claude')));
  await assert.rejects(readFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(env.CLAUDE_CONFIG_DIR, 'skills', 'business-wiki-oss', 'SKILL.md')), { code: 'ENOENT' });
  assert.equal(activeUpdate.pinned_provider, 'traex');
  assert.equal(activeUpdate.history_preserved, true);
  assert.deepEqual(activeUpdate.verified_instances.map(item=>item.structural_status), ['healthy','healthy']);
  const checkProviders = async () => {
    const main = JSON.parse(await run(installed, ['--brain-home', home, 'agent']));
    assert.deepEqual(main.allowed, ['traex']);
    assert.equal(main.fallback_allowed, false);
    assert.equal(main.models.traex.mode, 'inherit');
    assert.equal(JSON.parse(await run(installed, [...second, 'agent'])).configured, 'claude');
  };
  await checkProviders();
  const compact = JSON.parse(await run(installed, ['--brain-home', home, 'brief', 'SMOKE_TAIL_91735', '--compact', '--no-record', '--json']));
  assert.equal(compact.project_context.rules_path, 'task_context.entries');
  assert.equal(compact.compact, true);
  const footprint = JSON.parse(await run(installed, ['--brain-home', home, 'storage', '--status']));
  assert.ok(footprint.footprint.allocated_bytes.database > 0);
  const after = JSON.parse(await run(installed, ['--brain-home', home, 'remember', 'SmokeNewEvidence91735', '--title', 'After upgrade']));
  const rollback = JSON.parse(await run(installed, ['update', '--rollback']));
  assert.equal(rollback.rolled_back, true);
  const rolled = JSON.parse(await run(installed, ['--brain-home', home, 'status'])).installation;
  assert.deepEqual(rolled.manifest.frontends, originalFrontends);
  assert.equal(rolled.manifest.deferred_frontends, undefined);
  await assert.rejects(readFile(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), { code: 'ENOENT' });
  await checkProviders();
  const survived = JSON.parse(await run(installed, ['--brain-home', home, 'context', 'source', after.source_id]));
  assert.match(survived.text, /SmokeNewEvidence91735/);
  assert.equal(activeUpdate.installed_version, manifest.version);
  const reminder = await run(installed, ['hook', '--event', 'UserPromptSubmit', '--agent', 'codex'], ws,
    JSON.stringify({ cwd: ws, session_id: 'smoke-recall', prompt: 'PRIVATE_SMOKE_PROMPT: continue the task' }));
  assert.equal(JSON.parse(reminder).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.ok(Buffer.byteLength(reminder) < 2048);
  assert.ok(!reminder.includes('PRIVATE_SMOKE_PROMPT'));
  await writeFile(join(root, 'machine', 'update-notice.json'), JSON.stringify({ registry, version: '99.0.0', checked_at: Date.now(), attempted_at: Date.now() }));
  const ui = spawn(installed, ['ui', '--host', '127.0.0.1', '--port', '0'], { cwd: ws, env: { ...env, BUSINESS_WIKI_OSS_UPDATE_NOTIFY: '1', BUSINESS_WIKI_OSS_NPM_REGISTRY: registry }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const ready = await new Promise((done, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('UI readiness timeout')), 10000);
      ui.stdout.on('data', chunk => { output += chunk; if (output.includes('\n')) { clearTimeout(timer); done(JSON.parse(output.split('\n')[0])); } });
      ui.once('error', reject);
    });
    assert.ok(new URL(ready.url).searchParams.get('workspace'));
    const modules = new Set(['/app.js','/lark-sharing.js','/docs.js']);
    const origin = new URL(ready.url).origin;
    for (const path of modules) {
      const file = await fetch(origin + path);
      assert.equal(file.status, 200, path);
      assert.match(file.headers.get('content-type') ?? '', /javascript/);
      const source = await file.text();
      for (const match of source.matchAll(/(?:from\s*|import\s*\(?\s*)["'](\.\.?\/[^"']+\.js)["']/g)) {
        modules.add(new URL(match[1], origin + path).pathname);
      }
    }
    assert.equal((await fetch(origin + '/chunks/unbuilt-00000000.js')).status, 404);
    const notice = await (await fetch(`http://127.0.0.1:${ready.port}/api/update-notice`)).json();
    assert.equal(notice.update.available_version, '99.0.0');
    assert.equal(notice.update.current_version, manifest.version);
    const instances = await (await fetch(`http://127.0.0.1:${ready.port}/api/instances`)).json();
    assert.equal(instances.selected_instance_id, ready.selected_instance_id);
  } finally { ui.kill('SIGTERM'); await new Promise(done => ui.once('exit', done)); }
  console.log(`PASS: npm install, two-instance pin and rollback retaining evidence, compact query, storage, global entry follows managed release, init/install, task context/index commands, cwd UI selection and update notification (${manifest.version})`);
} finally {
  await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true });
}
