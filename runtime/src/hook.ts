import { instanceId } from "./registry.js";
import { redactEvidence } from "./storage-policy.js";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { loadConfig, pathContains, resolveActiveBrainHome } from "./config.js";
import { redactText, sha256 } from "./sources.js";
import { RECALL_GUIDANCE } from "./recall-guidance.js";

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const COLLECTOR_CONTROL_MARKER = "[BUSINESS-WIKI-COLLECTOR-CONTROL]";
const CORRECTION_PENDING_KEY = "_business_wiki_pending_correction";
const AGENT_PAYLOAD_KEY = "_business_wiki_agent";
const CORRECTION_MARKERS = [
  "不对",
  "错了",
  "纠正",
  "应该是",
  "实际上",
  "你记错了",
  "正确的是",
  "以后按",
  "不是这样",
  "remember this",
  "correction",
  "that's wrong",
];

type JsonObject = Record<string, unknown>;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function redactValue(value: unknown, key = ""): unknown {
  const sensitive = /^(?:access|refresh|id)?token$|secret|password|authorization|cookie/i.test(key.replaceAll(/[-_]/g, ""));
  if (sensitive && value != null) return "[REDACTED]";
  if (typeof value === "string") return redactEvidence(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as JsonObject).map(([name, item]) => [name, redactValue(item, name)]));
  }
  return value;
}

function payloadCwd(payload: JsonObject): string {
  for (const key of ["cwd", "working_directory", "workspace_root", "project_dir"]) {
    const value = payload[key];
    if (typeof value === "string" && value) {
      try {
        return realpathSync(resolve(value));
      } catch {
        return resolve(value);
      }
    }
  }
  return process.cwd();
}

