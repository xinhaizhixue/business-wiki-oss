import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { instanceId } from "./registry.js";
import { LarkOnboardingStore } from "./lark-onboarding.js";
import { machineHome } from "./installer.js";
import { ExclusiveLease } from "./lease.js";
import { LarkNativeError, larkJsonPayloads, nativeLarkFailure } from "./lark-diagnostics.js";
import { atomicWrite, refreshWakeSignal, sha256, utcNow } from "./util.js";
import { LARK_APP_ACCESS_GUIDE, LARK_SHARE_KINDS, larkApplicationUsageLink, trustedLarkAuthorizationUrl, type LarkShareKind, type LarkSharingSelection } from "./lark-sharing-intent.js";
export { LARK_SHARE_KINDS, type LarkShareKind, type LarkSharingSelection } from "./lark-sharing-intent.js";
import { discoverNativeLarkProvider, isLarkIdentityVariable, isSharedAgentSession, nativeDiscoveryPath, nativeExecutable, nativeDirectoryPath, NativeLarkConfigurationError, readNativeProviderApplication, type LarkSharingProvider } from "./lark-native-provider.js";
export type { LarkSharingProvider } from "./lark-native-provider.js";

type ObjectValue = Record<string, unknown>;

export const LARK_SHARING_NOTICE = "选中类别中的内容将由 Business Wiki 在后台采集并提炼为共享知识，供本知识库所有使用成员检索。关闭类别或解除接入会停止后续采集，已入库的共享知识保留。请分开管理知识库查看权限、原平台授权和已导出的副本。";
export const LARK_SHARING_CONSENT_VERSION = 1;
export const LARK_SHARE_STREAMS: Record<LarkShareKind, "docs.opened" | "im.group" | "im.p2p" | "vc.ended"> = {
  "private-chat": "im.p2p", documents: "docs.opened", "group-chat": "im.group", meetings: "vc.ended",
};
const BASE_SCOPES = ["offline_access", "contact:user.base:readonly"];
const SHARE_SCOPES: Record<LarkShareKind, string[]> = {
  "private-chat": ["im:message:readonly", "im:message.p2p_msg:get_as_user", "search:message"],
  documents: ["drive:drive.search:readonly", "drive:drive.metadata:readonly", "search:docs:read", "docx:document:readonly", "docs:document.content:read", "docs:document:export", "wiki:node:read", "wiki:space:read"],
  "group-chat": ["im:chat:read", "im:chat.user_setting:read", "im:chat.members:read", "im:message:readonly", "im:message.group_msg:get_as_user", "search:message"],
  meetings: ["vc:meeting.search:read", "vc:meeting.meetingid:read", "vc:meeting.meetingevent:read", "vc:note:read", "minutes:minutes.basic:read", "minutes:minutes.artifacts:read"],
};

export interface LarkSharingAccount {
  id: string;
  app_id: string;
  brand?: string;
  open_id: string;
  name: string;
  config_dir: string;
  data_dir?: string;
  executable: string;
  tool_path?: string;
  /** Existing native configurations may contain multiple apps or relative file references. */
  profile?: string;
  config_cwd?: string;
  sharing: LarkSharingSelection;
  paused: boolean;
  connected: boolean;
  connected_at: string;
  updated_at: string;
  consent_version: number;
  revision: number;
  legacy?: boolean;
  changes?: Array<{ at: string; action: string; revision: number; sharing: LarkSharingSelection; connected: boolean; paused: boolean }>;
}

function noteChange(account: LarkSharingAccount, action: string): void {
  (account.changes ??= []).push({ at: account.updated_at, action, revision: account.revision,
    sharing: { ...account.sharing }, connected: account.connected, paused: account.paused });
}
interface SharingState {
  version: 1;
  revision?: number;
  provider?: LarkSharingProvider;
  accounts: LarkSharingAccount[];
  legacy_enabled?: boolean;
  legacy_identity?: { app_id: string; open_id: string };
  legacy_account_id?: string;
}
interface LoginRequest {
  version: 1;
  id: string;
  claim_hash: string;
  created_at: string;
  expires_at: string;
  config_dir: string;
  data_dir?: string;
  executable: string;
  tool_path?: string;
  app_id: string;
  brand: string;
  sharing: LarkSharingSelection;
  purpose: "connect" | "manage";
  device_code?: string;
  authorization_url?: string;
  status: "waiting" | "polling" | "ready" | "failed";
  account_id?: string;
  error?: string;
  onboarding_receipt?: string;
}
interface ManagementSession {
  account_id: string;
  token_hash: string;
  expires_at: string;
}
export interface LarkAccountExecution {
  account_id: string;
  app_id: string;
  brand?: string;
  open_id: string;
  executable: string;
  environment: NodeJS.ProcessEnv;
  streams: string[];
  revision: number;
  provider_namespace: string;
  consent_version?: number;
  legacy_provider?: boolean;
  profile?: string;
  cwd?: string;
}

