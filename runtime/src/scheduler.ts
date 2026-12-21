import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { executable } from "./agent-executable.js";
import { instanceId } from "./registry.js";
import { atomicWrite, sha256, stableJson, utcNow } from "./util.js";

type JsonObject = Record<string, unknown>;

function command(executable: string, args: string[], allowFailure = false): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(executable, args, { encoding: "utf8", timeout: 30_000 });
  const output = { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  if (!allowFailure && output.status !== 0) throw new Error(`${executable} ${args.join(" ")} failed: ${output.stderr.trim() || output.stdout.trim()}`);
  return output;
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function schedulerNames(config: BusinessWikiConfig): Record<string, string> {
  const id = instanceId(config);
  return {
    label: `io.businesswikioss.worker.${id}`,
    service: `business-wiki-oss-${id}.service`,
    path: `business-wiki-oss-${id}.path`,
    timer: `business-wiki-oss-${id}.timer`,
  };
}

function brainctl(config: BusinessWikiConfig): string {
  const path = join(config._brain_home, "bin", "brainctl");
  if (!existsSync(path)) throw new Error(`instance launcher is missing: ${path}`);
  return path;
}

function controlledPath(config: BusinessWikiConfig): string {
  const values = [
    dirname(process.execPath),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".trae", "bin"),
    join(homedir(), ".local", "share", "traex", "current"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const provider = String((config.agent as JsonObject | undefined)?.provider ?? "auto");
  const candidates = provider === "auto" ? ["traex", "codex", "claude"] : [provider];
  for (const candidate of candidates) {
    const section = config[candidate] && typeof config[candidate] === "object" ? (config[candidate] as JsonObject) : {};
    const executableName = String(section.executable ?? candidate);
    if (executableName.includes("/")) values.unshift(dirname(executableName));
    else {
      const found = executable(executableName);
      if (found) values.unshift(dirname(found));
    }
  }
  return [...new Set(values)].join(":");
}

function receiptPath(config: BusinessWikiConfig): string {
  return join(config._brain_home, "state", "scheduler.json");
}

// Unit paths are not shell command lines. Quote ExecStart and Environment
// words independently, and protect literal systemd specifiers in every path.
function unitLiteral(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("control character in a scheduler path");
  return value.replaceAll("%", "%%");
}
function unitWord(value: string): string {
  return JSON.stringify(unitLiteral(value));
}

function systemdFiles(config: BusinessWikiConfig): Record<string, string> {
  const names = schedulerNames(config);
  const launcher = unitWord(brainctl(config));
  const workspace = unitLiteral(config._workspace_root);
  const signal = unitLiteral(join(config._brain_home, "state", "wakeup.signal"));
  const environmentPath = controlledPath(config);
  return {
    [names.service!]: `[Unit]
Description=Business Wiki one-shot worker (${instanceId(config)})
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=${workspace}
Environment=${unitWord("HOME=" + homedir())}
Environment=${unitWord("PATH=" + environmentPath)}
Environment=BUSINESS_WIKI_OSS_BRAIN_INTERNAL=1
ExecStart=:${launcher} work --receipt
TimeoutStartSec=${Math.max(60, Number((config.worker as JsonObject | undefined)?.max_run_seconds ?? 7200) + 60)}
TimeoutStopSec=15
Nice=10
IOSchedulingClass=idle
LimitNOFILE=4096
NoNewPrivileges=true

[Install]
WantedBy=default.target
`,
    [names.path!]: `[Unit]
Description=Wake Business Wiki when evidence arrives (${instanceId(config)})

[Path]
PathChanged=${signal}
Unit=${names.service}

[Install]
WantedBy=default.target
`,
    [names.timer!]: `[Unit]
Description=Business Wiki fallback timer (${instanceId(config)})

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s
Persistent=true
Unit=${names.service}

[Install]
WantedBy=timers.target
`,
  };
}

function launchdPayload(config: BusinessWikiConfig): string {
  const names = schedulerNames(config);
  const logs = join(config._brain_home, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const args = [brainctl(config), "work", "--receipt"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(names.label!)}</string>
<key>ProgramArguments</key><array>${args.map((value) => `<string>${xml(value)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${xml(config._workspace_root)}</string>
<key>EnvironmentVariables</key><dict>
<key>HOME</key><string>${xml(homedir())}</string>
<key>PATH</key><string>${xml(controlledPath(config))}</string>
<key>BUSINESS_WIKI_OSS_BRAIN_INTERNAL</key><string>1</string>
</dict>
<key>WatchPaths</key><array><string>${xml(join(config._brain_home, "state", "wakeup.signal"))}</string></array>
<key>StartInterval</key><integer>300</integer>
<key>RunAtLoad</key><false/>
<key>KeepAlive</key><false/>
<key>ProcessType</key><string>Background</string>
<key>LowPriorityIO</key><true/>
<key>StandardOutPath</key><string>${xml(join(logs, "launchd.out.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(logs, "launchd.err.log"))}</string>
</dict></plist>
`;
}

export function schedulerArtifacts(config: BusinessWikiConfig): Record<string, unknown> {
  return { names: schedulerNames(config), systemd: systemdFiles(config), launchd: launchdPayload(config) };
}

type SchedulerLayout = {
  names: Record<string, string>;
  directory: string;
  files: string[];
  platform: "launchd" | "systemd";
};

function schedulerLayout(config: BusinessWikiConfig): SchedulerLayout {
  const names = schedulerNames(config);
  if (platform() === "darwin") return {
    names, platform: "launchd", directory: join(homedir(), "Library", "LaunchAgents"), files: [names.label + ".plist"],
  };
  if (platform() === "linux") return {
    names, platform: "systemd", directory: join(homedir(), ".config", "systemd", "user"),
    files: [names.service!, names.path!, names.timer!],
  };
  throw new Error("managed scheduler is unsupported on " + platform());
}

function schedulerFiles(config: BusinessWikiConfig, layout: SchedulerLayout): Record<string, string> {
  return layout.platform === "launchd" ? { [layout.files[0]!]: launchdPayload(config) } : systemdFiles(config);
}

function managedText(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 ||
      (stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("refusing to change unsafe scheduler file " + path);
  }
  return readFileSync(path, "utf8");
}

// Use an exclusive link for a new file. Replacements require the exact old
// contents. Shared LaunchAgents and systemd directories retain their modes.
function replaceAsset(path: string, value: string, expected: string | undefined): void {
  const pending = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(pending, value, { mode: 0o600, flag: "wx" });
    if (expected === undefined) linkSync(pending, path);
    else {
      if (managedText(path) !== expected) throw new Error("scheduler file changed during install: " + path);
      renameSync(pending, path);
    }
  } finally { rmSync(pending, { force: true }); }
}

function schedulerState(config: BusinessWikiConfig) {
  const layout = schedulerLayout(config);
  const { directory, files, names } = layout;
  const dir = lstatSync(directory, { throwIfNoEntry: false });
  if (dir && (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid()))) {
    throw new Error("unsafe scheduler directory " + directory);
  }
  const previous = managedText(receiptPath(config));
  const receipt = previous === undefined ? undefined : JSON.parse(previous) as JsonObject;
  if (previous !== undefined && (!receipt || receipt.owner !== "business-wiki-oss" ||
      receipt.instance_id !== instanceId(config) || receipt.platform !== layout.platform ||
      (receipt.format !== 2 && receipt.format !== 3) ||
      (layout.platform === "launchd"
        ? receipt.label !== names.label || receipt.path !== join(directory, files[0]!)
        : receipt.directory !== directory || stableJson(receipt.units) !== stableJson(names)))) {
    throw new Error("refusing to change an unrelated scheduler");
  }
  const contents = new Map<string, string>();
  for (const file of files) {
    const path = join(directory, file);
    const text = managedText(path);
    if (text === undefined) continue;
    if (!receipt) throw new Error("refusing to replace an unowned scheduler file " + path);
    // Older receipts did not record hashes. Only an exact, reproducible
    // instance-specific payload can be adopted from such an installation.
    const matches = receipt.format === 2
      ? schedulerFiles(config, layout)[file] === text
      : (receipt.file_sha256 as JsonObject | undefined)?.[file] === sha256(text);
    if (!matches) throw new Error("scheduler file changed. Preserve and reconcile local edits before retrying: " + path);
    contents.set(file, text);
  }
  return { layout, previous, contents };
}

export function assertSchedulerOwnership(config: BusinessWikiConfig): void {
  schedulerState(config);
}

function unload(layout: SchedulerLayout): void {
  const { names } = layout;
  if (layout.platform === "launchd") {
    const service = `gui/${process.getuid?.() ?? 0}/${names.label}`;
    const result = command("launchctl", ["bootout", service], true);
    if (result.status !== 0 && command("launchctl", ["print", service], true).status === 0)
      throw new Error("launchd job is still loaded: " + service);
  } else {
    command("systemctl", ["--user", "disable", "--now", names.path!, names.timer!]);
    command("systemctl", ["--user", "stop", names.service!]);
  }
}

function activate(layout: SchedulerLayout): void {
  const { names, directory } = layout;
  if (layout.platform === "launchd") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    // A failed bootstrap may mean the label belongs to somebody else.
    // Never boot out that label unless this call actually loaded the job.
    command("launchctl", ["bootstrap", domain, join(directory, layout.files[0]!)]);
    try {
      command("launchctl", ["enable", `${domain}/${names.label}`]);
      command("launchctl", ["print", `${domain}/${names.label}`]);
    } catch (error) { unload(layout); throw error; }
  } else {
    command("systemctl", ["--user", "daemon-reload"]);
    try {
      command("systemctl", ["--user", "enable", "--now", names.path!, names.timer!]);
      for (const name of [names.path!, names.timer!]) command("systemctl", ["--user", "is-active", name]);
    } catch (error) { unload(layout); throw error; }
  }
}

export function installScheduler(config: BusinessWikiConfig): Record<string, unknown> {
  const { layout, previous, contents } = schedulerState(config);
  const { names, directory } = layout;
  const files = schedulerFiles(config, layout);
  const file_sha256 = Object.fromEntries(layout.files.map(name => [name, sha256(files[name]!) ]));
  const details = layout.platform === "launchd"
    ? { label: names.label, path: join(directory, layout.files[0]!) }
    : { units: names, directory };
  const receipt = { format: 3, owner: "business-wiki-oss", instance_id: instanceId(config), installed_at: utcNow(),
    platform: layout.platform, ...details, file_sha256, loaded: true, healthy: true };
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const changed: string[] = [];
  if (previous !== undefined) unload(layout);
  let activated = false;
  try {
    for (const file of layout.files) {
      replaceAsset(join(directory, file), files[file]!, contents.get(file));
      changed.push(file);
    }
    // Keep ownership information available during an interrupted activation.
    atomicWrite(receiptPath(config), JSON.stringify({ ...receipt, loaded: false, healthy: false }) + "\n");
    activate(layout);
    activated = true;
    atomicWrite(receiptPath(config), JSON.stringify(receipt, null, 2) + "\n");
    return receipt;
  } catch (error) {
    if (activated) unload(layout);
    for (const name of changed.reverse()) {
      const path = join(directory, name);
      const before = contents.get(name);
      if (managedText(path) !== files[name]) throw new Error("scheduler changed during recovery, preserving " + path, { cause: error });
      if (before === undefined) rmSync(path);
      else replaceAsset(path, before, files[name]);
    }
    if (previous !== undefined) {
      atomicWrite(receiptPath(config), previous);
      if (contents.size === layout.files.length) {
        try { activate(layout); }
        catch (restoreError) {
          throw new Error("scheduler activation failed. Previous files preserved. Retry install after repairing the scheduler: " +
            String(restoreError), { cause: error });
        }
      }
    } else {
      rmSync(receiptPath(config), { force: true });
      if (layout.platform === "systemd") command("systemctl", ["--user", "daemon-reload"], true);
    }
    throw error;
  }
}

/** The per-library installation record owns this choice. A missing service
 * is expected for a manually scheduled workspace, even on a managed host. */
export function manualScheduler(config: BusinessWikiConfig): boolean {
  for (const file of ["install.json", "installation.json"]) {
    const path = join(config._brain_home, "state", file);
    if (!existsSync(path)) continue;
    try {
      const manifest = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
      if (manifest.owner && manifest.owner !== "business-wiki-oss") return false;
      const scheduler = manifest.scheduler as JsonObject | undefined;
      if (scheduler != null) return scheduler.platform === "manual" || scheduler.mode === "manual";
    } catch {
      return false;
    }
  }
  return false;
}

export function schedulerStatus(config: BusinessWikiConfig): Record<string, unknown> {
  const status = managedSchedulerStatus(config);
  if (!manualScheduler(config)) return status;
  const units = (status.statuses ?? {}) as Record<string, JsonObject>;
  const active = status.loaded === true || Object.entries(units).some(([name, value]) =>
    /\.(timer|path)$/.test(name) && value.active_ok === true);
  if (active) return { ...status, configured: "manual", healthy: false, conflict: true };
  return { platform: "manual", loaded: false, healthy: true };
}

function managedSchedulerStatus(config: BusinessWikiConfig): Record<string, unknown> {
  const names = schedulerNames(config);
  const system = platform();
  let receipt: JsonObject = {};
  try {
    receipt = JSON.parse(readFileSync(receiptPath(config), "utf8")) as JsonObject;
  } catch {
    receipt = {};
  }
  if (system === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const output = command("launchctl", ["print", `${domain}/${names.label}`], true);
    return { ...receipt, platform: "launchd", loaded: output.status === 0, healthy: output.status === 0, label: names.label };
  }
  if (system === "linux") {
    const statuses = Object.fromEntries(
      [names.path!, names.timer!, names.service!].map((name) => {
        const active = command("systemctl", ["--user", "is-active", name], true);
        const enabled = command("systemctl", ["--user", "is-enabled", name], true);
        return [name, { active: active.stdout.trim(), enabled: enabled.stdout.trim(), active_ok: active.status === 0, enabled_ok: enabled.status === 0 }];
      }),
    );
    const healthy = (statuses[names.path!] as JsonObject).active_ok === true && (statuses[names.timer!] as JsonObject).active_ok === true;
    return { ...receipt, platform: "systemd", units: names, statuses, loaded: healthy, healthy };
  }
  return { ...receipt, platform: system, loaded: false, healthy: false };
}

export function uninstallScheduler(config: BusinessWikiConfig): Record<string, unknown> {
  const path = receiptPath(config);
  const removed: string[] = [];
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return { uninstalled: false, platform: manualScheduler(config) ? "manual" : platform(), removed, units: schedulerNames(config) };
  }
  const { layout, contents } = schedulerState(config);
  unload(layout);
  for (const [name, owned] of contents) {
    const target = join(layout.directory, name);
    if (managedText(target) !== owned) throw new Error("scheduler file changed during uninstall: " + target);
    rmSync(target);
    removed.push(target);
  }
  if (layout.platform === "systemd") command("systemctl", ["--user", "daemon-reload"]);
  rmSync(path);
  return { uninstalled: true, platform: platform(), removed, units: layout.names };
}
