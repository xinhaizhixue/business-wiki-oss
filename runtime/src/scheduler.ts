import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { executable } from "./agent-executable.js";
import { instanceId } from "./registry.js";
import { atomicWrite, utcNow } from "./util.js";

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

export function installScheduler(config: BusinessWikiConfig): Record<string, unknown> {
  const system = platform();
  const names = schedulerNames(config);
  let receipt: Record<string, unknown>;
  if (system === "darwin") {
    const directory = join(homedir(), "Library", "LaunchAgents");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = join(directory, `${names.label}.plist`);
    atomicWrite(target, launchdPayload(config), 0o600);
    const domain = `gui/${process.getuid?.() ?? 0}`;
    command("launchctl", ["bootout", `${domain}/${names.label}`], true);
    command("launchctl", ["bootstrap", domain, target]);
    command("launchctl", ["enable", `${domain}/${names.label}`], true);
    const status = command("launchctl", ["print", `${domain}/${names.label}`], true);
    if (status.status !== 0) throw new Error(`launchd job did not load: ${status.stderr}`);
    receipt = { platform: "launchd", label: names.label, path: target, loaded: true, healthy: true };
  } else if (system === "linux") {
    const directory = join(homedir(), ".config", "systemd", "user");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const files = systemdFiles(config);
    for (const [name, value] of Object.entries(files)) atomicWrite(join(directory, name), value, 0o600);
    command("systemctl", ["--user", "daemon-reload"]);
    command("systemctl", ["--user", "enable", "--now", names.path!, names.timer!]);
    const pathStatus = command("systemctl", ["--user", "is-active", names.path!], true);
    const timerStatus = command("systemctl", ["--user", "is-active", names.timer!], true);
    const healthy = pathStatus.status === 0 && timerStatus.status === 0;
    if (!healthy) throw new Error(`systemd path/timer failed to become active: path=${pathStatus.stdout.trim()} timer=${timerStatus.stdout.trim()}`);
    receipt = { platform: "systemd", units: names, directory, loaded: true, healthy };
  } else throw new Error(`managed scheduler is unsupported on ${system}`);
  const value = { format: 2, owner: "business-wiki-oss", instance_id: instanceId(config), installed_at: utcNow(), ...receipt };
  atomicWrite(receiptPath(config), `${JSON.stringify(value, null, 2)}\n`, 0o600);
  return value;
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
  const names = schedulerNames(config);
  const system = platform();
  const removed: string[] = [];
  // A manual install owns no host service. Only a matching installation
  // receipt may remove jobs, even if another process happens to use this ID.
  const path = receiptPath(config);
  if (!existsSync(path)) return { uninstalled: false, platform: manualScheduler(config) ? "manual" : system, removed, units: names };
  const receipt = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
  if (receipt.owner !== "business-wiki-oss" || receipt.instance_id !== instanceId(config) ||
      receipt.platform !== (system === "darwin" ? "launchd" : "systemd")) {
    throw new Error("refusing to uninstall an unrelated scheduler");
  }
  if (system === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    command("launchctl", ["bootout", `${domain}/${names.label}`], true);
    const target = join(homedir(), "Library", "LaunchAgents", `${names.label}.plist`);
    if (existsSync(target)) {
      rmSync(target);
      removed.push(target);
    }
  } else if (system === "linux") {
    command("systemctl", ["--user", "disable", "--now", names.path!, names.timer!], true);
    command("systemctl", ["--user", "stop", names.service!], true);
    const directory = join(homedir(), ".config", "systemd", "user");
    for (const name of [names.service!, names.path!, names.timer!]) {
      const target = join(directory, name);
      if (existsSync(target)) {
        rmSync(target);
        removed.push(target);
      }
    }
    command("systemctl", ["--user", "daemon-reload"], true);
  }
  rmSync(receiptPath(config), { force: true });
  return { uninstalled: true, platform: system, removed, units: names };
}
