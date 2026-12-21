import { spawnSync } from "node:child_process";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { RELEASE_CHANNEL, isNewerVersion, releaseRegistry, updateGitSource } from "./release-channel.js";
import { structuralHealth } from "./structural-health.js";
import { refreshInstance } from "./bootstrap.js";
import { loadConfig, pathContains } from "./config.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { installMachineLauncher, machineHome, setProviderUnderLease } from "./installer.js";
import { ExclusiveLease } from "./lease.js";
import { activeInstances, instanceId, registryPath } from "./registry.js";
import { assertSchedulerOwnership, installScheduler, schedulerStatus, uninstallScheduler } from "./scheduler.js";
import { Store } from "./store.js";
import { rehydrateAllArchives } from "./physical-storage.js";
import { atomicWrite, redactText, refreshWakeSignal, sha256, utcNow } from "./util.js";
import { activeUpdateIntent, beginUpdateIntent, clearUpdateIntent } from "./update-intent.js";

type JsonObject = Record<string, unknown>;

interface SnapshotEntry {
  target: string;
  snapshot: string;
  existed: boolean;
  directory: boolean;
  strategy?: "copy" | "preserve-compatible-database";
  bytes?: number;
}

interface UpdateCandidate {
  commit: string;
  version: string;
  resources: string;
  bundle: string;
  database_compatibility: string;
}

interface UpdateSnapshot {
  format: 1;
  distribution: string;
  created_at: string;
  entries: SnapshotEntry[];
  instances: Array<{ brain_home: string; scheduler: JsonObject; frontends: string[]; frontends_mode?: "none" | "native"; skill_directory?: string }>;
  installed_version: string;
  candidate_version: string;
  candidate_commit: string;
}

export interface UpdateOptions {
  remote?: string;
  revision?: string;
  packageVersion?: string;
  registry?: string;
  check?: boolean;
  rollback?: boolean;
  keepHistory?: boolean;
  pinProvider?: {brainHome: string; provider: "traex" | "codex" | "claude"};
  skipCandidateTests?: boolean;
  waitSeconds?: number;
}

export async function pruneUpdateHistory(options: { apply?: boolean; keep?: number } = {}): Promise<Record<string, unknown>> {
  const keep = Math.max(1, Math.min(Math.trunc(options.keep ?? 1) || 1, 3));
  const directories = historyDirectories();
  const completed = directories.filter(isRollbackCandidate);
  const retained = completed.slice(0, keep);
  const retainedSet = new Set(retained);
  const removed = directories.filter((path) => !retainedSet.has(path));
  const databaseBytes = removed.reduce((total, path) => {
    const snapshot = readJson(join(path, "snapshot.json"));
    const entries = Array.isArray(snapshot.entries) ? snapshot.entries as JsonObject[] : [];
    return total + entries
      .filter((entry) => String(entry.target ?? "").endsWith("/state/wiki.db"))
      .reduce((subtotal, entry) => {
        const snapshotPath = String(entry.snapshot ?? "");
        try {
          return subtotal + (snapshotPath && existsSync(snapshotPath) ? statSync(snapshotPath).size : Number(entry.bytes ?? 0));
        } catch {
          return subtotal;
        }
      }, 0);
  }, 0);
  const plan = {
    preview_only: !options.apply,
    safe_to_apply: !existsSync(join(updateRoot(), "active.json")) && retained.length > 0 && retained.every(isRollbackCandidate),
    keep,
    retained: retained.map((path) => ({ path, complete: existsSync(join(path, "complete.json")) })),
    remove_count: removed.length,
    remove_sample: removed.slice(0, 5),
    database_snapshot_bytes_to_remove: databaseBytes,
  };
  if (!options.apply) return plan;
  if (!plan.safe_to_apply) throw new Error("update history pruning requires at least one retained snapshot");
  const lease = new ExclusiveLease(join(updateRoot(), "update.lock"), "Business Wiki update");
  return lease.run(async () => {
    assertNoPendingRecovery();
    if (!retained.every(isRollbackCandidate)) throw new Error("update history changed. Preview again before applying");
    for (const path of removed) {
      const expectedParent = resolve(updateRoot(), "history");
      const target = resolve(path);
      if (dirname(target) !== expectedParent || !existsSync(join(target, "snapshot.json"))) throw new Error(`unsafe update history path: ${target}`);
      rmSync(target, { recursive: true, force: true });
    }
    return { ...plan, preview_only: false, applied: true, removed: removed.length };
  });
}

export function databaseSnapshotStrategy(
  compatibility: string,
  databaseBytes: number,
  configuredLimit = 4 * 1024 * 1024 * 1024,
): "copy" | "preserve-compatible-database" {
  const limit = Math.max(256 * 1024 * 1024, Number(configuredLimit) || 4 * 1024 * 1024 * 1024);
  return compatibility === "backward-compatible-additive-v1" && databaseBytes > limit
    ? "preserve-compatible-database"
    : "copy";
}