function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
}
function safeId(value: string): string {
  if (!/^[a-f0-9]{24,64}$/.test(value)) throw new Error("invalid Lark sharing identifier");
  return value;
}
function sameSecret(value: string, hash: string): boolean {
  const left = Buffer.from(sha256(value)), right = Buffer.from(hash);
  return left.length === right.length && timingSafeEqual(left, right);
}
function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) throw new Error("untrusted Lark sharing directory");
  chmodSync(path, 0o700);
}
function readPrivate<T>(path: string): T {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || (typeof process.getuid === "function" && metadata.uid !== process.getuid()) || metadata.size > 2_000_000) throw new Error("untrusted Lark sharing state");
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
export function sharingSelection(value: unknown, partial = false): LarkSharingSelection {
  const input = object(value);
  if (Object.keys(input).some(key => !LARK_SHARE_KINDS.includes(key as LarkShareKind))) throw new Error("unknown Lark sharing category");
  const selected = {} as LarkSharingSelection;
  for (const kind of LARK_SHARE_KINDS) {
    if (input[kind] === undefined && partial) continue;
    if (typeof input[kind] !== "boolean") throw new Error("explicitly confirm all four Lark sharing categories");
    selected[kind] = input[kind] as boolean;
  }
  return selected;
}
export function sharingScopes(selection: LarkSharingSelection): string[] {
  return [...new Set([...BASE_SCOPES, ...LARK_SHARE_KINDS.flatMap(kind => selection[kind] ? SHARE_SCOPES[kind] : [])])];
}
function nativeEnvironment(configDir: string, dataDir?: string, toolPath?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (isLarkIdentityVariable(key)) delete env[key];
  }
  env.LARKSUITE_CLI_CONFIG_DIR = configDir;
  if (toolPath) env.PATH = toolPath;
  if (dataDir) env.LARKSUITE_CLI_DATA_DIR = dataDir;
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = "1";
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = "1";
  return env;
}
function nativeJson(executable: string, args: string[], env: NodeJS.ProcessEnv, timeout = 45_000, attempt = 1, cwd?: string): ObjectValue {
  const operation = args[1] === "status" ? "auth.status.verify" : "auth.login";
  const result = spawnSync(executable, args, { env, ...(cwd ? { cwd } : {}), encoding: "utf8", timeout: Math.max(1, timeout), maxBuffer: 2_000_000 });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    throw new LarkNativeError(code === "ETIMEDOUT" ? "transient" : code === "ENOBUFS" ? "budget" : "process", "Native Lark command could not complete", {
      operation, reason: "native-process-failed", attempt,
      ...(code && ["ETIMEDOUT", "ENOBUFS", "ENOENT", "EACCES", "EPERM"].includes(code) ? { process_code: code } : {}),
    });
  }
  if (result.status !== 0) {
    const failure = larkJsonPayloads(`${result.stderr ?? ""}\n${result.stdout ?? ""}`).map(value => nativeLarkFailure(value, operation)).find(Boolean);
    throw new LarkNativeError(failure?.category ?? "process", "Native Lark command was refused", {
      ...failure?.diagnostic, operation, reason: failure?.diagnostic.reason ?? "native-exit-failed", attempt,
      ...(result.status !== null ? { exit_code: result.status } : {}),
    });
  }
  let value: ObjectValue;
  try { value = object(JSON.parse(result.stdout)); } catch {
    throw new LarkNativeError("parse", "Lark CLI returned an invalid authorization response", { operation, reason: "invalid-json", attempt });
  }
  if (value.ok === false) {
    const failure = nativeLarkFailure(value, operation);
    throw new LarkNativeError(failure?.category ?? "parse", "Native Lark authorization verification failed", { ...failure?.diagnostic, operation, reason: failure?.diagnostic.reason ?? "native-result-failed", attempt });
  }
  return value;
}
function field(value: unknown, names: string[]): unknown {
  const item = object(value);
  for (const name of names) if (item[name] !== undefined) return item[name];
  for (const nested of Object.values(item)) {
    if (nested && typeof nested === "object") {
      const found = field(nested, names);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
function readVerifiedIdentity(executable: string, configDir: string, dataDir?: string, expected?: { app_id: string; open_id?: string; brand?: string }, toolPath?: string, profile?: string, cwd?: string): { identity: { app_id: string; open_id: string; name: string }; user: ObjectValue } {
  const env = nativeEnvironment(configDir, dataDir, toolPath);
  const deadline = Date.now() + 45_000;
  let bound = expected;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LarkNativeError("transient", "Native Lark identity check timed out", { operation: "auth.status.verify", reason: "identity-check-timeout", attempt });
    const status = nativeJson(executable, ["auth", "status", "--json", "--verify", ...(profile ? ["--profile", profile] : [])], env, remaining, attempt, cwd);
    const app = String(status.appId ?? object(status.app).appId ?? field(status, ["appId"]) ?? "");
    const user = object(object(status.identities).user);
    const openId = String(user.openId ?? user.userOpenId ?? "");
    const fail = (reason: string, category = "auth"): never => {
      throw new LarkNativeError(category, "Lark authorization identity does not match this account or is not verified", { operation: "auth.status.verify", reason, attempt });
    };
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(openId) || !/^cli_[A-Za-z0-9_-]+$/.test(app)) fail("invalid-identity-response", "parse");
    if (bound && (app !== bound.app_id || (bound.open_id && openId !== bound.open_id))) fail("identity-mismatch");
    if (bound?.brand && status.brand && status.brand !== bound.brand) fail("brand-mismatch");
    if (status.verified !== true || (status.identity !== undefined && status.identity !== "user") || (user.verified !== undefined && user.verified !== true) || (user.available !== undefined && user.available !== true)) {
      const failure = nativeLarkFailure({ error: user.error }, "auth.status.verify");
      if (failure) throw new LarkNativeError(failure.category, "Native Lark user identity is not verified", { ...failure.diagnostic, reason: "user-not-verified", attempt });
      fail("user-not-verified");
    }
    if (user.status === "ready") return { identity: { app_id: app, open_id: openId, name: String(user.userName ?? user.name ?? "飞书成员") }, user };
    // Native CLI 1.0.98 can verify a refreshed token while returning its prior
    // needs_refresh status/scope/expiry. Re-read once, bound to this same user.
    if (user.status !== "needs_refresh" || status.identity !== "user" || user.verified !== true || user.available !== true) fail("user-not-ready");
    if (attempt === 2) fail("refresh-state-not-settled", "transient");
    bound = { ...bound, app_id: app, open_id: openId };
  }
  throw new Error("unreachable identity check");
}
function verifyIdentity(executable: string, configDir: string, dataDir?: string, expected?: { app_id: string; open_id?: string; brand?: string }, toolPath?: string, profile?: string, cwd?: string): { app_id: string; open_id: string; name: string } {
  return readVerifiedIdentity(executable, configDir, dataDir, expected, toolPath, profile, cwd).identity;
}
/** Member credentials stay in native Lark CLI storage; this file stores policies and locators only. */
export class LarkSharing {
  readonly root: string;
  readonly statePath: string;
  readonly config: BusinessWikiConfig;
  private readonly polling = new Map<string, ChildProcess>();

  constructor(config: BusinessWikiConfig) {
    this.config = config;
    this.root = join(machineHome(), "lark-sharing", instanceId(config));
    this.statePath = join(this.root, "accounts.json");
  }
  private state(): SharingState {
    if (!existsSync(this.statePath)) return { version: 1, accounts: [] };
    const value = readPrivate<SharingState>(this.statePath);
    if (value.version !== 1 || !Array.isArray(value.accounts)) throw new Error("invalid Lark sharing state");
    return value;
  }
  private save(value: SharingState): void {
    privateDirectory(this.root);
    value.revision = (value.revision ?? 0) + 1;
    atomicWrite(this.statePath, `${JSON.stringify(value, null, 2)}\n`, 0o600);
  }
  async setup(provider: LarkSharingProvider, options: { legacyAccount?: boolean } = {}): Promise<ObjectValue> {
    if (isSharedAgentSession()) throw new Error("configure the Lark authorization provider from the trusted host terminal");
    const toolPath = nativeDiscoveryPath(this.config);
    const normalized: LarkSharingProvider = { executable: nativeExecutable(this.config, toolPath, provider.executable), tool_path: toolPath, config_dir: resolve(provider.config_dir), ...(provider.data_dir ? { data_dir: resolve(provider.data_dir) } : {}), ...(provider.profile ? { profile: provider.profile } : {}) };
    const app = this.seed(normalized), appId = String(app.appId), profile = String(app.name || appId);
    normalized.app_id = appId;
    normalized.profile = profile;
    if (app.brand === "feishu" || app.brand === "lark") normalized.brand = app.brand;
    const legacy = options.legacyAccount ? verifyIdentity(normalized.executable, normalized.config_dir, normalized.data_dir, { app_id: appId, brand: String(app.brand ?? "") }, toolPath, profile) : null;
    await new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
      const value = this.state(); value.provider = normalized;
      value.legacy_enabled ??= Boolean(object(object(this.config.connectors).lark).enabled);
      if (legacy) {
        if (value.legacy_identity && (value.legacy_identity.app_id !== legacy.app_id || value.legacy_identity.open_id !== legacy.open_id)) {
          throw new Error("the verified native identity does not match the existing initial Lark collector");
        }
        value.legacy_identity = { app_id: legacy.app_id, open_id: legacy.open_id };
        if (object(object(this.config.connectors).lark).enabled) value.legacy_enabled = true;
      }
      this.save(value);
    });
    return { configured: true, credential_provider: "native-lark-cli", existing_accounts_changed: false };
  }
  private seed(provider: LarkSharingProvider): ObjectValue {
    const app = readNativeProviderApplication(provider);
    if (provider.data_dir) {
      nativeDirectoryPath(provider.data_dir);
      if (existsSync(provider.data_dir)) {
        const metadata = lstatSync(provider.data_dir);
        if (!metadata.isDirectory() || metadata.isSymbolicLink() || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) throw new Error("untrusted native Lark CLI data directory");
      }
    }
    return app;
  }
  providerReady(): boolean { return this.providerMetadata().configured === true; }
  providerMetadata(): ObjectValue {
    try {
      if (isSharedAgentSession()) throw new NativeLarkConfigurationError("shared-agent");
      const saved = this.state().provider, provider = saved ?? discoverNativeLarkProvider(this.config);
      const app = this.seed(provider), appId = String(app.appId), brand = String(app.brand ?? "");
      const url = larkApplicationUsageLink(appId, brand);
      return {
        configured: true, provider_source: saved ? provider.discovered ? "native-pinned" : "explicit" : "native-current",
        application_id: appId, application_brand: brand === "feishu" || brand === "lark" ? brand : "unknown",
        application_usage_entry_status: url ? "available" : brand === "lark" ? "guidance" : "unsupported-brand",
        ...(brand === "lark" ? { application_usage_guide_url: LARK_APP_ACCESS_GUIDE } : {}),
        ...(url ? { application_usage_entry_url: url } : {}),
      };
    } catch (error) {
      // Application metadata is public; never return config paths, user records,
      // credentials, or raw native errors through this unauthenticated endpoint.
      return { configured: false, application_usage_entry_status: "unavailable", provider_error: error instanceof NativeLarkConfigurationError ? error.reason : "invalid-native-config" };
    }
  }
  applicationUsageEntry(): ObjectValue {
    const { configured: _configured, provider_source: _source, provider_error: _error, ...entry } = this.providerMetadata();
    return entry;
  }
  policyRevision(): number { return this.state().revision ?? 0; }
  usesLegacyCollector(): boolean {
    const value = this.state();
    return value.legacy_enabled !== false && !value.legacy_account_id;
  }
  legacyExecution(): LarkAccountExecution | undefined {
    const value = this.state(), provider = value.provider, identity = value.legacy_identity;
    if (!this.usesLegacyCollector() || !provider || !identity) return undefined;
    let profile = provider.profile || identity.app_id;
    try { const app = this.seed({ ...provider, app_id: identity.app_id }); profile = String(app.name || app.appId); }
    catch { /* Strict validation belongs to this collector's identity stage, so other members can continue. */ }
    return { account_id: sha256(`${identity.app_id}:${identity.open_id}`).slice(0, 32), ...identity, brand: provider.brand ?? "", executable: provider.executable, environment: nativeEnvironment(provider.config_dir, provider.data_dir, provider.tool_path), profile, cwd: provider.config_cwd ?? this.config._workspace_root, streams: Object.values(LARK_SHARE_STREAMS), revision: value.revision ?? 0, provider_namespace: "", consent_version: 0, legacy_provider: true };
  }
  listAccounts(): LarkSharingAccount[] { return this.state().accounts.map(account => ({ ...account, sharing: { ...account.sharing } })); }
  publicAccount(account: LarkSharingAccount): ObjectValue {
    return { account_id: account.id, name: account.name, sharing: account.sharing, paused: account.paused, connected: account.connected, connected_at: account.connected_at, updated_at: account.updated_at, consent_version: account.consent_version, revision: account.revision, changes: account.changes?.slice(-20) ?? [], legacy: Boolean(account.legacy), knowledge_visibility: "shared", existing_knowledge_retained: true };
  }
  private assertInitialAccountHost(): void {
    if (isSharedAgentSession()) throw new Error("initial account management requires the trusted host or authenticated Wiki administration page");
  }
  private registeredInitialAccount(value: SharingState): LarkSharingAccount | undefined {
    if (!value.legacy_account_id) return undefined;
    const account = value.accounts.find(item => item.id === value.legacy_account_id);
    if (!account || (value.legacy_identity && (account.app_id !== value.legacy_identity.app_id || account.open_id !== value.legacy_identity.open_id))) throw new Error("registered initial Lark account is unavailable or inconsistent");
    return account;
  }
  private initialAccountCandidate(value: SharingState): { provider: LarkSharingProvider; account: LarkSharingAccount; user: ObjectValue } {
    if (value.legacy_identity && !value.provider) throw new Error("the original Lark authorization provider is unavailable");
    const source = value.provider ?? discoverNativeLarkProvider(this.config, { cwd: this.config._workspace_root });
    const app = this.seed(source), appId = String(app.appId), profile = String(app.name || appId);
    if (value.legacy_identity && value.legacy_identity.app_id !== appId) throw new Error("the original Lark application does not match its configured provider");
    const provider: LarkSharingProvider = { ...source, app_id: appId, profile, config_cwd: source.config_cwd ?? this.config._workspace_root };
    const { identity, user } = readVerifiedIdentity(provider.executable, provider.config_dir, provider.data_dir, { ...value.legacy_identity, app_id: appId, brand: String(app.brand ?? "") }, provider.tool_path, profile, provider.config_cwd);
    const id = sha256(`${identity.app_id}:${identity.open_id}`).slice(0, 32);
    const previous = value.accounts.find(item => item.id === id);
    if (previous) return { provider, account: previous, user };
    const enabled = Boolean(object(object(this.config.connectors).lark).enabled);
    const inherited = value.legacy_enabled === true || (value.legacy_enabled !== false && (Boolean(value.legacy_identity) || enabled));
    const account: LarkSharingAccount = {
      id, ...identity, brand: String(app.brand ?? ""), executable: provider.executable, config_dir: provider.config_dir,
      ...(provider.data_dir ? { data_dir: provider.data_dir } : {}), ...(provider.tool_path ? { tool_path: provider.tool_path } : {}),
      profile, config_cwd: provider.config_cwd!, sharing: Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, inherited])) as LarkSharingSelection,
      paused: false, connected: true, connected_at: utcNow(), updated_at: utcNow(), consent_version: 0, revision: 1, legacy: true,
    };
    return { provider, account, user };
  }
  /** Host-only preview: discovers an existing grant without enrolling or changing collection. */
  async initialAccountStatus(): Promise<ObjectValue> {
    this.assertInitialAccountHost();
    const value = this.state(), base = { management_authority: "host-initial-account", registered: Boolean(value.legacy_account_id), collection_enabled: Boolean(object(object(this.config.connectors).lark).enabled), authorization_started: false };
    try {
      const current = this.registeredInitialAccount(value);
      if (current) return { ...base, status: "available", account: this.publicAccount(current), authorization: this.accountAuthorization(current) };
      const candidate = this.initialAccountCandidate(value);
      const existing = value.accounts.some(item => item.id === candidate.account.id);
      return { ...base, status: "available", account: this.publicAccount(candidate.account), authorization: this.accountAuthorization(candidate.account, existing ? undefined : candidate.user) };
    } catch (error) {
      return { ...base, status: "unavailable", account: null, authorization: { verified: false, status: "authorization-unavailable", ...(error instanceof LarkNativeError ? { diagnostic: error.diagnostic } : {}), ...(error instanceof NativeLarkConfigurationError ? { reason: error.reason } : {}) } };
    }
  }
  private adoptInitialAccountState(value: SharingState): { account: LarkSharingAccount; changed: boolean } {
    const current = this.registeredInitialAccount(value);
    if (current) return { account: current, changed: false };
    const { provider, account } = this.initialAccountCandidate(value);
    if (!value.accounts.some(item => item.id === account.id)) {
      noteChange(account, "adopt");
      value.accounts.push(account);
    }
    value.provider = provider;
    value.legacy_identity = { app_id: account.app_id, open_id: account.open_id };
    // Even a paused/disconnected existing member must suppress the legacy fallback.
    value.legacy_account_id = account.id;
    return { account, changed: true };
  }
  private async mutateInitialAccount(action?: "sharing" | "pause" | "resume" | "disconnect", patch: unknown = {}): Promise<LarkSharingAccount> {
    this.assertInitialAccountHost();
    const mutate = () =>
      new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
        const value = this.state(), { account, changed } = this.adoptInitialAccountState(value);
        if (action === "resume" && !account.connected) {
          verifyIdentity(account.executable, account.config_dir, account.data_dir, account, account.tool_path, account.profile, account.config_cwd);
          account.connected = true;
        }
        if (action) this.applyAccountUpdate(account, action, patch);
        if (changed || action) {
          this.save(value);
          refreshWakeSignal(this.config._brain_home, "lark-initial-account-changed");
        }
        return { ...account, sharing: { ...account.sharing } };
      });
    // Adoption changes the binding for the old unbound plan. Once linked,
    // pausing and revoking must not wait for a long-running network operation.
    if (this.state().legacy_account_id) return mutate();
    return new ExclusiveLease(join(this.config._brain_home, "state", "collect-lark.lock"), "Business Wiki Lark collector").run(mutate);
  }
  async adoptInitialAccount(): Promise<LarkSharingAccount> { return this.mutateInitialAccount(); }
  async updateInitialAccount(action: "sharing" | "pause" | "resume" | "disconnect", patch: unknown = {}): Promise<ObjectValue> {
    return this.publicAccount(await this.mutateInitialAccount(action, patch));
  }
  private accountAuthorization(account: LarkSharingAccount, verifiedUser?: ObjectValue): ObjectValue {
    if (!account.connected) return { status: "disconnected", verified: false };
    try {
      const user = verifiedUser ?? readVerifiedIdentity(account.executable, account.config_dir, account.data_dir, account, account.tool_path, account.profile, account.config_cwd).user;
      const scope = Array.isArray(user.scope) ? user.scope.map(String) : String(user.scope ?? "").split(/[\s,]+/);
      const granted = new Set(scope.filter(item => /^[a-z][a-z0-9_.]*(?::[a-z0-9_.]+)*$/.test(item)));
      const missing = sharingScopes(account.sharing).filter(item => !granted.has(item));
      const missingByCategory = Object.fromEntries(LARK_SHARE_KINDS.filter(kind => account.sharing[kind])
        .map(kind => [kind, SHARE_SCOPES[kind].filter(scope => !granted.has(scope))]));
      return { status: String(user.tokenStatus ?? "stored"), verified: true, scope_count: granted.size,
        missing_scopes: missing, missing_scopes_by_category: missingByCategory,
        missing_base_scopes: BASE_SCOPES.filter(scope => !granted.has(scope)), needs_additional_authorization: missing.length > 0 };
    } catch (error) {
      return { status: error instanceof LarkNativeError && error.category === "auth" ? "authorization-required" : "authorization-unavailable", verified: false, ...(error instanceof LarkNativeError ? { diagnostic: error.diagnostic } : {}) };
    }
  }
  authorization(accountId: string): ObjectValue {
    const account = this.state().accounts.find(item => item.id === safeId(accountId));
    if (!account) throw new Error("Lark sharing account was not found");
    return this.accountAuthorization(account);
  }
  async begin(selection: LarkSharingSelection, purpose: "connect" | "manage" = "connect", onboardingReceipt?: string): Promise<{ result: ObjectValue; claim: string }> {
    if (isSharedAgentSession()) throw new NativeLarkConfigurationError("shared-agent");
    selection = sharingSelection(selection);
    if (purpose === "manage" && LARK_SHARE_KINDS.some(kind => selection[kind])) {
      throw new Error("management verification cannot request additional sharing categories");
    }
    if (onboardingReceipt && new LarkOnboardingStore(join(this.root, "onboarding")).status(onboardingReceipt, id => this.listAccounts().find(account => account.id === id)).status === "expired") throw new Error("onboarding invitation expired; open a fresh invitation or use the ordinary sharing page");
    const provider = await new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
      const value = this.state();
      if (value.provider) return value.provider;
      const discovered = discoverNativeLarkProvider(this.config);
      this.seed(discovered);
      // A deliberate connection pins application metadata only. It grants no
      // legacy delegation, account enrollment, collection category or enable flag.
      value.provider = discovered;
      // Connecting the first guest while collection is disabled does not opt the
      // native host user into sharing when an administrator later enables it.
      value.legacy_enabled ??= Boolean(object(object(this.config.connectors).lark).enabled);
      this.save(value);
      return discovered;
    });
    const app: ObjectValue = { ...this.seed(provider), defaultAs: "user", strictMode: "user", users: [] };
    const id = randomBytes(24).toString("hex"), claim = randomBytes(32).toString("base64url");
    const configDir = join(this.root, "requests", id, "config");
    privateDirectory(configDir);
    try {
      // Copy application configuration only, never the source profile's logged-in users.
      atomicWrite(join(configDir, "config.json"), `${JSON.stringify({ apps: [app] })}\n`, 0o600);
      const response = nativeJson(provider.executable, ["auth", "login", "--scope", sharingScopes(selection).join(" "), "--no-wait", "--json"], nativeEnvironment(configDir, provider.data_dir, provider.tool_path));
      const brand = String(app.brand ?? "");
      const url = trustedLarkAuthorizationUrl(String(field(response, ["verification_uri_complete", "verification_url", "verification_uri", "authUrl"]) ?? ""), brand);
      const deviceCode = String(field(response, ["device_code", "deviceCode"]) ?? "");
      if (!deviceCode || deviceCode.length > 4096) throw new Error("native Lark CLI did not return a device authorization request");
      const seconds = Number(field(response, ["expires_in", "expiresIn"]) ?? 600);
      if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("native Lark CLI returned an invalid authorization lifetime");
      const request: LoginRequest = { version: 1, id, claim_hash: sha256(claim), created_at: utcNow(), expires_at: new Date(Date.now() + Math.min(1800, seconds) * 1000).toISOString(), config_dir: configDir, ...(provider.data_dir ? { data_dir: provider.data_dir } : {}), ...(provider.tool_path ? { tool_path: provider.tool_path } : {}), executable: provider.executable, app_id: String(app.appId), brand, sharing: selection, purpose, device_code: deviceCode, authorization_url: url, status: "waiting" };
      if (onboardingReceipt) request.onboarding_receipt = onboardingReceipt;
      atomicWrite(join(dirname(configDir), "request.json"), `${JSON.stringify(request)}\n`, 0o600);
      const qr = spawnSync(provider.executable, ["auth", "qrcode", url, "--output", "authorization.png"], { cwd: dirname(configDir), env: nativeEnvironment(configDir, provider.data_dir, provider.tool_path), encoding: "utf8", timeout: 15_000, maxBuffer: 500_000 });
      const qrAvailable = qr.status === 0 && existsSync(join(dirname(configDir), "authorization.png"));
      return { claim, result: { request_id: id, status: "awaiting_user", authorization_url: url, qr_available: qrAvailable, expires_at: request.expires_at, sharing: selection, notice: LARK_SHARING_NOTICE, oauth_provider: "native-lark-cli" } };
    } catch (error) {
      // Native setup may already have written application metadata or a QR
      // code. Discard the unclaimed request without touching the provider.
      rmSync(dirname(configDir), { recursive: true, force: true });
      throw error;
    }
  }
  private discardLoginMaterial(id: string): void {
    // Derive targets from the request ID instead of trusting state-file paths.
    const root = join(this.root, "requests", safeId(id));
    rmSync(join(root, "authorization.png"), { force: true });
    rmSync(join(root, "config"), { recursive: true, force: true });
  }
  private request(id: string, claim: string): LoginRequest {
    const value = readPrivate<LoginRequest>(join(this.root, "requests", safeId(id), "request.json"));
    const deadline = value.status === "ready" ? Date.parse(value.created_at) + 30 * 60_000 : Date.parse(value.expires_at);
    const expired = !Number.isFinite(deadline) || deadline <= Date.now();
    if (value.version !== 1 || value.id !== id || !sameSecret(claim, value.claim_hash) || expired) throw new Error("Lark authorization request is expired or belongs to another browser");
    return value;
  }
  pending(id: string, claim: string): ObjectValue {
    const value = this.request(id, claim);
    return { request_id: value.id, status: value.status, expires_at: value.expires_at, purpose: value.purpose, sharing: value.sharing, qr_available: existsSync(join(this.root, "requests", value.id, "authorization.png")), ...(value.authorization_url ? { authorization_url: value.authorization_url } : {}) };
  }
  async cancelPending(id: string, claim: string): Promise<boolean> {
    if (!/^[a-f0-9]{48}$/.test(id) || !claim) return false;
    return new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
      const path = join(this.root, "requests", id, "request.json");
      let request: LoginRequest;
      try { request = readPrivate<LoginRequest>(path); } catch { return false; }
      if (request.version !== 1 || request.id !== id || !sameSecret(claim, request.claim_hash) || request.status === "ready" || request.status === "failed") return false;
      request.status = "failed"; request.error = "cancelled_by_member";
      delete request.device_code; delete request.authorization_url;
      atomicWrite(path, `${JSON.stringify(request)}\n`, 0o600);
      if (this.polling.has(id)) this.polling.get(id)?.kill("SIGTERM");
      else this.discardLoginMaterial(id);
      return true;
    });
  }
  qr(id: string, claim: string): Buffer {
    this.request(id, claim);
    const path = join(this.root, "requests", safeId(id), "authorization.png"), metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1_000_000 || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) throw new Error("invalid native authorization QR image");
    const bytes = readFileSync(path);
    if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error("invalid native authorization QR image");
    return bytes;
  }
  poll(id: string, claim: string): ObjectValue {
    const request = this.request(id, claim);
    if (request.status === "ready") return { status: "ready", account_id: request.account_id };
    if (request.status === "failed") return { status: "failed", error: request.error ?? "authorization_not_completed" };
    if (!this.polling.has(id)) this.startPolling(request);
    return { status: "awaiting_user", request_id: id, expires_at: request.expires_at };
  }
  private startPolling(request: LoginRequest): void {
    const path = join(this.root, "requests", request.id, "request.json");
    request.status = "polling";
    atomicWrite(path, `${JSON.stringify(request)}\n`, 0o600);
    const child = spawn(request.executable, ["auth", "login", "--device-code", request.device_code!, "--json"], { env: nativeEnvironment(request.config_dir, request.data_dir, request.tool_path), stdio: ["ignore", "pipe", "pipe"] });
    this.polling.set(request.id, child);
    let bytes = 0;
    const discard = (chunk: Buffer): void => { bytes += chunk.length; if (bytes > 2_000_000) child.kill("SIGTERM"); };
    child.stdout?.on("data", discard); child.stderr?.on("data", discard);
    const timeout = setTimeout(() => child.kill("SIGTERM"), Math.max(1000, Date.parse(request.expires_at) - Date.now())); timeout.unref();
    const cancelled = (): boolean => {
      try { return readPrivate<LoginRequest>(path).error === "cancelled_by_member"; }
      catch { return true; }
    };
    let finalized = false;
    const finish = async (success: boolean): Promise<void> => {
      if (finalized) return; finalized = true; clearTimeout(timeout);
      try {
        if (!success || cancelled() || Date.now() >= Date.parse(request.expires_at)) throw new Error("native authorization did not complete");
        const identity = verifyIdentity(request.executable, request.config_dir, request.data_dir, { app_id: request.app_id, brand: request.brand }, request.tool_path);
        const accountId = sha256(`${identity.app_id}:${identity.open_id}`).slice(0, 32);
        await new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
          // A newer explicit browser request may have replaced this flow while
          // its native child was finishing. It must never enroll stale choices.
          if (cancelled() || Date.now() >= Date.parse(request.expires_at)) throw new Error("native authorization was cancelled or expired");
          const value = this.state(), previous = value.accounts.find(item => item.id === accountId);
          const legacy = value.legacy_identity?.app_id === identity.app_id && value.legacy_identity.open_id === identity.open_id;
          if (previous?.brand && request.brand && previous.brand !== request.brand) throw new Error("the existing member belongs to a different Lark application brand");
          if (request.purpose === "manage" && !previous && !legacy) throw new Error("this user has not connected to this knowledge library");
          if (request.purpose === "connect" || (!previous && legacy)) {
            const target = join(this.root, "accounts", accountId, "config"); privateDirectory(dirname(target));
            if (existsSync(target)) {
              // Preserve a single native configuration path for refresh and DPoP key references.
              atomicWrite(join(target, "config.json"), readFileSync(join(request.config_dir, "config.json"), "utf8"), 0o600);
            } else renameSync(request.config_dir, target);
            const account: LarkSharingAccount = { id: accountId, ...identity, brand: request.brand, config_dir: target, ...(request.data_dir ? { data_dir: request.data_dir } : {}), ...(request.tool_path ? { tool_path: request.tool_path } : {}), executable: request.executable, sharing: request.purpose === "manage" ? Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, value.legacy_enabled !== false])) as LarkSharingSelection : request.sharing, paused: false, connected: true, connected_at: previous?.connected_at ?? utcNow(), updated_at: utcNow(), consent_version: request.purpose === "manage" ? 0 : LARK_SHARING_CONSENT_VERSION, revision: (previous?.revision ?? 0) + 1, ...(legacy ? { legacy: true } : {}) };
            account.changes = previous?.changes ?? [];
            noteChange(account, previous ? "reconnect" : "connect");
            if (legacy) value.legacy_account_id = accountId;
            value.accounts = [...value.accounts.filter(item => item.id !== accountId), account]; this.save(value);
            refreshWakeSignal(this.config._brain_home, "lark-sharing-connected");
          }
          request.account_id = accountId;
        });
        request.status = "ready";
      } catch {
        request.status = "failed";
        request.error = cancelled() ? "cancelled_by_member" : "authorization_or_identity_check_failed";
      } finally {
        delete request.device_code; delete request.authorization_url;
        atomicWrite(path, `${JSON.stringify(request)}\n`, 0o600);
        this.polling.delete(request.id);
        this.discardLoginMaterial(request.id);
      }
      // Finalize OAuth and its one-use browser claim before optional receipt IO.
      // Do not write the stale request again after a session rotates its claim.
      if (request.status === "ready" && request.onboarding_receipt && request.account_id) {
        const account = this.state().accounts.find(item => item.id === request.account_id);
        if (account) try { await new LarkOnboardingStore(join(this.root, "onboarding")).confirm(request.onboarding_receipt, account); } catch { /* Expiry/forwarding must not undo valid consent. */ }
      }
    };
    child.once("error", () => { void finish(false); });
    child.once("close", code => { void finish(code === 0); });
  }
  claimSession(requestId: string, claim: string): { token: string; account: ObjectValue; expires_at: string } {
    const request = this.request(requestId, claim);
    if (request.status !== "ready" || !request.account_id) throw new Error("complete native authorization first");
    const account = this.state().accounts.find(item => item.id === request.account_id);
    if (!account) throw new Error("this user has not connected to this knowledge library");
    const token = randomBytes(32).toString("base64url"), expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();
    privateDirectory(join(this.root, "sessions"));
    const session: ManagementSession = { account_id: account.id, token_hash: sha256(token), expires_at: expiresAt };
    atomicWrite(join(this.root, "sessions", `${sha256(token)}.json`), `${JSON.stringify(session)}\n`, 0o600);
    // The login claim is single-use after it has minted a browser session.
    request.claim_hash = sha256(randomBytes(32).toString("hex"));
    atomicWrite(join(this.root, "requests", request.id, "request.json"), `${JSON.stringify(request)}\n`, 0o600);
    return { token, account: this.publicAccount(account), expires_at: expiresAt };
  }
  sessionAccount(token: string): LarkSharingAccount {
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) throw new Error("sign in to manage your own Lark sharing");
    const session = readPrivate<ManagementSession>(join(this.root, "sessions", `${sha256(token)}.json`));
    if (!sameSecret(token, session.token_hash) || Date.parse(session.expires_at) < Date.now()) throw new Error("Lark sharing session expired");
    const account = this.state().accounts.find(item => item.id === session.account_id);
    if (!account) throw new Error("Lark sharing account is not connected");
    return account;
  }
  private applyAccountUpdate(account: LarkSharingAccount, action: "sharing" | "pause" | "resume" | "disconnect", patch: unknown): void {
    if (action === "sharing") { account.sharing = { ...account.sharing, ...sharingSelection(patch, true) }; account.consent_version = LARK_SHARING_CONSENT_VERSION; }
    else if (action === "pause") account.paused = true;
    else if (action === "resume") { if (!account.connected) throw new Error("reconnect this account before resuming"); account.paused = false; }
    else if (action === "disconnect") { account.connected = false; account.paused = true; }
    else throw new Error("unsupported Lark sharing action");
    account.revision += 1; account.updated_at = utcNow();
    noteChange(account, action);
  }
  async update(accountId: string, action: "sharing" | "pause" | "resume" | "disconnect", patch: unknown = {}): Promise<ObjectValue> {
    return new ExclusiveLease(this.statePath, "Lark sharing settings").run(async () => {
      const value = this.state(), account = value.accounts.find(item => item.id === safeId(accountId));
      if (!account) throw new Error("Lark sharing account was not found");
      this.applyAccountUpdate(account, action, patch); this.save(value);
      refreshWakeSignal(this.config._brain_home, "lark-sharing-changed");
      return this.publicAccount(account);
    });
  }
  async updateSession(token: string, action: "sharing" | "pause" | "resume" | "disconnect", patch: unknown = {}): Promise<ObjectValue> {
    return this.update(this.sessionAccount(token).id, action, patch);
  }
  executions(): LarkAccountExecution[] {
    return this.listAccounts().filter(account => account.connected && !account.paused && LARK_SHARE_KINDS.some(kind => account.sharing[kind])).sort((left, right) => left.id.localeCompare(right.id)).map(account => ({ account_id: account.id, app_id: account.app_id, open_id: account.open_id, brand: account.brand ?? "", executable: account.executable, environment: nativeEnvironment(account.config_dir, account.data_dir, account.tool_path), ...(account.profile ? { profile: account.profile } : {}), ...(account.config_cwd ? { cwd: account.config_cwd } : {}), streams: LARK_SHARE_KINDS.filter(kind => account.sharing[kind]).map(kind => LARK_SHARE_STREAMS[kind]), revision: account.revision, provider_namespace: account.legacy ? "" : account.id, consent_version: account.consent_version }));
  }
  assertExecution(execution: LarkAccountExecution, stream: string): void {
    if (execution.legacy_provider) {
      const current = this.legacyExecution();
      if (!current || current.revision !== execution.revision || current.app_id !== execution.app_id || current.open_id !== execution.open_id || !current.streams.includes(stream)) throw new Error("Lark legacy provider changed; stop this collection batch");
      return;
    }
    const account = this.state().accounts.find(item => item.id === execution.account_id);
    if (!account || account.app_id !== execution.app_id || account.open_id !== execution.open_id || !account.connected || account.paused || account.revision !== execution.revision || !LARK_SHARE_KINDS.some(kind => account.sharing[kind] && LARK_SHARE_STREAMS[kind] === stream)) throw new Error("Lark sharing consent changed; stop this collection batch");
  }
  verifyExecution(execution: LarkAccountExecution): void {
    if (execution.legacy_provider) {
      const provider = this.state().provider;
      if (!provider) throw new Error("native Lark provider is unavailable");
      this.seed({ ...provider, app_id: execution.app_id });
      verifyIdentity(provider.executable, provider.config_dir, provider.data_dir, execution, provider.tool_path, execution.profile, execution.cwd);
      return;
    }
    const account = this.state().accounts.find(item => item.id === execution.account_id);
    if (!account) throw new Error("Lark sharing account was not found");
    verifyIdentity(account.executable, account.config_dir, account.data_dir, account, account.tool_path, account.profile, account.config_cwd);
  }
  verifyHostAccount(): LarkSharingAccount | null {
    if (isSharedAgentSession()) throw new Error("use the sharing management link to verify your own identity");
    const provider = this.state().provider;
    if (!provider) return null;
    const app = this.seed(provider), appId = String(app.appId);
    const identity = verifyIdentity(provider.executable, provider.config_dir, provider.data_dir, { app_id: appId, brand: String(app.brand ?? "") }, provider.tool_path, String(app.name || appId), provider.config_cwd);
    return this.state().accounts.find(account => account.app_id === identity.app_id && account.open_id === identity.open_id) ?? null;
  }
  close(): void { for (const child of this.polling.values()) child.kill("SIGTERM"); }
}
