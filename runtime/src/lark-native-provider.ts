import { spawnSync } from "node:child_process";
import { constants, accessSync, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { BusinessWikiConfig } from "./contracts.js";

export interface LarkSharingProvider {
  executable: string;
  config_dir: string;
  data_dir?: string;
  profile?: string;
  /** Automatically selected applications stay bound even after native profile use. */
  app_id?: string;
  brand?: "feishu" | "lark";
  config_cwd?: string;
  discovered?: boolean;
  tool_path?: string;
}

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};

export class NativeLarkConfigurationError extends Error {
  constructor(readonly reason: "native-cli-unavailable" | "native-config-unavailable" | "invalid-native-config" | "shared-agent") {
    super(reason === "shared-agent" ? "共享 Agent 请使用 Wiki 邀请入口，由可信宿主读取原生应用配置。"
      : reason === "native-cli-unavailable" ? "未找到已安装的原生 Lark CLI，请检查宿主机的工具路径。"
        : "原生 Lark CLI 应用配置不可用，请先在宿主机完成 lark-cli config init 或选择有效的原生应用；无需在 Wiki 中重复绑定应用。");
    this.name = "NativeLarkConfigurationError";
  }
}

// Shared chat adapters must opt in even if their process runs as the owner.
// A chat/session marker restricts access. Its absence never identifies a person.
const SHARED_ADAPTER = /^(?=[A-Z0-9_]*(?:BOT|CHAT|GATEWAY|BRIDGE))[A-Z0-9_]+_(?:SESSION_ID|LARK_APP_ID)$/i;
export function isSharedAgentSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.BUSINESS_WIKI_OSS_SHARED_SESSION_ID || env.BUSINESS_WIKI_OSS_SHARED_LARK_APP_ID ||
    (env.BUSINESS_WIKI_OSS_SHARED_HOST && !/^(?:0|false|off)$/i.test(env.BUSINESS_WIKI_OSS_SHARED_HOST)) ||
    Object.keys(env).some(key => env[key] && SHARED_ADAPTER.test(key)));
}

/** Do not inherit a gateway's identity, profile overrides or member tokens. */
export function isLarkIdentityVariable(key: string): boolean {
  return /^(?:LARKSUITE_CLI_|LARK_CLI_|LARK_APP_|BUSINESS_WIKI_OSS_SHARED_|OPENCLAW_|HERMES_|[A-Z0-9_]*(?:BOT|CHAT|GATEWAY|BRIDGE)[A-Z0-9_]*_)/i.test(key)
    || /^(?:LARK_CHANNEL|(?:LARK|FEISHU)_(?:USER_|TENANT_|APP_)?(?:ACCESS_TOKEN|REFRESH_TOKEN|TOKEN|SECRET))$/i.test(key);
}

/** Match the native resolver: a name takes priority over an app ID. */
export function selectNativeApplication(config: ObjectValue, selector?: string, pinnedAppId?: string): ObjectValue | undefined {
  const apps = Array.isArray(config.apps) ? config.apps.map(object) : [];
  if (pinnedAppId) {
    const matching = apps.filter(app => app.appId === pinnedAppId);
    if (matching.length > 1) return matching.find(app => selector && selector === app.name);
    return matching[0];
  }
  const selected = selector || String(config.currentApp ?? "");
  return selected ? apps.find(app => app.name === selected) ?? apps.find(app => app.appId === selected) : apps[0];
}

/** Native SafeEnvDirPath permits missing descendants and resolves existing ancestors. */
export function nativeDirectoryPath(raw: string): string {
  if (!isAbsolute(raw) || /[\x00-\x1f\x7f-\x9f]/.test(raw)) throw new Error("invalid native directory");
  let ancestor = resolve(raw);
  const suffix: string[] = [];
  while (true) {
    try { lstatSync(ancestor); break; }
    catch (error) { if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("native directory has no existing ancestor");
    suffix.unshift(basename(ancestor)); ancestor = parent;
  }
  return join(realpathSync(ancestor), ...suffix);
}

export function nativeDataDirectory(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = homedir()): string | undefined {
  if (platform === "darwin") return undefined; // Native macOS keychain/DPoP ignores DATA_DIR.
  const override = env.LARKSUITE_CLI_DATA_DIR;
  if (override) {
    try { return nativeDirectoryPath(override); }
    catch { if (platform !== "linux") throw new NativeLarkConfigurationError("invalid-native-config"); }
  }
  return platform === "linux" ? nativeDirectoryPath(join(home, ".local", "share")) : undefined;
}

export function nativeDiscoveryPath(config: BusinessWikiConfig): string {
  const workspace = realpathSync(config._workspace_root);
  const folders = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)].filter(folder => {
    if (!isAbsolute(folder)) return false;
    let path = resolve(folder); try { path = realpathSync(path); } catch { /* Missing absolute entries cannot supply a command. */ }
    return path !== workspace && !path.startsWith(`${workspace}${sep}`);
  });
  return [...new Set(folders)].join(delimiter);
}