export async function acquireWithWait(lease: ExclusiveLease, label: string, waitSeconds: number, kind = "Worker"): Promise<void> {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let lastNotice = 0;
  for (;;) {
    try {
      lease.acquire();
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(`another Business Wiki ${kind}`) || Date.now() >= deadline) throw error;
      if (Date.now() - lastNotice >= 5_000) {
        process.stderr.write(`Business Wiki update: preempting ${label} ${kind} safely…\n`);
        lastNotice = Date.now();
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
  }
}

// The failing TAP case may be thousands of lines before the summary. Keep
// the first failure names, without printing a full test log or its fixtures.
export function candidateFailureDetail(stdout: string, stderr: string): string {
  const failed = stdout.match(/^not ok \d+ - [^\r\n]+/gm);
  const tail = redactText(stderr || stdout);
  if (!failed?.length) return tail.slice(-4000);
  const cases = failed.slice(0, 4).map(line => redactText(line).slice(0, 240)).join("\n");
  return `${tail.slice(-3000)}\n${cases}`;
}

function run(
  executable: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 300_000,
    maxBuffer: 16 * 1024 * 1024,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const value = { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: [result.stderr, result.error?.message].filter(Boolean).join("\n") };
  if (!options.allowFailure && value.status !== 0) {
    throw new Error(`${basename(executable)} ${args.join(" ")} failed: ${candidateFailureDetail(value.stdout, value.stderr)}`);
  }
  return value;
}

function executable(name: string): string {
  const result = run("/usr/bin/env", ["sh", "-c", `command -v '${name.replaceAll("'", "")}'`], { allowFailure: true, timeoutMs: 5_000 });
  const path = result.stdout.trim();
  if (result.status !== 0 || !path) throw new Error(`${name} executable was not found`);
  return path;
}

function readJson(path: string): JsonObject {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
  } catch {
    return {};
  }
}

function installedVersion(): string {
  const home = machineHome();
  const runtimeReceipt = readJson(join(home, "runtime", "resources", "runtime-ts", "runtime-build.json"));
  const receiptVersion = String(runtimeReceipt.version ?? "").trim();
  if (runtimeReceipt.distribution === RELEASE_CHANNEL.package && receiptVersion) return receiptVersion;
  const launcher = readJson(join(home, ".business-wiki-oss-launcher.json"));
  return launcher.owner === RELEASE_CHANNEL.package ? String(launcher.version ?? "unknown") : "unknown";
}

function gitCheckout(remote: string, revision: string, target: string): UpdateCandidate {
  const git = executable("git");
  const clone = run(git, ["clone", "--filter=blob:none", "--no-checkout", "--", remote, target], { timeoutMs: 300_000, allowFailure: true });
  if (clone.status !== 0) throw new Error(`git clone failed: ${redactText(clone.stderr).slice(-3000)}`);
  const fetch = run(git, ["fetch", "--depth", "1", "origin", revision], { cwd: target, timeoutMs: 300_000, allowFailure: true });
  if (fetch.status !== 0) {
    const direct = run(git, ["rev-parse", "--verify", revision], { cwd: target, allowFailure: true });
    if (direct.status !== 0) throw new Error(`git fetch ${revision} failed: ${redactText(fetch.stderr).slice(-3000)}`);
  }
  run(git, ["checkout", "--detach", fetch.status === 0 ? "FETCH_HEAD" : revision], { cwd: target });
  const commit = run(git, ["rev-parse", "HEAD"], { cwd: target }).stdout.trim();
  const packageDocument = readJson(join(target, "package.json"));
  const version = String(packageDocument.version ?? "unknown");
  if (packageDocument.name !== RELEASE_CHANNEL.package || !PACKAGE_VERSION.test(version)) {
    throw new Error("Git candidate belongs to a different distribution or has an invalid version");
  }
  const receipt = readJson(join(target, "src", "brainwiki", "resources", "runtime-ts", "runtime-build.json"));
  return {
    commit,
    version,
    resources: join(target, "src", "brainwiki", "resources"),
    bundle: join(target, "src", "brainwiki", "resources", "runtime-ts", "business-wiki-oss.mjs"),
    database_compatibility: String(receipt.database_compatibility ?? "unknown"),
  };
}

export function candidateTestArguments(): string[] {
  return ["--prefix", "runtime", "run", "test"];
}

export function candidateValidationEnvironment(checkout: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Checkout and npm candidates both live under a private disposable root.
  // Build scripts and tests must not inherit the user's registry, auth profiles,
  // model credentials, launchers or update settings.
  const home = join(dirname(checkout), ".candidate-home");
  return {
    HOME: home,
    PATH: base.PATH ?? dirname(process.execPath),
    LANG: base.LANG ?? "en_US.UTF-8",
    TMPDIR: home,
    CI: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    npm_config_userconfig: join(home, "empty-user.npmrc"),
    npm_config_globalconfig: join(home, "empty-global.npmrc"),
    npm_config_registry: RELEASE_CHANNEL.registry,
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
    BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: join(checkout, "src", "brainwiki", "resources"),
  };
}

function prepareValidationEnvironment(checkout: string): NodeJS.ProcessEnv {
  const environment = candidateValidationEnvironment(checkout);
  mkdirSync(environment.HOME!, { recursive: true, mode: 0o700 });
  return environment;
}

export function finalizeCandidateLauncher(candidate: { bundle: string; resources: string; version: string }): Record<string, unknown> {
  return installMachineLauncher({ bundle: candidate.bundle, resources: candidate.resources, version: candidate.version });
}

export function installCandidateInstance(candidate: { bundle: string; resources: string }, config: BusinessWikiConfig, manual: boolean, frontends: string, skillDirectory?: string): void {
  // Execute migrations/integration with candidate code, not the updater's old schema.
  run(realpathSync(process.execPath), ["--no-warnings", candidate.bundle, "--brain-home", config._brain_home, "install", "--frontends", frontends, ...(manual ? ["--manual-scheduler"] : []), ...(skillDirectory ? ["--skill-directory", skillDirectory] : [])], {
    cwd: config._workspace_root, timeoutMs: 180_000,
    env: { ...process.env, BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: candidate.resources },
  });
}

