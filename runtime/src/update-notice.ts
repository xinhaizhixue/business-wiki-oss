import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { machineHome } from "./installer.js";
import { npmRelease } from "./updater.js";
import { atomicWrite, sha256 } from "./util.js";
import { RELEASE_CHANNEL, releaseRegistry, isNewerVersion } from "./release-channel.js";

const INTERVAL = 24 * 60 * 60 * 1000;
function noticeRegistry(): string | undefined {
  if (process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY === "0") return undefined;
  try { return releaseRegistry(); } catch { return undefined; }
}
interface NoticeCache { attempted_at?: number; checked_at?: number; version?: string; registry?: string; notified_at?: number; notified_version?: string }
function cachePath(): string { return join(machineHome(), "update-notice.json"); }
function readCache(): NoticeCache {
  try {
    const value: unknown = JSON.parse(readFileSync(cachePath(), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as NoticeCache : {};
  } catch { return {}; }
}

export { isNewerVersion } from "./release-channel.js";

export function updateNotice(current: string): Record<string, unknown> | null {
  const registry = noticeRegistry();
  if (!registry) return null;
  const cache = readCache();
  if (cache.registry !== registry || typeof cache.version !== "string" || !cache.checked_at || !Number.isFinite(cache.checked_at) || cache.checked_at > Date.now() || Date.now() - cache.checked_at > 7 * INTERVAL || !isNewerVersion(cache.version, current)) return null;
  return { current_version: current, available_version: cache.version, command: "business-wiki-oss update", checked_at: new Date(cache.checked_at).toISOString() };
}

export function requestUpdateNotice(current: string, terminal = false): void {
  const registry = noticeRegistry();
  if (!registry) return;
  try {
    const cache = readCache();
    const notice = updateNotice(current);
    if (terminal && notice && (cache.notified_version !== cache.version || Date.now() - (cache.notified_at ?? 0) >= INTERVAL)) {
      process.stderr.write(`Business Wiki 有新版本 ${notice.available_version}（当前 ${current}），运行 business-wiki-oss update 升级。\n`);
      cache.notified_at = Date.now(); cache.notified_version = String(notice.available_version);
      atomicWrite(cachePath(), `${JSON.stringify(cache)}\n`, 0o600);
    }
    if (cache.registry === registry && Date.now() - (cache.attempted_at ?? 0) < INTERVAL) return;
    mkdirSync(machineHome(), { recursive: true, mode: 0o700 });
    // A per-day exclusive marker prevents concurrent foreground commands spawning checks.
    const marker = join(machineHome(), "update-notice-" + sha256(registry).slice(0, 16) + ".lock");
    if (existsSync(marker)) {
      if (Date.now() - statSync(marker).mtimeMs < INTERVAL) return;
      unlinkSync(marker);
    }
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    atomicWrite(cachePath(), `${JSON.stringify({ ...(cache.registry === registry ? cache : {}), attempted_at: Date.now(), registry })}\n`, 0o600);
    const child = spawn(process.execPath, ["--no-warnings", process.argv[1]!, "__update-notice"], { detached: true, stdio: "ignore", env: process.env });
    child.on("error", () => {});
    child.unref();
  } catch { /* Notification failures must never affect foreground commands. */ }
}

export function refreshUpdateNotice(): void {
  try {
    const registry = noticeRegistry();
    if (!registry) return;
    const release = npmRelease(RELEASE_CHANNEL.tag, registry);
    const cached = readCache();
    if (cached.registry && cached.registry !== registry) return;
    atomicWrite(cachePath(), `${JSON.stringify({ ...cached, registry, version: release.version, checked_at: Date.now(), attempted_at: Date.now() })}\n`, 0o600);
  } catch { /* Keep the bounded cached result while offline. */ }
}