function sessionId(payload: JsonObject): string | null {
  for (const key of ["session_id", "thread_id", "conversation_id"]) {
    const value = payload[key];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function directCorrection(event: string, payload: JsonObject): boolean {
  if (event !== "UserPromptSubmit") return false;
  const content = ["prompt", "user_prompt", "message", "text"]
    .map((key) => (typeof payload[key] === "string" ? payload[key] : ""))
    .join("\n")
    .toLocaleLowerCase();
  return CORRECTION_MARKERS.some((marker) => content.includes(marker));
}

function privateDirectory(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`unsafe hook directory: ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  // A private parent may be mounted read-only while only its intake directories are writable.
  if ((lstatSync(path).mode & 0o077) !== 0) chmodSync(path, 0o700);
}

function wakeCapturedEvent(path: string, content: string): void {
  try { createOnce(path, content); } catch (error) {
    if (!["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // The persisted spool is still polled by the normal Worker scheduler.
  }
}

function createOnce(path: string, content: string): void {
  try {
    const descriptor = openSync(path, "wx", 0o600);
    try {
      writeFileSync(descriptor, content);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function parseInput(): JsonObject {
  const raw = readFileSync(0);
  const bounded = raw.subarray(0, MAX_INPUT_BYTES);
  try {
    const value: unknown = JSON.parse(bounded.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : { payload: value };
  } catch {
    return { raw_input: bounded.toString("utf8") };
  }
}

function emitRecallReminder(eventType: string): void {
  if (eventType !== "UserPromptSubmit") return;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: RECALL_GUIDANCE },
  })}\n`);
}

export function captureHook(eventType: string, agent: string, managed = false): number {
  if (process.env.BUSINESS_WIKI_OSS_BRAIN_INTERNAL === "1") return 0;
  if (!new Set(["traex", "codex", "claude"]).has(agent)) return 0;
  const original = parseInput();
  original[AGENT_PAYLOAD_KEY] = agent;
  const cwd = payloadCwd(original);
  const brainHome = resolveActiveBrainHome(cwd, undefined, { linkedWorktrees: true });
  if (!brainHome) return 0;
  const config = loadConfig(brainHome);
  if (managed) {
    // A global Hook may fire in any registered workspace. Honor that
    // workspace's opt-in even when another library installed the frontend.
    const file = join(brainHome, "state", "install.json");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || (info.mode & 0o077) !== 0) return 0;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    if (manifest.owner !== "business-wiki-oss" || manifest.instance_id !== instanceId(config) ||
        manifest.frontends_mode !== "native" || !Array.isArray(manifest.frontends) ||
        !manifest.frontends.includes(agent) || manifest.deferred_frontends?.includes(agent)) return 0;
  }
  const capture = config.capture as { enabled_events?: unknown; max_event_bytes?: unknown } | undefined;
  const enabled = Array.isArray(capture?.enabled_events) ? capture.enabled_events.map(String) : [];
  if (!enabled.includes(eventType)) return 0;
  if (!pathContains(config._workspace_root, cwd)) {
    // A verified linked worktree may reuse knowledge and receive the static
    // routing reminder. It does not extend conversation capture or collection.
    if (!JSON.stringify(original).includes(COLLECTOR_CONTROL_MARKER)) emitRecallReminder(eventType);
    return 0;
  }
  const limit = Math.max(1, Math.min(Number(capture?.max_event_bytes ?? 262_144), MAX_INPUT_BYTES));
  let safePayload = redactValue(original) as JsonObject;
  delete safePayload[CORRECTION_PENDING_KEY];
  let encoded = Buffer.from(stableJson(safePayload));
  if (encoded.length > limit) {
    safePayload = {
      _truncated: true,
      _original_sha256: sha256(encoded),
      _payload_prefix: encoded.subarray(0, limit).toString("utf8"),
      [AGENT_PAYLOAD_KEY]: agent,
    };
  }
  const session = sessionId(original);
  const turn = typeof original.turn_id === "string" && original.turn_id ? original.turn_id : null;
  const correctionKey = session ? stableJson({ agent, session_id: session, turn_id: turn }) : null;
  const state = join(brainHome, "state");
  privateDirectory(state);
  const ignoredDirectory = join(state, "ignored-collector-sessions");
  privateDirectory(ignoredDirectory);
  const controlIdentity = stableJson({ event_type: eventType, session_id: session, cwd, payload: safePayload });
  const ignoredMarker = session ? join(ignoredDirectory, `${sha256(`${agent}:${session}`).slice(0, 32)}.marker`) : null;
  if (controlIdentity.includes(COLLECTOR_CONTROL_MARKER)) {
    if (ignoredMarker) createOnce(ignoredMarker, `${new Date().toISOString()}\n`);
    return 0;
  }
  if (ignoredMarker && existsSync(ignoredMarker)) return 0;

  const pendingDirectory = join(state, "pending-corrections");
  privateDirectory(pendingDirectory);
  const pendingMarker = correctionKey ? join(pendingDirectory, `${sha256(correctionKey).slice(0, 32)}.marker`) : null;
  const pendingCorrection = Boolean(pendingMarker && ["Stop", "SessionEnd"].includes(eventType) && existsSync(pendingMarker));
  if (eventType === "Stop" && pendingCorrection) safePayload[CORRECTION_PENDING_KEY] = true;
  const material = {
    capture_schema_version: 2,
    event_type: eventType,
    session_id: session,
    cwd,
    payload: safePayload,
  };
  const eventId = `evt-${sha256(stableJson(material)).slice(0, 24)}`;
  const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
  const event = {
    id: eventId,
    ...material,
    priority: eventType === "SessionEnd" || (eventType === "Stop" && pendingCorrection) ? 10 : eventType === "Stop" ? 3 : 1,
    created_at: createdAt,
  };
  const spool = join(state, "event-spool");
  privateDirectory(spool);
  const destination = join(spool, `${eventId}.json`);
  const temporary = join(spool, `.${eventId}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(descriptor, `${stableJson(event)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    linkSync(temporary, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
  wakeCapturedEvent(join(state, "wakeup.signal"), `${createdAt} ${eventId}\n`);
  if (directCorrection(eventType, original) && pendingMarker) {
    createOnce(pendingMarker, `${createdAt}\n`);
  } else if (pendingCorrection && pendingMarker) {
    try {
      unlinkSync(pendingMarker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  emitRecallReminder(eventType);
  return 0;
}