function validateCandidate(checkout: string, skipTests: boolean): string {
  const npm = executable("npm");
  // The installed launcher exports its own resource directory. Candidate
  // tests spawn the candidate bundle, so they must inherit the candidate
  // assets rather than silently reading the currently installed UI/schemas.
  const environment = prepareValidationEnvironment(checkout);
  process.stderr.write("Business Wiki update: installing candidate dependencies…\n");
  run(npm, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: checkout, timeoutMs: 600_000, env: environment });
  process.stderr.write("Business Wiki update: type-checking and building candidate…\n");
  run(npm, ["run", "check"], { cwd: checkout, timeoutMs: 600_000, env: environment });
  run(npm, ["run", "build"], { cwd: checkout, timeoutMs: 600_000, env: environment });
  if (!skipTests) {
    process.stderr.write("Business Wiki update: running TypeScript runtime tests…\n");
    run(npm, candidateTestArguments(), { cwd: checkout, timeoutMs: 900_000, env: environment });
  }
  return validatePackagedCandidate(checkout);
}

function validatePackagedCandidate(checkout: string): string {
  const environment = prepareValidationEnvironment(checkout);
  const bundle = join(checkout, "src", "brainwiki", "resources", "runtime-ts", "business-wiki-oss.mjs");
  const receipt = readJson(join(checkout, "src", "brainwiki", "resources", "runtime-ts", "runtime-build.json"));
  const manifest = readJson(join(checkout, "package.json"));
  if (manifest.name !== RELEASE_CHANNEL.package || receipt.distribution !== manifest.name ||
      receipt.output !== basename(bundle) || receipt.version !== manifest.version) {
    throw new Error("candidate package and runtime identity differ");
  }
  if (!existsSync(bundle) || !lstatSync(bundle).isFile() || receipt.sha256 !== sha256(readFileSync(bundle))) {
    throw new Error("candidate runtime build receipt failed integrity validation");
  }
  const smoke = run(realpathSync(process.execPath), ["--no-warnings", bundle, "version"], { cwd: checkout, timeoutMs: 30_000, env: environment });
  const value = JSON.parse(smoke.stdout) as JsonObject;
  if (value.primary_runtime !== "typescript" || value.name !== manifest.name || value.version !== manifest.version) {
    throw new Error("candidate smoke did not start the expected TypeScript release");
  }
  return String(receipt.database_compatibility ?? "unknown");
}

const NPM_PACKAGE = RELEASE_CHANNEL.package;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