export function nativeExecutable(config: BusinessWikiConfig, path: string, override?: string): string {
  const collector = object(config.lark_collector);
  const configured = String(override ?? collector.lark_cli_executable ?? collector.executable ?? "lark-cli");
  if (isAbsolute(configured)) {
    try { accessSync(configured, constants.X_OK); return configured; } catch { throw new NativeLarkConfigurationError("native-cli-unavailable"); }
  }
  if (configured.includes("/") || !/^[A-Za-z0-9._-]+$/.test(configured)) throw new NativeLarkConfigurationError("native-cli-unavailable");
  // Never execute a project-local shadow through an empty or relative PATH entry.
  for (const folder of path.split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, configured);
    try {
      accessSync(candidate, constants.X_OK);
      const target = realpathSync(candidate), workspace = realpathSync(config._workspace_root);
      if (target === workspace || target.startsWith(`${workspace}${sep}`)) continue;
      return candidate;
    } catch { /* Try the next absolute native tool path. */ }
  }
  throw new NativeLarkConfigurationError("native-cli-unavailable");
}

export function readNativeProviderApplication(provider: LarkSharingProvider): ObjectValue {
  const path = join(provider.config_dir, "config.json"), metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || (typeof process.getuid === "function" && metadata.uid !== process.getuid()) || metadata.size > 2_000_000) throw new NativeLarkConfigurationError("invalid-native-config");
  let config: ObjectValue;
  try { config = object(JSON.parse(readFileSync(path, "utf8"))); } catch { throw new NativeLarkConfigurationError("invalid-native-config"); }
  const selected = selectNativeApplication(config, provider.profile, provider.app_id);
  if (!selected || !/^cli_[A-Za-z0-9_-]+$/.test(String(selected.appId ?? ""))) throw new NativeLarkConfigurationError("invalid-native-config");
  if (provider.app_id && provider.profile && provider.profile !== String(selected.name || selected.appId)) throw new NativeLarkConfigurationError("invalid-native-config");
  const brand = String(selected.brand ?? "").trim().toLowerCase();
  if ((brand && brand !== "feishu" && brand !== "lark") || (provider.brand && brand !== provider.brand)) throw new NativeLarkConfigurationError("invalid-native-config");
  const app: ObjectValue = { users: [] };
  for (const key of ["appId", "appSecret", "name", "brand", "lang", "defaultAs", "strictMode", "dpopMode"]) if (selected[key] !== undefined) app[key] = selected[key];
  if (brand) app.brand = brand;
  const secret = object(app.appSecret);
  if (secret.source === "file" && typeof secret.id === "string" && !isAbsolute(secret.id) && provider.config_cwd) {
    app.appSecret = { ...secret, id: resolve(provider.config_cwd, secret.id) };
  }
  return app;
}

/** Read metadata only. Native config show chooses the effective profile/workspace. */
export function discoverNativeLarkProvider(config: BusinessWikiConfig, options: { cwd?: string } = {}): LarkSharingProvider {
  if (isSharedAgentSession()) throw new NativeLarkConfigurationError("shared-agent");
  const path = nativeDiscoveryPath(config), executable = nativeExecutable(config, path), cwd = options.cwd ?? process.cwd();
  // Earlier CLI releases ignore the profile environment variable in config show.
  const profile = process.env.LARKSUITE_CLI_PROFILE;
  const args = ["config", "show", ...(profile ? ["--profile", profile] : [])];
  const result = spawnSync(executable, args, { cwd, env: { ...process.env, PATH: path, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" }, encoding: "utf8", timeout: 15_000, maxBuffer: 2_000_000 });
  if (result.error || result.status !== 0) throw new NativeLarkConfigurationError("native-config-unavailable");
  let shown: ObjectValue;
  try { shown = object(JSON.parse(result.stdout)); } catch { throw new NativeLarkConfigurationError("invalid-native-config"); }
  const appId = String(shown.appId ?? ""), paths = [...result.stderr.matchAll(/^Config file path:\s*(.+)$/gm)];
  if (!/^cli_[A-Za-z0-9_-]+$/.test(appId) || paths.length !== 1 || /[\x00-\x1f\x7f-\x9f]/.test(paths[0]![1]!)) throw new NativeLarkConfigurationError("invalid-native-config");
  try {
    const configPath = realpathSync(resolve(cwd, paths[0]![1]!.trim()));
    if (basename(configPath) !== "config.json") throw new Error("unexpected native config filename");
    const dataDir = nativeDataDirectory(process.env);
    const provider: LarkSharingProvider = { executable, config_dir: dirname(configPath), app_id: appId,
      ...(typeof shown.profile === "string" && shown.profile ? { profile: shown.profile } : {}),
      ...(dataDir ? { data_dir: dataDir } : {}), config_cwd: cwd, discovered: true, tool_path: path };
    const app = readNativeProviderApplication(provider);
    if (shown.brand && app.brand && String(shown.brand).trim().toLowerCase() !== app.brand) throw new Error("native selected provider changed during discovery");
    if (app.brand === "feishu" || app.brand === "lark") provider.brand = app.brand;
    if (shown.profile && String(app.name || app.appId) !== shown.profile) throw new Error("native selected profile changed during discovery");
    return provider;
  } catch { throw new NativeLarkConfigurationError("invalid-native-config"); }
}