export function npmRelease(selector: string, registry: string): { version: string; integrity: string } {
  if (!PACKAGE_VERSION.test(selector) && !DIST_TAG.test(selector)) throw new Error("package version must be an exact version or dist-tag");
  // Never inherit an unrelated project's .npmrc from the user's current directory.
  const source = releaseRegistry(registry)!;
  const cwd = mkdtempSync(join(tmpdir(), "business-wiki-oss-metadata-"));
  try {
    const result = run(executable("npm"), ["view", `${NPM_PACKAGE}@${selector}`, "--json", `--registry=${source}`, "--no-update-notifier"], { cwd, timeoutMs: 60_000 });
    const metadata = JSON.parse(result.stdout) as { name?: string; version?: string; dist?: { integrity?: string } };
    if (metadata.name !== NPM_PACKAGE || !metadata.version || !PACKAGE_VERSION.test(metadata.version) ||
        (PACKAGE_VERSION.test(selector) && selector !== metadata.version) ||
        !metadata.dist?.integrity || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(metadata.dist.integrity)) {
      throw new Error("npm release metadata lacks the expected package, version or SHA-512 integrity");
    }
    return { version: metadata.version, integrity: metadata.dist.integrity };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function npmCandidate(target: string, release: { version: string; integrity: string }, registry: string): UpdateCandidate {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  target = realpathSync(target);
  // npm verifies registry integrity; installation scripts and optional build dependencies
  // are unnecessary for the prebuilt, single-file runtime.
  run(executable("npm"), ["install", "--prefix", target, "--ignore-scripts", "--package-lock=true", "--lockfile-version=3", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund", `--registry=${registry}`, `${NPM_PACKAGE}@${release.version}`], { timeoutMs: 300_000, cwd: target });
  const checkout = join(target, "node_modules", "business-wiki-oss");
  const manifest = readJson(join(checkout, "package.json"));
  const lock = readJson(join(target, "package-lock.json"));
  const packages = lock.packages as Record<string, JsonObject> | undefined;
  if (manifest.name !== NPM_PACKAGE || manifest.version !== release.version || packages?.["node_modules/business-wiki-oss"]?.integrity !== release.integrity) throw new Error(`installed npm package differs from the selected release (name=${String(manifest.name)}, version=${String(manifest.version)}, integrity=${String(packages?.["node_modules/business-wiki-oss"]?.integrity)})`);
  const compatibility = validatePackagedCandidate(checkout);
  const resources = join(checkout, "src", "brainwiki", "resources");
  return { version: release.version, commit: `npm:${NPM_PACKAGE}@${release.version}#${release.integrity}`, resources, bundle: join(resources, "runtime-ts", "business-wiki-oss.mjs"), database_compatibility: compatibility };
}

function exactCopy(target: string, snapshotRoot: string, name: string, entries: SnapshotEntry[], options: { preserveCompatibleDatabase?: boolean } = {}): void {
  const snapshot = join(snapshotRoot, name);
  const existed = existsSync(target);
  let directory = false;
  let bytes = 0;
  if (existed) {
    const metadata = lstatSync(target);
    if (metadata.isSymbolicLink()) throw new Error(`refusing to snapshot symlink: ${target}`);
    directory = metadata.isDirectory();
    bytes = metadata.isFile() ? metadata.size : 0;
    if (options.preserveCompatibleDatabase && metadata.isFile()) {
      entries.push({ target, snapshot: "", existed, directory: false, strategy: "preserve-compatible-database", bytes });
      return;
    }
    mkdirSync(dirname(snapshot), { recursive: true, mode: 0o700 });
    if (directory) cpSync(target, snapshot, { recursive: true, errorOnExist: true });
    else copyFileSync(target, snapshot, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
  }
  entries.push({ target, snapshot, existed, directory, strategy: "copy", bytes });
}

function integrationTargets(): string[] {
  return [
    join(homedir(), ".trae", "cli", "hooks.json"),
    join(homedir(), ".trae", "traecli.toml"),
    join(homedir(), ".trae", "skills", "business-wiki-oss"),
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "skills", "business-wiki-oss"),
    join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    join(homedir(), ".codex", "hooks.json"),
    join(homedir(), ".codex", "config.toml"),
    join(homedir(), ".codex", "skills", "business-wiki-oss"),
    join(homedir(), ".agents", "skills", "business-wiki-oss"),
  ];
}

/** The main file alone need not include committed WAL frames. Copy one
 * consistent SQLite snapshot without interrupting foreground readers. For
 * additive upgrades the copy is a recovery artifact only: reverting code
 * must never replace the live database with yesterday's evidence. */
async function snapshotDatabase(target:string, root:string, name:string, entries:SnapshotEntry[], compatible:boolean):Promise<void> {
  const info=lstatSync(target);
  if (!info.isFile()) throw new Error("database must be a regular file");
  const path=join(root,name);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  if (existsSync(path)) throw new Error("update database snapshot already exists");
  const db=new DatabaseSync(target,{readOnly:true});
  try {
    db.exec("BEGIN");
    db.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    await backup(db,path,{rate:2048});
    db.exec("COMMIT");
  } finally { db.close(); }
  chmodSync(path,0o600);
  entries.push({target,snapshot:path,existed:true,directory:false,bytes:statSync(path).size,
    strategy:compatible ? "preserve-compatible-database" : "copy"});
}

const INSTANCE_FILES = ["config.json", "state/wiki.db", "state/install.json", "state/installation.json", "state/scheduler.json", "state/agent-runtime-environment.json", "state/agent-runtime-environment-traex-last.json", "state/agent-runtime-environment-codex-last.json", "state/agent-runtime-environment-claude-last.json", "state/agent-environment.json", "prompts", "schema", "automation", "bin"];

function portableSkillTarget(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("invalid portable Skill installation directory");
  const directory = resolve(value);
  if (existsSync(directory)) {
    const marker = readJson(join(directory, ".business-wiki-oss-managed.json"));
    if (!lstatSync(directory).isDirectory() || marker.owner !== RELEASE_CHANNEL.package || marker.integration !== "skill-and-cli") {
      throw new Error("refusing to snapshot an unmanaged portable Skill directory");
    }
  }
  return directory;
}

export async function createUpdateSnapshot(
  root: string,
  configs: BusinessWikiConfig[],
  candidate: UpdateCandidate,
  schedulerReceipts: Map<string, JsonObject>,
): Promise<UpdateSnapshot> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const entries: SnapshotEntry[] = [];
  exactCopy(join(machineHome(), "runtime"), root, "machine/runtime", entries);
  exactCopy(join(machineHome(), "bin"), root, "machine/bin", entries);
  exactCopy(join(machineHome(), ".business-wiki-oss-launcher.json"), root, "machine/launcher-manifest.json", entries);
  exactCopy(registryPath(), root, "registry/instances.json", entries);
  const installations = configs.map(config => readJson(join(config._brain_home, "state", "install.json")));
  // A CLI-only installation never touches native Agent integrations, including
  // during rollback. Mixed installations still protect their native targets.
  const targets = new Set(installations.some(install => install.frontends_mode !== "none") ? integrationTargets() : []);
  for (const install of installations) {
    if (install.skill_directory === undefined) continue;
    targets.add(portableSkillTarget(install.skill_directory));
  }
  for (const [index, target] of [...targets].entries()) exactCopy(target, root, `integrations/${index}`, entries);
  for (const [index, config] of configs.entries()) {
    const prefix = `instances/${index}`;
    for (const relativePath of INSTANCE_FILES) {
      const target = join(config._brain_home, relativePath);
      const copyLimit = Math.max(256 * 1024 * 1024, Number((config.update as JsonObject | undefined)?.database_snapshot_copy_limit_bytes ?? 4 * 1024 * 1024 * 1024));
      const preserveDatabase = relativePath === "state/wiki.db"
        && existsSync(target)
        && databaseSnapshotStrategy(candidate.database_compatibility, statSync(target).size, copyLimit) === "preserve-compatible-database";
      const name = prefix+"/"+relativePath.replaceAll("/", "-");
      if (relativePath === "state/wiki.db" && existsSync(target) && !preserveDatabase) {
        await snapshotDatabase(target,root,name,entries,candidate.database_compatibility==="backward-compatible-additive-v1");
      } else exactCopy(target, root, name, entries, { preserveCompatibleDatabase: preserveDatabase });
    }
  }
  const snapshot: UpdateSnapshot = {
    format: 1,
    distribution: RELEASE_CHANNEL.package,
    created_at: utcNow(),
    entries,
    instances: configs.map((config, index) => {
      const install = installations[index]!;
      return {
        brain_home: config._brain_home,
        scheduler: schedulerReceipts.get(config._brain_home) ?? {},
        frontends: Array.isArray(install.frontends) ? install.frontends.map(String) : [],
        frontends_mode: install.frontends_mode === "none" ? "none" : "native",
        ...(typeof install.skill_directory === "string" ? { skill_directory: resolve(install.skill_directory) } : {}),
      };
    }),
    installed_version: installedVersion(),
    candidate_version: candidate.version,
    candidate_commit: candidate.commit,
  };
  atomicWrite(join(root, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`, 0o600);
  return snapshot;
}

function restoreEntry(entry: SnapshotEntry): void {
  if (entry.strategy === "preserve-compatible-database") {
    if (entry.existed && !existsSync(entry.target)) throw new Error(`preserved compatible database is missing: ${entry.target}`);
    return;
  }
  if (existsSync(entry.target)) rmSync(entry.target, { recursive: true, force: true });
  if (!entry.existed) return;
  mkdirSync(dirname(entry.target), { recursive: true, mode: 0o700 });
  cpSync(entry.snapshot, entry.target, { recursive: entry.directory, errorOnExist: true });
}

// Only a snapshot made by this installation may replace its files. Validate every
// target and source before changing the first entry, even during crash recovery.
function readSnapshot(root: string): UpdateSnapshot {
  const snapshot = readJson(join(root, "snapshot.json")) as unknown as UpdateSnapshot;
  if (snapshot.format !== 1 || snapshot.distribution !== RELEASE_CHANNEL.package ||
      !Array.isArray(snapshot.entries) || !Array.isArray(snapshot.instances) || !lstatSync(root).isDirectory()) {
    throw new Error("update snapshot is invalid or belongs to a different distribution");
  }
  const targets = new Map([
    [join(machineHome(), "runtime"), "machine/runtime"],
    [join(machineHome(), "bin"), "machine/bin"],
    [join(machineHome(), ".business-wiki-oss-launcher.json"), "machine/launcher-manifest.json"],
    [registryPath(), "registry/instances.json"],
  ]);
  const integrations = new Set(snapshot.instances.some(item => item.frontends_mode !== "none") ? integrationTargets() : []);
  for (const [index, instance] of snapshot.instances.entries()) {
    const config = loadConfig(instance.brain_home);
    if (config._brain_home !== instance.brain_home) throw new Error("rollback instance has moved");
    if (instance.skill_directory !== undefined) {
      const original = readJson(join(root, "instances", String(index), "state-install.json"));
      if (original.skill_directory !== instance.skill_directory) throw new Error("portable Skill snapshot target differs from the original installation");
      integrations.add(portableSkillTarget(instance.skill_directory));
    }
    for (const file of INSTANCE_FILES) targets.set(join(config._brain_home, file), `instances/${index}/${file.replaceAll("/", "-")}`);
  }
  for (const [index, target] of [...integrations].entries()) targets.set(target, `integrations/${index}`);
  if (snapshot.entries.length !== targets.size) throw new Error("rollback snapshot is incomplete");
  const canonical = realpathSync(root);
  for (const entry of snapshot.entries) {
    const expected = targets.get(entry.target);
    targets.delete(entry.target);
    const preserved = entry.strategy === "preserve-compatible-database";
    if (!expected || (preserved && !expected.endsWith("/state-wiki.db")) ||
        (entry.snapshot !== join(root, expected) && !(preserved && entry.snapshot === "")) ||
        typeof entry.existed !== "boolean" || typeof entry.directory !== "boolean") {
      throw new Error("unexpected rollback target or source");
    }
    if (!entry.existed) continue;
    const source = preserved ? entry.target : entry.snapshot;
    if (!existsSync(source) || (entry.directory ? !lstatSync(source).isDirectory() : !lstatSync(source).isFile()) ||
        (!preserved && !pathContains(canonical, realpathSync(source)))) {
      throw new Error("required rollback source is missing or unsafe: " + source);
    }
  }
  const bundle = join(root, "machine", "runtime", "business-wiki-oss.mjs");
  if (existsSync(bundle)) {
    const receipt = readJson(join(root, "machine", "runtime", "resources", "runtime-ts", "runtime-build.json"));
    if (receipt.distribution !== RELEASE_CHANNEL.package || receipt.sha256 !== sha256(readFileSync(bundle))) {
      throw new Error("rollback runtime identity or integrity check failed");
    }
  }
  return snapshot;
}

// Shared host settings can be edited after an update. Do not restore an old
// copy over an unrelated change. The owner can reconcile any conflicting edits.
function hostDigest(path: string): string {
  if (!existsSync(path)) return "absent";
  const metadata = lstatSync(path);
  if (metadata.isFile()) return sha256(readFileSync(path));
  if (!metadata.isDirectory()) throw new Error("unsafe integration file at " + path);
  return sha256(JSON.stringify(readdirSync(path).sort().map(name => [name, hostDigest(join(path, name))])));
}

function recordHostChanges(root: string, snapshot: UpdateSnapshot): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const entry of snapshot.entries) {
    if (entry.snapshot.startsWith(join(root, "integrations") + "/")) hashes[entry.target] = hostDigest(entry.target);
  }
  return hashes;
}

export function restoreUpdateSnapshot(path: string): UpdateSnapshot {
  const snapshot = readSnapshot(path);
  const receipt = readJson(join(path, "complete.json"));
  const host = receipt.host_digests as Record<string, string> | undefined;
  const unchanged = new Set<string>();
  for (const entry of snapshot.entries) {
    if (!entry.snapshot.startsWith(join(path, "integrations") + "/")) continue;
    const before = hostDigest(entry.snapshot);
    const current = hostDigest(entry.target);
    if (before === current || before === host?.[entry.target]) unchanged.add(entry.target);
    else if (host && host[entry.target] !== current) {
      throw new Error("integration changed since the update. Preserve and reconcile local edits before rollback: " + entry.target);
    }
  }
  // Snapshots are taken after the old jobs stop. Check every live candidate
  // job and remove it with its current receipt before restoring older files.
  const managed = snapshot.instances
    .filter(item => item.scheduler.platform !== "manual" && item.scheduler.mode !== "manual")
    .map(item => loadConfig(item.brain_home));
  for (const config of managed) assertSchedulerOwnership(config);
  for (const config of managed) uninstallScheduler(config);
  for (const entry of [...snapshot.entries].reverse()) {
    if (!unchanged.has(entry.target)) restoreEntry(entry);
  }
  for (const instance of snapshot.instances) {
    const config = loadConfig(instance.brain_home);
    if (instance.scheduler.platform !== "manual" && instance.scheduler.mode !== "manual") installScheduler(config);
  }
  return snapshot;
}

function updateRoot(): string {
  return join(machineHome(), "update");
}

function assertNoPendingRecovery(): void {
  if (existsSync(join(updateRoot(), "active.json"))) {
    throw new Error("A previous update is incomplete. Run business-wiki-oss update --rollback before another update or cleanup.");
  }
}

function historyDirectories(): string[] {
  const history = join(updateRoot(), "history");
  if (!existsSync(history)) return [];
  if (!lstatSync(history).isDirectory()) throw new Error("unsafe update history directory");
  return readdirSync(history)
    .map((name) => join(history, name))
    .filter(path => lstatSync(path).isDirectory() && readJson(join(path, "snapshot.json")).distribution === RELEASE_CHANNEL.package)
    .sort()
    .reverse();
}

function isRollbackCandidate(path: string): boolean {
  return existsSync(join(path, "complete.json")) && !existsSync(join(path, "rolled-back.json"));
}

function registeredConfigs(): BusinessWikiConfig[] {
  return activeInstances().map(entry => {
    const config = loadConfig(entry.brain_home);
    const install = readJson(join(config._brain_home, "state", "install.json"));
    if (entry.instance_id !== instanceId(config) || config._brain_home !== entry.brain_home || entry.workspace_root !== config._workspace_root ||
        install.owner !== RELEASE_CHANNEL.package || install.instance_id !== entry.instance_id) {
      throw new Error("active registration does not match an owned installation. Check the workspace with status before updating");
    }
    return config;
  });
}

export async function rollbackLatestUpdate(): Promise<Record<string, unknown>> {
  const lease = new ExclusiveLease(join(updateRoot(), "update.lock"), "Business Wiki update");
  return lease.run(async () => {
    const journalPath = join(updateRoot(), "active.json");
    const interrupted = existsSync(journalPath);
    const journal = readJson(journalPath);
    if (interrupted && (journal.format !== 1 || journal.distribution !== RELEASE_CHANNEL.package)) {
      throw new Error("update journal is invalid or belongs to another distribution");
    }
    const history = historyDirectories();
    const latest = interrupted ? history.find(dir => journal.snapshot === dir) : history.find(isRollbackCandidate);
    const beforeInstall = interrupted && !journal.snapshot && ["preempting-workers", "recovering-preempted-work", "snapshot"].includes(String(journal.phase));
    if (!latest && !beforeInstall) throw new Error("no matching TypeScript update snapshot is available");
    const configs = registeredConfigs();
    const homes = new Set(configs.map(config => config._brain_home));
    const plans = latest ? readSnapshot(latest).instances : journal.instances as UpdateSnapshot["instances"];
    if (!Array.isArray(plans) || homes.size !== plans.length || plans.some(item => !homes.has(item.brain_home))) {
      throw new Error("active instances differ from the rollback plan. Reconcile registrations before retrying");
    }
    const intent = beginUpdateIntent();
    const leases: ExclusiveLease[] = [];
    try {
      for (const type of ["worker", "collect-lark"] as const) for (const home of homes) {
        const label = type === "worker" ? "Worker" : "Lark collector";
        const guard = new ExclusiveLease(join(home, "state", type + ".lock"), "Business Wiki " + label);
        await acquireWithWait(guard, home, 60, label);
        leases.push(guard);
      }
      for (const config of configs) {
        const store = new Store(config, { readOnly: false });
        store.initialize();
        store.recoverOrphanedProcessing();
        if (latest) {
          const restored = await rehydrateAllArchives(config, store);
          if ((restored.errors as unknown[]).length > 0) throw new Error("rollback requires materialized evidence for " + config._workspace_root);
        }
      }
      if (!latest) {
        // An interruption before install only stopped schedulers and workers.
        // Never select an unrelated, older completed snapshot in this case.
        for (const plan of plans) if (plan.scheduler.platform !== "manual" && plan.scheduler.mode !== "manual") {
          installScheduler(loadConfig(plan.brain_home));
        }
        rmSync(journalPath, { force: true });
        return { recovered: true, rolled_back: false, restored_version: installedVersion(), phase: journal.phase };
      }
      const snapshot = restoreUpdateSnapshot(latest);
      atomicWrite(join(latest, "rolled-back.json"), JSON.stringify({ rolled_back_at: utcNow() }) + "\n", 0o600);
      rmSync(journalPath, { force: true });
      return {
        rolled_back: true, recovered: interrupted, snapshot: latest,
        restored_version: snapshot.installed_version, replaced_version: snapshot.candidate_version,
      };
    } finally {
      for (const guard of leases.reverse()) guard.release();
      clearUpdateIntent(intent);
    }
  });
}

export async function updateRuntime(options: UpdateOptions = {}): Promise<Record<string, unknown>> {
  if (options.pinProvider && (options.check || options.rollback)) throw new Error("pinning an instance requires an update");
  if (options.rollback && options.check) throw new Error("--check cannot be combined with --rollback");
  if (options.rollback) return rollbackLatestUpdate();
  if (!options.check) assertNoPendingRecovery();
  const remote = updateGitSource(options.remote, options.revision);
  if (remote && (options.registry || options.packageVersion)) {
    throw new Error("--registry and --package-version cannot be combined with a Git update source");
  }
  const source = remote ? undefined : releaseRegistry(options.registry);
  if (!remote && !source) {
    throw new Error("This candidate has no confirmed public update channel. Specify a trusted --registry URL, set BUSINESS_WIKI_OSS_NPM_REGISTRY, or choose --remote for Git.");
  }
  const revision = options.revision ?? "main";
  const temporary = mkdtempSync(join(tmpdir(), "business-wiki-oss-update-"));
  const checkout = join(temporary, "checkout");
  try {
    const installed = installedVersion();
    const release = source ? npmRelease(options.packageVersion ?? RELEASE_CHANNEL.tag, source) : null;
    if (release && options.check) return {
      check_only: true, source: "npm", package: NPM_PACKAGE, registry: source, installed_version: installed,
      available_version: release.version, integrity: release.integrity,
      update_available: installed === "unknown" || isNewerVersion(release.version, installed),
      primary_runtime: "typescript",
    };
    if (release && !options.packageVersion && installed !== "unknown" && isNewerVersion(installed, release.version)) {
      throw new Error("the registry version is older than the installed version. Use --package-version to select a downgrade explicitly");
    }
    const candidate = remote ? gitCheckout(remote, revision, checkout) : npmCandidate(checkout, release!, source!);
    if (options.check) {
      return {
        check_only: true,
        source: "git",
        installed_version: installed,
        available_version: candidate.version,
        revision,
        candidate_commit: candidate.commit,
        update_available: installed !== candidate.version,
        primary_runtime: "typescript",
      };
    }
    if (remote) candidate.database_compatibility = validateCandidate(checkout, options.skipCandidateTests ?? false);
    const lease = new ExclusiveLease(join(updateRoot(), "update.lock"), "Business Wiki update");
    return await lease.run(async () => {
      assertNoPendingRecovery();
      const configs = registeredConfigs();
      const pin = options.pinProvider;
      const target = pin ? configs.find(item => realpathSync(item._brain_home) === realpathSync(pin.brainHome)) : undefined;
      if (pin && !target) throw new Error("--pin-provider target is not an active registered instance");
      const schedulers = new Map<string, JsonObject>();
      const stoppedSchedulers: BusinessWikiConfig[] = [];
      const workerLeases: ExclusiveLease[] = [];
      const collectorLeases: ExclusiveLease[] = [];
      let orphanedProcessingRequeued = 0;
      const transaction = `${utcNow().replaceAll(":", "").replaceAll("+", "-")}-${randomBytesHex(4)}`;
      const snapshotRoot = join(updateRoot(), "history", transaction);
      const journal = join(updateRoot(), "active.json");
      mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
      let intent: ReturnType<typeof beginUpdateIntent> | null = null;
      let wakeManagedWorkers = false;
      try {
        intent = beginUpdateIntent();
        for (const config of configs) {
          const installation = readJson(join(config._brain_home, "state", "install.json"));
          const legacyInstallation = readJson(join(config._brain_home, "state", "installation.json"));
          const schedulerValue = installation.scheduler ?? legacyInstallation.scheduler;
          const ownedScheduler = schedulerValue && typeof schedulerValue === "object" && !Array.isArray(schedulerValue)
            ? (schedulerValue as JsonObject)
            : {};
          const status = ownedScheduler.platform === "manual" || ownedScheduler.mode === "manual" ? { ...ownedScheduler, platform: "manual" } : schedulerStatus(config) as JsonObject;
          schedulers.set(config._brain_home, status);
          if (status.platform !== "manual") assertSchedulerOwnership(config);
        }
        const progress = (phase: string, snapshot?: string) => {
          const instances = configs.map(config => ({ brain_home: config._brain_home, scheduler: schedulers.get(config._brain_home) }));
          const journalState = { format: 1, distribution: RELEASE_CHANNEL.package, transaction, phase, candidate, snapshot, instances, created_at: utcNow() };
          atomicWrite(journal, JSON.stringify(journalState, null, 2) + "\n", 0o600);
        };
        // New Workers poll the machine intent every 100 ms while an Agent is
        // running. Give them one short cooperative window to requeue their
        // claimed batch before managed schedulers terminate any remainder.
        if (configs.length > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
        progress("preempting-workers");
        for (const config of configs) {
          if (schedulers.get(config._brain_home)?.platform !== "manual") {
            uninstallScheduler(config);
            stoppedSchedulers.push(config);
            wakeManagedWorkers = true;
          }
        }
        for (const config of configs) {
          const workerLease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
          await acquireWithWait(workerLease, config._workspace_root, options.waitSeconds ?? 60);
          workerLeases.push(workerLease);
        }
        for (const config of configs) {
          const collectorLease = new ExclusiveLease(join(config._brain_home, "state", "collect-lark.lock"), "Business Wiki Lark collector");
          await acquireWithWait(collectorLease, config._workspace_root, options.waitSeconds ?? 60, "Lark collector");
          collectorLeases.push(collectorLease);
        }
        progress("recovering-preempted-work");
        // The selected policy must survive a failed upgrade and an explicit
        // rollback. Capture it before the snapshot, without touching other homes.
        if (pin && target) setProviderUnderLease(target, pin.provider);
        for (const config of configs) {
          const store = new Store(config, { readOnly: false });
          store.initialize();
          orphanedProcessingRequeued += store.recoverOrphanedProcessing();
        }
        progress("snapshot");
        const snapshot = await createUpdateSnapshot(snapshotRoot, configs, candidate, schedulers);
        progress("installing", snapshotRoot);
        finalizeCandidateLauncher(candidate);
        const previousResources = process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES;
        process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = candidate.resources;
        try {
          for (const [index, config] of configs.entries()) {
            refreshInstance(config);
            const store = new Store(config, { readOnly: false });
            store.initialize();
            const install = snapshot.instances[index];
            const manual = install?.scheduler.platform === "manual" || install?.scheduler.mode === "manual";
            const requestedFrontends = install?.frontends_mode === "none" ? "none" : install?.frontends.length
              ? install.frontends.join(",")
              : "auto";
            installCandidateInstance(candidate, config, manual, requestedFrontends, install?.skill_directory);
          }
        } finally {
          if (previousResources === undefined) delete process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES;
          else process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = previousResources;
        }
        // Reassert the validated identity after all candidate integrations finish.
        finalizeCandidateLauncher(candidate);
        const checked:JsonObject[] = [];
        for (const config of configs) {
          const current=loadConfig(config._brain_home);
          // The coordinator already holds the Worker lease. This is a
          // deterministic structural check with no repair or model request.
          const structural = structuralHealth(current, new Store(current,{readOnly:false}));
          if (structural.status !== "healthy") throw new Error("post-update structural verification failed for "+config._workspace_root);
          const launcher=join(machineHome(),"bin","business-wiki-oss");
          const smoke = run(launcher,["--registered-cwd",config._workspace_root,"status"],{
            timeoutMs:180_000, allowFailure:true, cwd:config._workspace_root,
            env:{...process.env,BUSINESS_WIKI_OSS_UPDATE_NOTIFY:"0"}
          });
          if (pin && config === target && (loadConfig(config._brain_home).agent as JsonObject | undefined)?.provider !== pin.provider)
            throw new Error("post-update provider verification failed");
          if (smoke.status !== 0) throw new Error("post-update launcher failed: "+redactText(smoke.stderr).slice(-1200));
          const observed=JSON.parse(smoke.stdout) as JsonObject;
          if (observed.version!==candidate.version || realpathSync(String(observed.brain_home))!==realpathSync(config._brain_home))
            throw new Error("managed launcher resolved a different instance or version");
          const status = (observed.installation as JsonObject | undefined)?.frontend_status;
          checked.push({ version:observed.version, structural_status:structural.status, generation:structural.generation_id,
            ...(status ? { frontend_status:status } : {}) });
        }
        atomicWrite(join(snapshotRoot, "complete.json"), `${JSON.stringify({ completed_at: utcNow(), installed_version: candidate.version, commit: candidate.commit, host_digests: recordHostChanges(snapshotRoot, snapshot) }, null, 2)}\n`, 0o600);
        rmSync(journal, { force: true });
        if (!options.keepHistory) for (const stale of historyDirectories().filter(dir => existsSync(join(dir,"complete.json"))).slice(3)) rmSync(stale, { recursive: true, force: true });
        wakeManagedWorkers = true;
        return {
          updated: true,
          previous_version: installed,
          installed_version: candidate.version,
          candidate_commit: candidate.commit,
          active_instances: configs.length,
          verified_instances: checked,
          orphaned_processing_requeued: orphanedProcessingRequeued,
          ...(pin ? { pinned_provider: pin.provider } : {}),
          history_preserved: Boolean(options.keepHistory),
          snapshot: snapshotRoot,
          primary_runtime: "typescript",
        };
      } catch (error) {
        try {
          if (existsSync(join(snapshotRoot, "snapshot.json"))) restoreUpdateSnapshot(snapshotRoot);
          else {
            for (const config of stoppedSchedulers) installScheduler(config);
          }
        } catch (rollbackError) {
          throw new Error(`update failed: ${error instanceof Error ? error.message : String(error)}; rollback also failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
        // Retain the journal when restoration itself failed. The next run must
        // recover this transaction before proceeding with another candidate.
        rmSync(journal, { force: true });
        throw error;
      } finally {
        for (const collectorLease of collectorLeases.reverse()) collectorLease.release();
        for (const workerLease of workerLeases.reverse()) workerLease.release();
        if (intent) clearUpdateIntent(intent);
        if (wakeManagedWorkers) {
          for (const config of configs) {
            if (schedulers.get(config._brain_home)?.platform !== "manual") {
              try {
                refreshWakeSignal(config._brain_home, "update-complete");
              } catch (error) {
                process.stderr.write(`Business Wiki update wake warning for ${config._workspace_root}: ${redactText(error instanceof Error ? error.message : String(error))}\n`);
              }
            }
          }
        }
      }
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function randomBytesHex(size: number): string {
  return sha256(`${process.pid}:${Date.now()}:${Math.random()}`).slice(0, size * 2);
}

export function updateStatus(): Record<string, unknown> {
  const journal = join(updateRoot(), "active.json");
  const activeJournal = existsSync(journal) ? readJson(journal) : null;
  const intent = activeUpdateIntent();
  return {
    active: Boolean(activeJournal || intent),
    phase: activeJournal ? String(activeJournal.phase ?? "unknown") : intent ? "preempting-workers" : null,
    journal: activeJournal,
    intent: intent ? { pid: intent.pid, created_at: intent.created_at } : null,
    installed_version: installedVersion(),
    history: historyDirectories().map((path) => {
      const snapshot = readJson(join(path, "snapshot.json"));
      const entries = Array.isArray(snapshot.entries) ? snapshot.entries as JsonObject[] : [];
      return {
        path,
        created_at: snapshot.created_at ?? null,
        installed_version: snapshot.installed_version ?? null,
        candidate_version: snapshot.candidate_version ?? null,
        candidate_commit: snapshot.candidate_commit ?? null,
        complete: existsSync(join(path, "complete.json")),
        rolled_back: existsSync(join(path, "rolled-back.json")),
        entry_count: entries.length,
        database_snapshots: entries.filter((entry) => String(entry.target ?? "").endsWith("/state/wiki.db")).map((entry) => ({ strategy: entry.strategy ?? "copy", bytes: Number(entry.bytes ?? 0) })),
      };
    }),
  };
}
