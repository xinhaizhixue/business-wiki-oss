import { plaintextDeclaration } from "./storage-policy.js";
import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import { larkOriginTitle, selectionDigest, type LarkReceiptKey } from "./lark-replay.js";
import { deliveryByStream } from "./lark-progress.js";
import { AgentRunner } from "./agent.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { externalEvidenceTitle, ingestExternalText } from "./ingest.js";
import { ExclusiveLease } from "./lease.js";
import { Store } from "./store.js";
import { atomicWrite, redactText, redactValue, refreshWakeSignal, sha256, stableJson, utcNow } from "./util.js";
import { validateWithSchema } from "./validation.js";
import { AgentBudgetExhausted, remainingWorkerMs } from "./agent-budget.js";
import { isUpdatePreempted, throwIfUpdateRequested } from "./update-intent.js";
import { isSharedAgentSession, nativeDiscoveryPath, nativeExecutable } from "./lark-native-provider.js";
import { LarkSharing, type LarkAccountExecution } from "./lark-sharing.js";
import { LarkNativeError, larkJsonPayloads, nativeLarkFailure, type LarkDiagnostic } from "./lark-diagnostics.js";

type JsonObject = Record<string, unknown>;
type Row = Record<string, SQLInputValue>;

export const LARK_STREAMS = ["docs.opened", "im.group", "im.p2p", "vc.ended"] as const;
type LarkStream = (typeof LARK_STREAMS)[number];

function collectorProvider(config: BusinessWikiConfig): string {
  const account = String(object(config.lark_collector).account_namespace ?? "");
  if (!account) return "lark";
  if (!/^[a-f0-9]{32}$/.test(account)) throw new Error("invalid Lark collector account namespace");
  return `lark:${account}`;
}

function collectorStateKey(config: BusinessWikiConfig, suffix: string): string {
  return `${collectorProvider(config)}.${suffix}`;
}

const CONTROL_MARKER = "[BUSINESS-WIKI-COLLECTOR-CONTROL]";
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE = /(?<!\d)(?:(?:\+?86[- ]?)?1[3-9]\d{9})(?!\d)/g;
const MENTION = /<(?:at|mention)\b[^>]*>.*?<\/(?:at|mention)>/gis;
const LARK_URL = /https?:\/\/[^\s)\]>]*(?:feishu|larksuite|larkoffice)[^\s)\]>]*/gi;
const LARK_ID = /\b(?:(?:ou|on|oc|om|omt|cli|docx|min|note)_[A-Za-z0-9_-]{6,}|(?:img|file)_v2_[A-Za-z0-9_-]{6,}|(?:doxcn|doccn|docx|wikcn|shtcn|bascn|fldcn|obcn)[A-Za-z0-9_-]{6,})\b/g;
const TRUSTED_LARK_HOST_SUFFIXES = ["feishu.cn", "larkoffice.com", "larksuite.com"];
const SENSITIVE_LINK_PARAMETERS = new Set([
  "access_token", "refresh_token", "id_token", "api_key", "client_secret", "app_secret",
  "code", "sig", "signature", "session_id", "session_token", "user_access_token", "tenant_access_token", "app_access_token", "device_code",
]);

export class LarkCollectorBusy extends Error {}
export class LarkReadError extends LarkNativeError {
  readonly itemPermission: boolean;
  constructor(category: string, message = category, itemPermission = false, diagnostic?: LarkDiagnostic) {
    super(category, message, diagnostic);
    this.itemPermission = itemPermission;
  }
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function settings(config: BusinessWikiConfig): JsonObject {
  return {
    initial_lookback_hours: 72,
    overlap_hours: 6,
    message_overlap_minutes: 30,
    meeting_overlap_hours: 24,
    settle_minutes: 10,
    meeting_settle_minutes: 60,
    max_window_hours: 168,
    message_max_window_hours: 6,
    max_docs_pages: 5,
    max_message_pages_per_query: 40,
    max_meeting_pages: 5,
    max_docs_candidates: 12,
    max_message_candidates: 30,
    max_meeting_candidates: 12,
    max_candidate_chars: 160_000,
    max_message_candidate_chars: 16_000,
    max_candidate_packet_chars: 600_000,
    max_items_per_batch: 50,
    max_run_seconds: 1200,
    stale_after_hours: 18,
    failure_alert_threshold: 2,
    alert_cooldown_hours: 12,
    group_chat_mode: "unmuted",
    group_chat_allowlist: [],
    group_chat_query_batch_size: 100,
    max_group_chat_pages: 100,
    message_queries: [""],
    sensitive_terms: ["薪酬", "薪资", "工资", "绩效校准", "晋升校准", "人事处分", "身份证", "银行卡", "医疗记录", "家庭住址"],
    control_markers: [CONTROL_MARKER],
    lark_cli_executable: "lark-cli",
    command_timeout_seconds: 60,
    ...(config.lark_collector && typeof config.lark_collector === "object" ? (config.lark_collector as JsonObject) : {}),
  };
}

function requireLarkHost(): void {
  if (isSharedAgentSession()) throw new LarkReadError("permission", "Shared Agents must use a personal Lark sharing invitation. Run collection only from the trusted host.");
}

function classifyError(value: string): string {
  const native = larkJsonPayloads(value).map(payload => nativeLarkFailure(payload, "collector.read")).find(failure => failure && (failure.diagnostic.native_type || failure.diagnostic.native_subtype || [99991672, 99991663, 99991679, 429].includes(failure.diagnostic.native_code ?? 0)));
  if (native) return native.category;
  if (larkJsonPayloads(value).some(payload => items(object(payload.data), "minutes").some(item => item.status === "processing" || item.retryable === true))) return "transient";
  const text = value.toLocaleLowerCase();
  if (/scope|permission|forbidden|access denied|99991672|99991663/.test(text)) return "permission";
  if (/\bauth(?:entication|orization)?\b|token.*expired|login|unauthorized/.test(text)) return "auth";
  if (/rate.?limit|429|too many requests/.test(text)) return "rate-limit";
  if (/timeout|temporar|network|econn|503|502/.test(text)) return "transient";
  return "parse";
}

function hasItemPermissionError(value: string): boolean {
  for (const payload of larkJsonPayloads(value)) {
    const data = object(payload.data);
    const rawMinutes = data.minutes;
    const minutes = Array.isArray(rawMinutes) ? rawMinutes : rawMinutes && typeof rawMinutes === "object" ? [rawMinutes] : [];
    for (const rawMinute of minutes) {
      const minute = object(rawMinute);
      const error = minute.error;
      if (error == null || error === "" || (Array.isArray(error) && error.length === 0)) continue;
      if (classifyError(typeof error === "string" ? error : stableJson(error)) === "permission") return true;
    }
  }
  return false;
}

function isItemPermissionFailure(value: string): boolean {
  // A missing application or user scope affects the entire stream. Keep its
  // checkpoint for retry instead of marking every document as inaccessible.
  if (larkJsonPayloads(value).some(payload => {
    const error = object(payload.error);
    return ["missing_scope", "access_denied"].includes(String(error.subtype)) || Boolean(error.missing_scopes)
      || [99991672, 99991663, 99991679].includes(Number(error.code));
  })) return false;
  return hasItemPermissionError(value) || /permission_denied|(?:item|resource).*(?:permission|forbidden)/i.test(value);
}

class LarkClient {
  readonly config: BusinessWikiConfig;
  readonly executable: string;
  readonly toolPath: string;
  readonly account: LarkAccountExecution | undefined;
  readonly sharing: LarkSharing;
  readonly policy: string;
  stream?: LarkStream;
  constructor(config: BusinessWikiConfig, account?: LarkAccountExecution) {
    this.config = config;
    requireLarkHost();
    this.toolPath = account?.environment.PATH ?? nativeDiscoveryPath(config);
    try {
      this.executable = nativeExecutable(config, this.toolPath, account?.executable);
    } catch {
      throw new LarkReadError("path", "lark-cli executable was not found on a trusted absolute PATH");
    }
    this.account = account;
    this.sharing = new LarkSharing(config);
    this.policy = collectorPolicy(config);
  }

  check(): void {
    if (!this.stream) return; // Explicit one-off document import, not an automatic collector.
    try {
      const current = JSON.parse(readFileSync(join(this.config._brain_home, "config.json"), "utf8")) as BusinessWikiConfig;
      if (!hasLarkCollectors(current) || this.policy !== collectorPolicy(current)) throw new Error("changed");
      if (this.account) this.sharing.assertExecution(this.account, this.stream);
      else if (!this.sharing.usesLegacyCollector()) throw new Error("replaced");
    } catch {
      throw new LarkReadError("policy-changed", "Lark collection permission changed. The window is retained.");
    }
  }

  // Serialize only the final local write against consent changes. No native
  // command or model invocation holds this lease, so a pause can take effect.
  async commit(write: () => Promise<void>): Promise<void> {
    await new ExclusiveLease(this.sharing.statePath, "Lark sharing settings").run(async () => {
      this.check();
      await write();
    });
  }

  run(args: string[], cwd = this.account?.cwd ?? this.config._workspace_root): unknown {
    this.check();
    const allowed = new Set([
      "drive +search", "docs +fetch", "im +chat-list", "im +messages-search", "vc +search", "vc +detail",
      "note +detail", "minutes +detail",
    ]);
    if (args.length < 2 || !allowed.has(`${args[0]} ${args[1]}`) || args.some((value) => value === "--yes" || value === "--confirm")) {
      throw new LarkReadError("parse", "collector attempted a non-whitelisted lark-cli command");
    }
    const command = [...args];
    const profile = this.account ? this.account.profile : process.env.LARKSUITE_CLI_PROFILE;
    if (profile) command.push("--profile", profile);
    // A page token or other external value must never suppress the identity flags.
    command.push("--as", "user", "--format", "json");
    const remaining = remainingWorkerMs();
    if (remaining < 1) throw new AgentBudgetExhausted("deadline");
    const result = spawnSync(this.executable, command, {
      cwd,
      encoding: "utf8",
      timeout: Math.min(remaining, Number(settings(this.config).command_timeout_seconds ?? 60) * 1000),
      maxBuffer: 16 * 1024 * 1024,
      env: { ...(this.account?.environment ?? process.env), PATH: this.toolPath, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" },
    });
    this.check();
    if (remainingWorkerMs() < 1) throw new AgentBudgetExhausted("deadline");
    const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const operation = `${args[0]} ${args[1]}`;
    if (result.error || result.status !== 0) {
      // A truncated successful body can contain words such as "auth" or
      // "permission". Classify process failures before inspecting API errors.
      if (result.error) {
        const code = (result.error as NodeJS.ErrnoException).code;
        throw new LarkReadError(code === "ENOBUFS" ? "budget" : code === "ETIMEDOUT" ? "transient" : "process", "lark-cli process failed", false, {
          operation, reason: "native-process-failed", ...(code && ["ETIMEDOUT", "ENOBUFS", "ENOENT", "EACCES", "EPERM"].includes(code) ? { process_code: code } : {}),
        });
      }
      const category = classifyError(combined);
      const itemPermission = category === "permission" && isItemPermissionFailure(combined);
      const failure = larkJsonPayloads(combined).map(payload => nativeLarkFailure(payload, operation)).find(Boolean);
      throw new LarkReadError(category, "native Lark read was refused", itemPermission, {
        ...failure?.diagnostic, operation, reason: failure?.diagnostic.reason ?? "native-exit-failed", ...(result.status !== null ? { exit_code: result.status } : {}),
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout || "{}");
    } catch {
      throw new LarkReadError("parse", "lark-cli returned invalid JSON", false, { operation, reason: "invalid-json" });
    }
    const wrapper = object(payload);
    if (wrapper.identity !== undefined && wrapper.identity !== "user") {
      throw new LarkReadError("auth", "Lark CLI did not use the requested user identity", false, { operation, reason: "unexpected-identity" });
    }
    if (wrapper.ok !== true) {
      const encoded = stableJson(wrapper);
      const failure = nativeLarkFailure(wrapper, operation);
      throw new LarkReadError(classifyError(encoded), "native Lark read failed", isItemPermissionFailure(encoded), failure?.diagnostic ?? { operation, reason: "native-result-failed" });
    }
    return wrapper.data ?? {};
  }
}

function items(value: unknown, ...keys: string[]): JsonObject[] {
  if (Array.isArray(value)) return value.filter((item): item is JsonObject => Boolean(item && typeof item === "object" && !Array.isArray(item)));
  const record = object(value);
  for (const key of keys) if (Array.isArray(record[key])) return items(record[key]);
  return [];
}

function pick(value: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) if (value[key] !== undefined && value[key] !== null && value[key] !== "") return value[key];
  return undefined;
}

function string(value: unknown): string {
  return value == null ? "" : String(value);
}

function contentText(value: unknown, depth = 0): string {
  if (depth > 6 || value == null) return "";
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object") return contentText(parsed, depth + 1);
    } catch {
      // Plain string.
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => contentText(item, depth + 1)).filter(Boolean).join("\n");
  if (typeof value === "object") {
    const record = value as JsonObject;
    for (const key of ["text", "content", "body", "message", "formatted_content"]) {
      const result = contentText(record[key], depth + 1);
      if (result) return result;
    }
    return Object.values(record).map((item) => contentText(item, depth + 1)).filter(Boolean).join("\n");
  }
  return String(value);
}

function timestamp(value: unknown, fallback: string): string {
  if (typeof value === "number" || /^\d{10,13}$/.test(String(value ?? ""))) {
    let number = Number(value);
    if (number < 10_000_000_000) number *= 1000;
    const date = new Date(number);
    if (Number.isFinite(date.getTime())) return date.toISOString().replace(/\.\d{3}Z$/, "+00:00");
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "+00:00") : fallback;
}

function collectorPolicy(config: BusinessWikiConfig): string {
  const connector = object(object(config.connectors).lark);
  return stableJson({ revision: connector.policy_revision ?? 0, ...groupPolicy(config) });
}

function groupPolicy(config: BusinessWikiConfig): Record<string, unknown> {
  const value = settings(config);
  const mode = String(value.group_chat_mode ?? "unmuted");
  if (!new Set(["unmuted", "selected"]).has(mode)) throw new Error("group_chat_mode must be unmuted or selected");
  const selected = Array.isArray(value.group_chat_allowlist) ? [...new Set(value.group_chat_allowlist.map(String))] : [];
  if (selected.some((id) => !/^oc_[A-Za-z0-9_-]{6,}$/.test(id))) throw new Error("group_chat_allowlist contains an invalid chat id");
  return { mode, selected_chat_ids: selected, applies_to: "future-im.group-collection", historical_evidence_unchanged: true };
}

function enumerateGroups(config: BusinessWikiConfig, client: LarkClient, excludeMuted: boolean): Map<string, JsonObject> {
  const result = new Map<string, JsonObject>();
  let token = "";
  for (let page = 0; page < Number(settings(config).max_group_chat_pages ?? 100); page += 1) {
    const args = ["im", "+chat-list", "--types", "group", "--sort", "active_time", "--page-size", "100"];
    if (excludeMuted) args.push("--exclude-muted");
    if (token) args.push("--page-token", token);
    const data = object(client.run(args));
    const filter = object(data.filter);
    if (excludeMuted && filter.applied !== "exclude_muted") throw new LarkReadError("configuration", "lark-cli did not prove that muted groups were excluded");
    for (const chat of items(data, "chats", "items", "results")) {
      const id = string(pick(chat, "chat_id", "id"));
      if (/^oc_[A-Za-z0-9_-]{6,}$/.test(id) && (!chat.chat_status || chat.chat_status === "normal")) result.set(id, chat);
    }
    if (!data.has_more) return result;
    const next = string(data.page_token);
    if (!next || next === token) throw new LarkReadError("parse", "invalid group pagination token");
    token = next;
  }
  throw new LarkReadError("configuration", "group enumeration exceeded page limit");
}

function groupIds(config: BusinessWikiConfig, client: LarkClient): string[] {
  const policy = groupPolicy(config);
  if (policy.mode === "selected") return policy.selected_chat_ids as string[];
  return [...enumerateGroups(config, client, true).keys()];
}

interface Candidate {
  external_id: string;
  revision: string;
  title: string;
  content: string;
  observed_at: string;
  kind: string;
  content_format: string;
  known_redact_terms: string[];
  protected_redact_terms: string[];
  source_url: string;
  source_label: string;
  attribution: Record<string, string>;
}

function larkSourceUrl(value: unknown): string {
  const raw = string(value).trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    const hostname = url.hostname.toLocaleLowerCase();
    if (!TRUSTED_LARK_HOST_SUFFIXES.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))) return "";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_LINK_PARAMETERS.has(key.toLocaleLowerCase())) url.searchParams.delete(key);
    }
    // Keep document anchor links intact, but never round-trip OAuth fragments.
    const fragment = new URLSearchParams(url.hash.slice(1));
    if ([...fragment.keys()].some(key => SENSITIVE_LINK_PARAMETERS.has(key.toLowerCase()))) url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

function sourceLabel(source: string, type: "document" | "message" | "meeting"): string {
  return source && /(^|\.)larksuite\.com$/.test(new URL(source).hostname) ? `Open ${type} in Lark`
    : `在飞书中打开${({ document: "文档", message: "消息", meeting: "会议" } as Record<string, string>)[type]}`;
}

function attributionTerms(...values: string[]): string[] {
  return [...new Set(values.map((value) => value.normalize("NFKC").trim()).filter((value) => value.length >= 2))];
}

function visibleMention(value: string): string {
  const label = value
    .replace(/^<(?:at|mention)\b[^>]*>/i, "")
    .replace(/<\/(?:at|mention)>$/i, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return label ? `@${label}` : "@成员";
}

function selectedRedactTerms(candidate: Candidate, selection: JsonObject): string[] {
  const protectedTerms = attributionTerms(...candidate.protected_redact_terms);
  const requested = [
    ...candidate.known_redact_terms,
    ...(Array.isArray(selection.redact_terms) ? selection.redact_terms.map(String) : []),
  ];
  return [...new Set(requested.map((item) => item.trim()).filter((item) => item.length >= 2))]
    .filter((term) => {
      const normalized = term.normalize("NFKC").toLocaleLowerCase();
      return !protectedTerms.some((item) => {
        const protectedValue = item.toLocaleLowerCase();
        return protectedValue.includes(normalized) || normalized.includes(protectedValue);
      });
    });
}

function fetchDocuments(config: BusinessWikiConfig, client: LarkClient, start: string, end: string): { candidates: Candidate[]; seen: number; inaccessible: number } {
  const found: JsonObject[] = [];
  let token = "";
  for (let page = 0; page < Number(settings(config).max_docs_pages ?? 5); page += 1) {
    const args = ["drive", "+search", "--query", "", "--opened-since", start, "--opened-until", end, "--doc-types", "doc,docx,wiki", "--sort", "open_time", "--page-size", "20"];
    if (token) args.push("--page-token", token);
    const data = object(client.run(args));
    found.push(...items(data, "results", "items"));
    if (!data.has_more) break;
    token = string(data.page_token);
    if (!token || page + 1 >= Number(settings(config).max_docs_pages ?? 5)) throw new LarkReadError("budget", "document search window saturated");
  }
  const candidates: Candidate[] = [];
  let inaccessible = 0;
  for (const result of found.slice(0, Number(settings(config).max_docs_candidates ?? 12))) {
    const meta = Object.keys(object(result.result_meta)).length > 0 ? object(result.result_meta) : result;
    const tokenValue = string(pick(meta, "token", "doc_token", "document_id") ?? pick(result, "token", "doc_token", "document_id"));
    if (!tokenValue) continue;
    let fetched: JsonObject;
    try {
      fetched = object(client.run(["docs", "+fetch", "--doc", tokenValue, "--doc-format", "markdown", "--detail", "simple"]));
    } catch (error) {
      if (error instanceof LarkReadError && error.itemPermission) {
        inaccessible += 1;
        continue;
      }
      throw error;
    }
    const document = Object.keys(object(fetched.document)).length > 0 ? object(fetched.document) : fetched;
    const content = string(document.content);
    if (!content) continue;
    const ownerName = string(pick(meta, "owner_name"));
    const editorName = string(pick(meta, "edit_user_name"));
    const sourceUrl = larkSourceUrl(pick(meta, "url", "web_url", "link")) || larkSourceUrl(pick(document, "url", "web_url", "link"));
    candidates.push({
      external_id: string(pick(document, "document_id") ?? tokenValue),
      revision: string(pick(document, "revision_id") ?? pick(meta, "update_time", "update_time_iso") ?? `content-${sha256(content).slice(0, 32)}`),
      title: contentText(pick(result, "title_highlighted", "title") ?? pick(meta, "title", "name") ?? "飞书文档").replace(/<[^>]+>/g, " ").trim(),
      content: content.slice(0, Number(settings(config).max_candidate_chars ?? 160_000)),
      observed_at: timestamp(pick(meta, "update_time_iso", "last_open_time_iso", "open_time_iso", "update_time", "last_open_time", "open_time"), end),
      kind: "document",
      content_format: "markdown",
      known_redact_terms: [],
      protected_redact_terms: attributionTerms(ownerName, editorName),
      source_url: sourceUrl,
      source_label: sourceLabel(sourceUrl, "document"),
      attribution: {
        ...(ownerName ? { owner_name: ownerName } : {}),
        ...(editorName ? { editor_name: editorName } : {}),
      },
    });
  }
  return { candidates, seen: found.length, inaccessible };
}

function fetchMessages(config: BusinessWikiConfig, client: LarkClient, stream: LarkStream, start: string, end: string): { candidates: Candidate[]; seen: number; inaccessible: number } {
  const group = stream === "im.group";
  const ids = group ? groupIds(config, client) : [];
  if (group && ids.length === 0) return { candidates: [], seen: 0, inaccessible: 0 };
  const batchSize = Math.max(1, Math.min(100, Number(settings(config).group_chat_query_batch_size ?? 100)));
  const batches: Array<string[] | null> = group ? Array.from({ length: Math.ceil(ids.length / batchSize) }, (_, index) => ids.slice(index * batchSize, (index + 1) * batchSize)) : [null];
  const found = new Map<string, JsonObject>();
  let seen = 0;
  for (const query of (Array.isArray(settings(config).message_queries) ? settings(config).message_queries as unknown[] : [""]).map(String)) {
    for (const chatIds of batches) {
      let token = "";
      for (let page = 0; page < Number(settings(config).max_message_pages_per_query ?? 40); page += 1) {
        const args = ["im", "+messages-search", "--query", query, "--start", start, "--end", end, "--chat-type", group ? "group" : "p2p", "--exclude-sender-type", "bot", "--page-size", "50", "--no-reactions"];
        if (chatIds) args.push("--chat-id", chatIds.join(","));
        if (token) args.push("--page-token", token);
        const data = object(client.run(args));
        const values = items(data, "messages", "results", "items");
        seen += values.length;
        for (const item of values) {
          const chatId = string(pick(item, "chat_id", "open_chat_id"));
          if ((chatIds && chatId && !chatIds.includes(chatId)) ||
              (item.chat_type === "p2p" && group) || (item.chat_type === "group" && !group)) {
            throw new LarkReadError("configuration", "Lark returned a conversation outside the requested scope");
          }
          if (["bot", "app"].includes(string(object(item.sender).sender_type ?? item.sender_type).toLowerCase())) continue;
          const id = string(pick(item, "message_id", "id", "msg_id"));
          if (id) found.set(id, item);
        }
        if (!data.has_more) break;
        token = string(data.page_token);
        if (!token || page + 1 >= Number(settings(config).max_message_pages_per_query ?? 40)) throw new LarkReadError("budget", "message search window saturated");
      }
    }
  }
  const candidates: Candidate[] = [];
  for (const [id, item] of found) {
    if (item.deleted === true) continue;
    const raw = contentText(pick(item, "content", "body", "message", "formatted_content", "text"));
    if (!raw) continue;
    const sender = object(item.sender);
    const sourceUrl = larkSourceUrl(pick(item, "message_app_link", "message_url", "web_url", "url", "link"));
    const senderName = contentText(pick(sender, "name", "display_name") ?? pick(item, "sender_name", "from_name")).trim();
    const chatName = contentText(pick(item, "chat_name", "chat_title", "group_name")).trim();
    const attribution = [
      chatName ? `${group ? "群聊" : "会话"}：${chatName}` : "",
      senderName ? `发送人：${senderName}` : "",
    ].filter(Boolean);
    const content = [...attribution, attribution.length > 0 ? `消息：${raw}` : raw].join("\n");
    candidates.push({
      external_id: id,
      revision: string(pick(item, "update_time", "create_time") ?? `content-${sha256(content).slice(0, 32)}`),
      title: group ? `飞书群聊${chatName ? `：${chatName}` : "证据"}` : `飞书单聊${chatName ? `：${chatName}` : "证据"}`,
      content: content.slice(0, Number(settings(config).max_message_candidate_chars ?? 16_000)),
      observed_at: timestamp(pick(item, "update_time", "create_time", "timestamp", "send_time"), end),
      kind: "chat-record",
      content_format: "plain",
      known_redact_terms: [],
      protected_redact_terms: attributionTerms(senderName, chatName),
      source_url: sourceUrl,
      source_label: sourceLabel(sourceUrl, "message"),
      attribution: {
        ...(senderName ? { sender_name: senderName } : {}),
        ...(chatName ? { chat_name: chatName } : {}),
      },
    });
  }
  candidates.sort((left, right) => right.observed_at.localeCompare(left.observed_at));
  return { candidates: candidates.slice(0, Number(settings(config).max_message_candidates ?? 30)), seen, inaccessible: 0 };
}

// The native CLI writes transcripts to disk and returns the path. Keep each
// response in a new private directory, validate its provenance, then discard it.
function readMinuteTranscript(root: string, path: unknown, cwd: string): string {
  if (path === undefined || path === "") return "";
  try {
    if (typeof path !== "string") throw new Error();
    const target = resolve(path.includes(sep) ? cwd : root, path);
    if (!target.startsWith(root + sep) || realpathSync(target) !== target) throw new Error();
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error();
    if (stat.size > 16 * 1024 * 1024) throw new LarkReadError("budget", "Lark transcript exceeds the read budget");
    return readFileSync(target, "utf8");
  } catch (error) {
    if (error instanceof LarkReadError) throw error;
    throw new LarkReadError("parse", "Lark returned a missing or untrusted transcript");
  }
}

function minuteContent(client: LarkClient, token: string): string {
  const state = realpathSync(join(client.config._brain_home, "state"));
  const output = mkdtempSync(join(state, "lark-minutes-"));
  try {
    // Some CLI releases reject absolute or parent-relative output paths.
    // Preserve workspace discovery where possible. An isolated member config
    // can live outside the workspace and is already pinned in the environment.
    const home = realpathSync(client.account?.cwd ?? client.config._workspace_root);
    const cwd = output.startsWith(home + sep) ? home : state;
    const data = client.run(["minutes", "+detail", "--minute-tokens", token, "--summary", "--todo",
      "--chapter", "--keyword", "--transcript", "--output-dir", relative(cwd, output)], cwd);
    const result = items(data, "minutes");
    if (!result.length && !Array.isArray(object(data).minutes)) result.push(object(object(data).minutes ?? data));
    return result.map(value => {
      if (value.minute_token && value.minute_token !== token) throw new LarkReadError("parse", "Lark returned a different minute");
      if (value.status === "processing" || value.retryable === true) throw new LarkReadError("transient", "Lark meeting artifacts are still processing");
      if (value.error) {
        const category = classifyError(stableJson(value.error));
        throw new LarkReadError(category, "Lark could not read a meeting artifact", category === "permission");
      }
      const fields = object(value.artifacts ?? value);
      const transcript = readMinuteTranscript(output, fields.transcript_file, cwd);
      return [fields.summary, fields.todos, fields.chapters, fields.keywords, fields.transcript,
        fields.content, transcript].map(item => contentText(item)).filter(Boolean).join("\n");
    }).filter(Boolean).join("\n");
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

function fetchMeetings(config: BusinessWikiConfig, client: LarkClient, start: string, end: string): { candidates: Candidate[]; seen: number; inaccessible: number } {
  const search: JsonObject[] = [];
  let token = "";
  for (let page = 0; page < Number(settings(config).max_meeting_pages ?? 5); page += 1) {
    const args = ["vc", "+search", "--start", start, "--end", end, "--page-size", "30"];
    if (token) args.push("--page-token", token);
    const data = object(client.run(args));
    search.push(...items(data, "items", "meetings", "results"));
    if (!data.has_more) break;
    token = string(data.page_token);
    if (!token || page + 1 >= Number(settings(config).max_meeting_pages ?? 5)) throw new LarkReadError("budget", "meeting search window saturated");
  }
  const candidates: Candidate[] = [];
  let inaccessible = 0;
  for (const item of search.slice(0, Number(settings(config).max_meeting_candidates ?? 12))) {
    const id = string(pick(item, "id", "meeting_id"));
    if (!id) continue;
    let details: JsonObject[] = [];
    try {
      details = items(client.run(["vc", "+detail", "--meeting-ids", id]), "meetings", "items", "results");
    } catch (error) {
      if (error instanceof LarkReadError && error.itemPermission) {
        inaccessible += 1;
        continue;
      }
      throw error;
    }
    for (const detail of details.length > 0 ? details : [item]) {
      const title = string(pick(detail, "topic", "title")) || "飞书会议";
      const description = contentText(pick(detail, "description", "display_info"));
      let artifact = "", artifactUrl = "";
      const noteId = string(detail.note_id);
      const minuteToken = string(detail.minute_token);
      try {
        if (noteId) {
          const note = object(client.run(["note", "+detail", "--note-id", noteId]));
          const noteValue = Object.keys(object(note.note)).length > 0 ? object(note.note) : note;
          const tokenValue = string(pick(noteValue, "note_doc_token", "verbatim_doc_token"));
          if (tokenValue) {
            const document = object(client.run(["docs", "+fetch", "--doc", tokenValue, "--doc-format", "markdown", "--detail", "simple"]));
            artifact = string(object(document.document).content ?? document.content);
            artifactUrl = larkSourceUrl(pick(object(document.document), "url", "web_url", "link") ?? pick(document, "url", "web_url", "link"));
          }
        }
        if (!artifact && minuteToken) artifact = minuteContent(client, minuteToken);
      } catch (error) {
        if (!(error instanceof LarkReadError && error.itemPermission)) throw error;
        inaccessible += 1;
      }
      const combined = [description, artifact].filter(Boolean).join("\n\n").slice(0, Number(settings(config).max_candidate_chars ?? 160_000));
      if (!combined) continue;
      const detailMeta = object(detail.meta_data);
      const itemMeta = object(item.meta_data);
      const sourceUrl = larkSourceUrl(pick(detailMeta, "app_link", "url") ?? pick(itemMeta, "app_link", "url")
        ?? pick(detail, "app_link", "url") ?? pick(item, "app_link", "url")) || artifactUrl;
      candidates.push({
        external_id: id,
        revision: `content-${sha256(`${title}\u0000${combined}`).slice(0, 32)}`,
        title,
        content: combined,
        observed_at: timestamp(pick(detail, "end_time", "start_time"), end),
        kind: "meeting-record",
        content_format: "transcript",
        known_redact_terms: [],
        protected_redact_terms: [],
        source_url: sourceUrl,
        source_label: sourceLabel(sourceUrl, "meeting"),
        attribution: {},
      });
    }
  }
  return { candidates, seen: search.length, inaccessible };
}

function pseudonymKey(config: BusinessWikiConfig, store: Store): Buffer {
  const path = join(config._brain_home, "state", "lark-pseudonym.key");
  if (existsSync(path)) {
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) throw new Error("unsafe Lark pseudonym key");
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error("invalid Lark pseudonym key");
    return key;
  }
  const database = store.connect();
  let existing = false;
  try {
    existing = Boolean(database.prepare("SELECT 1 FROM collector_items WHERE provider='lark' OR provider LIKE 'lark:%' LIMIT 1").get());
  } finally {
    database.close();
  }
  if (existing) throw new Error("Lark pseudonym key is missing for an existing collector ledger");
  const key = randomBytes(32);
  atomicWrite(path, key, 0o600);
  return key;
}

function reference(key: Buffer, namespace: string, value: string): string {
  return createHmac("sha256", key).update(`${namespace}\u0000${value}`).digest("hex").slice(0, 24);
}

function sanitize(value: string, terms: string[]): string {
  if (plaintextDeclaration(value)) return value;
  const links: string[] = [];
  let text = redactText(value)
    .replace(MENTION, (mention) => visibleMention(mention))
    .replace(LARK_URL, (raw) => {
      const url = larkSourceUrl(raw);
      if (!url) return "[REDACTED]";
      const placeholder = `\u0000BUSINESSWIKILARKURL${links.length}\u0000`;
      links.push(url);
      return placeholder;
    })
    .replace(EMAIL, "[REDACTED]")
    .replace(PHONE, "[REDACTED]")
    .replace(LARK_ID, "[REDACTED]");
  for (const term of [...new Set(terms.map((item) => item.trim()).filter((item) => item.length >= 2))].sort((left, right) => right.length - left.length).slice(0, 100)) text = text.split(term).join("[REDACTED]");
  for (const [index, url] of links.entries()) text = text.replace(`\u0000BUSINESSWIKILARKURL${index}\u0000`, url);
  return text;
}

function prefilter(config: BusinessWikiConfig, candidate: Candidate): boolean {
  const content = `${candidate.title}\n${candidate.content}`;
  const configured = settings(config);
  const terms = [...(Array.isArray(configured.sensitive_terms) ? configured.sensitive_terms.map(String) : []), ...(Array.isArray(configured.control_markers) ? configured.control_markers.map(String) : [])];
  return terms.some((term) => term && content.includes(term));
}

async function selectCandidates(config: BusinessWikiConfig, runner: AgentRunner, candidates: Candidate[], check: () => void): Promise<Map<number, JsonObject>> {
  const result = new Map<number, JsonObject>();
  const maximumChars = Number(settings(config).max_candidate_packet_chars ?? 600_000);
  let index = 0;
  while (index < candidates.length) {
    const packet: Array<JsonObject> = [];
    const indices: number[] = [];
    while (index < candidates.length && packet.length < 30) {
      const candidate = candidates[index]!;
      const entry = { candidate_id: `candidate-${String(index + 1).padStart(4, "0")}`, title: sanitize(candidate.title, candidate.known_redact_terms), content: sanitize(candidate.content, candidate.known_redact_terms).slice(0, 160_000), kind: candidate.kind, observed_at: candidate.observed_at };
      if (packet.length > 0 && JSON.stringify([...packet, entry]).length > maximumChars) break;
      packet.push(entry);
      indices.push(index);
      index += 1;
    }
    const instructions = readFileSync(join(config._brain_home, "prompts", "lark-selector.md"), "utf8");
    check();
    const raw = await runner.run("lark-selector", `${instructions}\n\n<lark_candidates>\n${JSON.stringify({ candidates: packet })}\n</lark_candidates>`, "lark-selection.schema.json", {
      sensitive: true,
      beforeAttempt: check,
      validate: (value) => validateWithSchema(config, value, "lark-selection.schema.json"),
    });
    check();
    validateWithSchema(config, raw, "lark-selection.schema.json");
    for (const selectionValue of Array.isArray(raw.selections) ? raw.selections : []) {
      const selection = object(selectionValue);
      const number = Number(/^candidate-(\d{4})$/.exec(string(selection.candidate_id))?.[1] ?? 0) - 1;
      if (!indices.includes(number) || result.has(number)) throw new LarkReadError("selection", "Lark selector returned an unknown or duplicate candidate_id");
      result.set(number, selection);
    }
  }
  return result;
}

function checkpoint(store: Store, stream: LarkStream): Row | undefined {
  const database = store.connect();
  try {
    return database.prepare("SELECT * FROM collector_checkpoints WHERE provider=? AND stream=?").get(collectorProvider(store.config), stream) as Row | undefined;
  } finally {
    database.close();
  }
}

function formatTime(milliseconds: number): string {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export function collectorPlan(config: BusinessWikiConfig, store: Store, streams: LarkStream[] = [...LARK_STREAMS]): Record<string, unknown> {
  const value = settings(config);
  const plans = streams.map((stream) => {
    const row = checkpoint(store, stream);
    if (stream === "im.group" && groupPolicy(config).mode === "selected" && !(groupPolicy(config).selected_chat_ids as string[]).length)
      return { stream, ready: false, resumed: false, reason: "selected-group-policy-is-empty" };
    if (row?.active_window_start && row.active_window_end) return { stream, ready: true, resumed: true, window: { start: String(row.active_window_start), end: String(row.active_window_end) } };
    const settleMinutes = stream === "vc.ended" ? Number(value.meeting_settle_minutes ?? 60) : Number(value.settle_minutes ?? 10);
    const endLimit = Date.now() - settleMinutes * 60_000;
    const discovered = row?.discovered_through ? Date.parse(String(row.discovered_through)) : NaN;
    const overlap = stream === "vc.ended" ? Number(value.meeting_overlap_hours ?? 24) * 3_600_000 : stream.startsWith("im.") ? Number(value.message_overlap_minutes ?? 30) * 60_000 : Number(value.overlap_hours ?? 6) * 3_600_000;
    const start = Number.isFinite(discovered) ? Math.max(0, discovered - overlap) : endLimit - Number(value.initial_lookback_hours ?? 72) * 3_600_000;
    const maxHours = stream.startsWith("im.") ? Math.min(Number(value.max_window_hours ?? 168), Number(value.message_max_window_hours ?? 6)) : Number(value.max_window_hours ?? 168);
    const end = Math.min(endLimit, start + maxHours * 3_600_000);
    return { stream, ready: end > start, resumed: false, window: { start: formatTime(start), end: formatTime(end) } };
  });
  return { provider: "lark", plans, group_policy: groupPolicy(config) };
}

function reserveWindow(store: Store, plan: JsonObject): void {
  const stream = String(plan.stream);
  const window = object(plan.window);
  const database = store.connect();
  try {
    database
      .prepare(
        `INSERT INTO collector_checkpoints(provider,stream,active_window_start,active_window_end,status,updated_at)
         VALUES(?,?,?,?, 'running',?)
         ON CONFLICT(provider,stream) DO UPDATE SET active_window_start=excluded.active_window_start,
           active_window_end=excluded.active_window_end,status='running',error=NULL,updated_at=excluded.updated_at`,
      )
      .run(collectorProvider(store.config), stream, String(window.start), String(window.end), utcNow());
  } finally {
    database.close();
  }
}

function finishWindow(store: Store, stream: LarkStream, end: string, summary: JsonObject): void {
  const database = store.connect();
  try {
    database
      .prepare(
        `UPDATE collector_checkpoints SET discovered_through=?,active_window_start=NULL,active_window_end=NULL,
           page_token=NULL,status='idle',error=NULL,consecutive_failures=0,last_success_at=?,updated_at=?
         WHERE provider=? AND stream=?`,
      )
      .run(end, utcNow(), utcNow(), collectorProvider(store.config), stream);
    database
      .prepare("INSERT INTO collector_runs(id,provider,status,started_at,finished_at,summary_json,error) VALUES(?,?,'done',?,?,?,NULL)")
      .run(`collect-${sha256(`${collectorProvider(store.config)}:${stream}:${end}:${Date.now()}`).slice(0, 24)}`, collectorProvider(store.config), utcNow(), utcNow(), stableJson(summary));
  } finally {
    database.close();
  }
}

function failWindow(store: Store, stream: LarkStream, category: string): void {
  const database = store.connect();
  try {
    database
      .prepare(
        `UPDATE collector_checkpoints SET status='error',error=?,consecutive_failures=consecutive_failures+1,updated_at=?
         WHERE provider=? AND stream=?`,
      )
      .run(category, utcNow(), collectorProvider(store.config), stream);
  } finally {
    database.close();
  }
}

function ledgerItem(store: Store, key: Buffer, stream: LarkStream, candidate: Candidate): LarkReceiptKey {
  const external = reference(key, `${stream}:external`, candidate.external_id);
  const version = reference(key, `${stream}:version`, candidate.revision);
  const uri = `lark://${stream}/${external}/${version}`;
  const payload = { content_hash: sha256(candidate.content), observed_at: candidate.observed_at, kind: candidate.kind };
  return {
    provider: collectorProvider(store.config), stream, external, version, uri, payload,
    nativeTitle: sanitize(candidate.title, candidate.known_redact_terms),
  };
}

function recordLedger(
  store: Store, item: LarkReceiptKey,
  result: { status: "done"; sourceId: string; digest: string } | { status: "skipped"; reason: string },
): void {
  const { provider, stream, external, version, uri, nativeTitle, payload } = item;
  const stored = result.status === "done" ? { ...payload, selection_digest: result.digest } : payload;
  const database = store.connect();
  try {
    database
      .prepare(
        `INSERT INTO collector_items(provider,stream,external_id,external_version,original_uri,title,payload_json,status,attempts,available_at,first_seen_at,last_seen_at,processed_at,source_id,error)
         VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)
         ON CONFLICT(provider,stream,external_id,external_version) DO UPDATE SET
           title=excluded.title,payload_json=excluded.payload_json,status=excluded.status,last_seen_at=excluded.last_seen_at,
           processed_at=excluded.processed_at,source_id=excluded.source_id,error=excluded.error
         WHERE collector_items.source_id IS NULL OR excluded.source_id IS NOT NULL`,
      )
      .run(
        provider, stream, external, version, uri, nativeTitle, stableJson(stored), result.status,
        utcNow(), utcNow(), utcNow(), utcNow(), result.status === "done" ? result.sourceId : null,
        result.status === "skipped" ? result.reason : null,
      );
  } finally {
    database.close();
  }
}

function alertDecision(config: BusinessWikiConfig, store: Store, categories: string[]): Record<string, unknown> {
  if (categories.length === 0) {
    store.setState(collectorStateKey(config, "alert.last"), "{}");
    return { alert_required: false, alert_categories: [], alert_message: null, alert_suppressed: "healthy-or-progress" };
  }
  const key = categories.sort().join(",");
  const previous = object(JSON.parse(store.getState(collectorStateKey(config, "alert.last")) ?? "{}"));
  const cooldown = Number(settings(config).alert_cooldown_hours ?? 12) * 3_600_000;
  if (previous.key === key && Date.now() - Date.parse(String(previous.sent_at ?? "")) < cooldown) return { alert_required: false, alert_categories: categories, alert_message: null, alert_suppressed: "cooldown" };
  const message = `Business Wiki 飞书采集需要处理：${categories.map((category) => ({ auth: "飞书身份或授权核验未通过", permission: "飞书授权范围不足", configuration: "群聊过滤能力不兼容", "rate-limit": "飞书接口限流持续失败", transient: "飞书接口持续不可用", parse: "飞书返回格式异常", budget: "采集窗口多次超出预算" }[category] ?? category)).join("；")}。已有知识仍可使用，修复后会从保留的窗口继续采集。`;
  store.setState(collectorStateKey(config, "alert.last"), stableJson({ key, sent_at: utcNow() }));
  return { alert_required: true, alert_categories: categories, alert_message: message, alert_suppressed: null };
}

export function collectorHealth(config: BusinessWikiConfig, store: Store, includeDelivery = false): Record<string, unknown> {
  const database = store.connect();
  const streams: Record<string, unknown>[] = [];
  let ledger: Record<string, number> = {};
  try {
    const delivery = includeDelivery ? deliveryByStream(database, collectorProvider(config)) : null;
    for (const stream of LARK_STREAMS) {
      const row = database.prepare("SELECT * FROM collector_checkpoints WHERE provider=? AND stream=?").get(collectorProvider(config), stream) as Row | undefined;
      const stale = Boolean(row?.active_window_start) && Date.now() - Date.parse(String(row?.updated_at ?? "")) > Number(settings(config).stale_after_hours ?? 18) * 3_600_000;
      const failure = row?.status === "error" ? JSON.parse(store.getState(collectorStateKey(config, `failure.${stream}`)) ?? "null") : null;
      streams.push({ stream, ...(delivery ? { delivery: delivery.get(stream) ?? null } : {}), status: row ? String(row.status) : "idle", stale, discovered_through: row?.discovered_through ?? null, active_window: row?.active_window_start ? { start: row.active_window_start, end: row.active_window_end } : null, error: row?.error ?? null, failure, consecutive_failures: Number(row?.consecutive_failures ?? 0), last_success_at: row?.last_success_at ?? null });
    }
    ledger = Object.fromEntries((database.prepare("SELECT status,COUNT(*) count FROM collector_items WHERE provider=? GROUP BY status").all(collectorProvider(config)) as Row[]).map((row) => [String(row.status), Number(row.count)]));
  } finally {
    database.close();
  }
  const degraded = streams.some((stream) => stream.stale === true || stream.status === "error");
  return { status: degraded ? "degraded" : "healthy", enabled: hasLarkCollectors(config), streams, ledger, group_policy: groupPolicy(config) };
}

export async function collectLark(
  config: BusinessWikiConfig,
  store: Store,
  options: { streams?: LarkStream[]; account?: LarkAccountExecution } = {},
): Promise<{ code: number; result: Record<string, unknown> }> {
  const enabled = Boolean(object(object(config.connectors).lark).enabled);
  if (!enabled) return { code: 0, result: { status: "disabled", new_sources: 0, alert_required: false, alert_message: null } };
  requireLarkHost();
  const lease = new ExclusiveLease(join(config._brain_home, "state", "collect-lark.lock"), "Business Wiki Lark collector");
  try {
    return await lease.run(async () => {
      throwIfUpdateRequested();
      // A legacy plan may have been prepared before initial-account adoption
      // acquired this lease. Recheck after acquiring it so that stale unbound
      // work cannot bypass the newly managed account's sharing choices.
      if (!options.account && !new LarkSharing(config).usesLegacyCollector()) {
        return { code: 0, result: { status: "skipped", reason: "legacy-execution-superseded", new_sources: 0, alert_required: false, alert_message: null } };
      }
      const client = new LarkClient(config, options.account);
      const runner = new AgentRunner(config);
      const key = pseudonymKey(config, store);
      const plans = (collectorPlan(config, store, options.streams ?? [...LARK_STREAMS]).plans as JsonObject[]).filter((plan) => plan.ready);
      let seen = 0;
      let selectedCount = 0;
      let inserted = 0;
      let filtered = 0;
      let inaccessible = 0;
      const errors: string[] = [];
      const failures: JsonObject[] = [];
      const completed: string[] = [];
      for (const plan of plans.slice(0, Number(settings(config).max_windows_per_stream ?? 2) * LARK_STREAMS.length)) {
        throwIfUpdateRequested();
        const stream = String(plan.stream) as LarkStream;
        client.stream = stream;
        const window = object(plan.window);
        reserveWindow(store, plan);
        let stage = "discover";
        try {
          client.check();
          if (options.account) {
            stage = "identity";
            const sharing = new LarkSharing(config);
            sharing.assertExecution(options.account, stream);
            sharing.verifyExecution(options.account);
          }
          stage = "discover";
          const fetched = stream === "docs.opened"
            ? fetchDocuments(config, client, String(window.start), String(window.end))
            : stream === "vc.ended"
              ? fetchMeetings(config, client, String(window.start), String(window.end))
              : fetchMessages(config, client, stream, String(window.start), String(window.end));
          client.check();
          seen += fetched.seen;
          inaccessible += fetched.inaccessible;
          const candidates: Candidate[] = [];
          await client.commit(async () => { for (const candidate of fetched.candidates) {
            if (prefilter(config, candidate)) {
              filtered += 1;
              recordLedger(store, ledgerItem(store, key, stream, candidate), { status: "skipped", reason: "filtered-sensitive-or-control" });
            } else candidates.push(candidate);
          } });
          throwIfUpdateRequested();
          stage = "select";
          const selections = await selectCandidates(config, runner, candidates, () => client.check());
          stage = "ingest";
          for (const [index, candidate] of candidates.entries()) {
            throwIfUpdateRequested();
            const selection = selections.get(index);
            if (!selection) {
              await client.commit(async () => recordLedger(
                store, ledgerItem(store, key, stream, candidate), { status: "skipped", reason: "not-selected" },
              ));
              continue;
            }
            selectedCount += 1;
            const terms = selectedRedactTerms(candidate, selection);
            const content = sanitize(candidate.content, terms);
            const title = sanitize(String(selection.title ?? candidate.title), terms);
            const attribution = Object.fromEntries(
              Object.entries(candidate.attribution)
                .map(([key, value]) => [key, sanitize(value, terms).trim()] as const)
                .filter(([, value]) => Boolean(value) && value !== "[REDACTED]"),
            );
            const item = ledgerItem(store, key, stream, candidate);
            await client.commit(async () => {
              const origin = larkOriginTitle(store, item, content, title, (prior) => sanitize(prior, terms), options.account);
              const receipt = await ingestExternalText(config, store, content, {
                title: origin.title,
                kind: candidate.kind,
                originalUri: item.uri,
                metadata: {
                  provider: "lark",
                  ...(options.account ? { collector_account: options.account.account_id, sharing_consent_version: options.account.consent_version ?? 1, knowledge_visibility: "shared" } : {}),
                  stream,
                  source_version: item.version,
                  ...(origin.nativeTitleHash ? { lark_native_title_hash: origin.nativeTitleHash } : {}),
                  observed_at: candidate.observed_at,
                  relevance_reason: sanitize(String(selection.relevance_reason ?? "durable evidence"), terms),
                  business_tags: Array.isArray(selection.business_tags) ? selection.business_tags.map(String).slice(0, 20) : [],
                  memory_scope: selection.memory_scope ?? "workspace",
                  retention: selection.retention ?? "durable",
                  retention_until: selection.retention_until ?? "",
                  ...(candidate.source_url ? { source_url: candidate.source_url, source_label: candidate.source_label } : {}),
                  ...attribution,
                },
              });
              inserted += Number(receipt.inserted || receipt.provenance_updated);
              recordLedger(store, item, {
                status: "done", sourceId: receipt.source_id,
                digest: selectionDigest(externalEvidenceTitle(origin.title), options.account),
              });
            });
          }
          await client.commit(async () => finishWindow(store, stream, String(window.end), { stream, seen: fetched.seen, selected: selections.size, inserted, inaccessible: fetched.inaccessible }));
          store.setState(collectorStateKey(config, `failure.${stream}`), "null");
          completed.push(stream);
        } catch (error) {
          if (isUpdatePreempted(error)) throw error;
          if (error instanceof AgentBudgetExhausted) {
            // Keep the exact reserved window and all item receipts. A Worker
            // quota is not a Lark permission error or a failed API request.
            const db = store.connect();
            try {
              db.prepare("UPDATE collector_checkpoints SET status='pending',updated_at=? WHERE provider=? AND stream=?")
                .run(utcNow(),collectorProvider(config),stream);
            } finally { db.close(); }
            return {code:75,result:{status:"busy",reason:"worker-"+error.reason,retry:true,
              streams_completed:completed.length,new_sources:inserted,items_recorded:selectedCount,
              error_categories:[...new Set(errors)],failures,health:collectorHealth(config,store).status}};
          }
          const category = error instanceof LarkNativeError ? error.category : stage === "select" ? "selection" : "unknown";
          // Persist structure only: CLI bodies and model text can contain private
          // evidence and must never become collector diagnostics.
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
          const failure = { stream, stage, category, ...( /^[A-Z_0-9]{2,40}$/.test(code) ? { code } : {}), ...(error instanceof LarkNativeError && error.diagnostic ? { diagnostic: error.diagnostic } : {}), failed_at: utcNow() };
          failWindow(store, stream, category);
          store.setState(collectorStateKey(config, `failure.${stream}`), stableJson(failure));
          failures.push(failure);
          errors.push(category);
          if (category === "policy-changed") break;
        }
      }
      const progress = completed.length > 0;
      const health = collectorHealth(config, store);
      const persistentCategories = (health.streams as JsonObject[])
        .filter((stream) => Number(stream.consecutive_failures ?? 0) >= Number(settings(config).failure_alert_threshold ?? 2))
        .map((stream) => String(stream.error ?? "unknown"));
      const alert = alertDecision(config, store, progress ? [] : [...new Set([...errors, ...persistentCategories])].filter(c => c !== "policy-changed"));
      return {
        code: errors.length > 0 ? 2 : 0,
        result: {
          status: errors.length > 0 ? "degraded" : "ok",
          streams_completed: completed.length,
          candidates_seen: seen,
          items_recorded: selectedCount,
          new_sources: inserted,
          filtered,
          inaccessible,
          error_categories: [...new Set(errors)],
          failures,
          health: health.status,
          progress_made: progress,
          retry: errors.length > 0,
          ...alert,
        },
      };
    });
  } catch (error) {
    if (isUpdatePreempted(error)) {
      return { code: 75, result: { status: "busy", reason: "update-preempted", error_categories: ["update_preempted"], retry: true, new_sources: 0, health: collectorHealth(config, store).status, progress_made: false, alert_required: false, alert_categories: [], alert_message: null, alert_suppressed: "expected-update-preemption" } };
    }
    if (error instanceof Error && error.message.startsWith("another Business Wiki Lark collector")) {
      return { code: 75, result: { status: "busy", error_categories: ["collector_busy"], retry: true, new_sources: 0, health: collectorHealth(config, store).status, progress_made: false, alert_required: false, alert_categories: [], alert_message: null, alert_suppressed: "expected-busy" } };
    }
    throw error;
  }
}

function notePolicy(document: JsonObject, action: string): void {
  const history = Array.isArray(document.lark_policy_changes) ? document.lark_policy_changes : [];
  document.lark_policy_changes = [...history, { at: utcNow(), action }];
}

export async function setLarkEnabled(config: BusinessWikiConfig, enabled: boolean): Promise<Record<string, unknown>> {
  requireLarkHost();
  const lease = new ExclusiveLease(new LarkSharing(config).statePath, "Lark sharing settings");
  return lease.run(async () => {
    const path = join(config._brain_home, "config.json");
    const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
    const connectors = object(document.connectors);
    const changed = Boolean(object(connectors.lark).enabled) !== enabled;
    const previous = object(connectors.lark);
    connectors.lark = { ...previous, enabled, policy_revision: Number(previous.policy_revision ?? 0) + Number(changed) };
    if (changed) notePolicy(document, enabled ? "enabled" : "disabled");
    document.connectors = connectors;
    atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
    config.connectors = connectors;
    if (enabled) refreshWakeSignal(config._brain_home, "lark-enabled");
    return { enabled, changed };
  });
}

export function hasLarkCollectors(config: BusinessWikiConfig): boolean {
  return Boolean(object(object(config.connectors).lark).enabled);
}

export function larkAccountConfig(config: BusinessWikiConfig, account: LarkAccountExecution): BusinessWikiConfig {
  return {
    ...config,
    connectors: { ...object(config.connectors), lark: { ...object(object(config.connectors).lark), enabled: true } },
    lark_collector: { ...object(config.lark_collector), lark_cli_executable: account.executable, account_namespace: account.provider_namespace },
  };
}

/** Keep the legacy collector unchanged; explicitly connected members add independent cursors. */
export async function collectLarkAll(config: BusinessWikiConfig, store: Store, options: { streams?: LarkStream[] } = {}): Promise<{ code: number; result: Record<string, unknown> }> {
  requireLarkHost();
  const sharing = new LarkSharing(config);
  const accounts = sharing.executions();
  const enabled = Boolean(object(object(config.connectors).lark).enabled);
  const legacyEnabled = enabled && sharing.usesLegacyCollector();
  if (!enabled || (accounts.length === 0 && !legacyEnabled)) {
    if (!store.readOnly) store.setState("lark.members.pending", "0");
    return { code: 0, result: { status: "disabled", new_sources: 0, alert_required: false, alert_message: null } };
  }
  if (store.readOnly) throw new Error("Lark collection requires a writable Store");
  const generation = sharing.policyRevision();
  const previousGeneration = Number(store.getState("lark.members.policy-revision") ?? 0);
  store.setState("lark.members.policy-revision", String(generation));
  const legacyAccount = sharing.legacyExecution();
  const collectLegacy = (): ReturnType<typeof collectLark> => legacyAccount
    ? collectLark(larkAccountConfig(config, legacyAccount), store, { ...options, account: legacyAccount })
    : collectLark(config, store, options);
  if (accounts.length === 0) { store.setState("lark.members.pending", "0"); return collectLegacy(); }
  const results: Array<Record<string, unknown>> = [];
  let code = 0;
  const maximum = Math.max(1, Math.min(Number(object(config.lark_collector).max_accounts_per_run ?? 2), 20));
  const previous = generation > previousGeneration ? 0 : Number(store.getState("lark.members.cursor") ?? 0);
  const start = Number.isFinite(previous) ? previous % accounts.length : 0;
  if (legacyEnabled && start === 0) {
    const legacy = await collectLegacy();
    results.push({ account: "legacy", ...legacy.result }); code = legacy.code;
    if (legacy.code === 75) return legacy;
  }
  const selected = accounts.slice(start, start + maximum);
  let completedAccounts = 0;
  for (const account of selected) {
    throwIfUpdateRequested();
    const streams = account.streams.filter((stream): stream is LarkStream => LARK_STREAMS.includes(stream as LarkStream) && (!options.streams || options.streams.includes(stream as LarkStream)));
    if (streams.length === 0) { completedAccounts += 1; continue; }
    const memberConfig = larkAccountConfig(config, account), memberStore = new Store(memberConfig, { readOnly: false });
    memberStore.initialize();
    try {
      const collected = await collectLark(memberConfig, memberStore, { streams, account });
      results.push({ account_id: account.account_id, ...collected.result });
      if (collected.code === 75) { code = 75; break; }
      if (collected.code !== 0 && code === 0) code = collected.code;
    } catch (error) {
      if (isUpdatePreempted(error)) throw error;
      // Never persist a native CLI body, token, profile path or another member's identity.
      results.push({ account_id: account.account_id, status: "authorization-required", new_sources: 0, alert_required: false, alert_message: null });
      if (code === 0) code = 2;
    }
    completedAccounts += 1;
  }
  store.setState("lark.members.cursor", String((start + completedAccounts) % accounts.length));
  const remaining = Math.max(0, accounts.length - start - completedAccounts);
  store.setState("lark.members.pending", String(remaining));
  if (remaining > 0) refreshWakeSignal(config._brain_home, "lark-members-remaining");
  return { code, result: { status: code === 0 ? "ok" : code === 75 ? "busy" : "degraded", accounts: results, connected_accounts: accounts.length, accounts_remaining: remaining, new_sources: results.reduce((sum, item) => sum + Number(item.new_sources ?? 0), 0), progress_made: results.some(item => item.progress_made === true), alert_required: results.some(item => item.alert_required === true), alert_message: results.find(item => item.alert_required === true)?.alert_message ?? null, knowledge_visibility: "shared" } };
}

export function larkGroupPolicy(config: BusinessWikiConfig): Record<string, unknown> {
  return groupPolicy(config);
}

export function listLarkGroups(config: BusinessWikiConfig): Array<Record<string, unknown>> {
  const client = new LarkClient(config);
  const all = enumerateGroups(config, client, false);
  const unmuted = new Set(enumerateGroups(config, client, true).keys());
  const selected = new Set((groupPolicy(config).selected_chat_ids as string[]) ?? []);
  return [...all].map(([id, chat]) => ({ chat_id: id, name: string(chat.name) || "(unnamed group)", muted: !unmuted.has(id), selected: selected.has(id) }));
}

export function setLarkGroupMode(config: BusinessWikiConfig, mode: "unmuted" | "selected", ids: string[]): Record<string, unknown> {
  if (!new Set(["unmuted", "selected"]).has(mode)) throw new Error("group mode must be unmuted or selected");
  const selected = [...new Set(ids)];
  if (selected.some((id) => !/^oc_[A-Za-z0-9_-]{6,}$/.test(id))) throw new Error("group_chat_allowlist contains an invalid chat id");
  if (mode === "selected") {
    const members = new Set(listLarkGroups(config).map((item) => String(item.chat_id)));
    const missing = selected.filter((id) => !members.has(id));
    if (missing.length > 0) throw new Error(`selected group is not an active membership: ${missing.join(",")}`);
  }
  requireLarkHost();
  const lease = new ExclusiveLease(new LarkSharing(config).statePath, "Lark sharing settings");
  lease.acquire();
  try {
  const path = join(config._brain_home, "config.json");
  const document = JSON.parse(readFileSync(path, "utf8")) as JsonObject;
  const connectors = object(document.connectors), policy = object(connectors.lark);
  connectors.lark = { ...policy, policy_revision: Number(policy.policy_revision ?? 0) + 1 };
  document.connectors = connectors;
  notePolicy(document, "groups-" + mode);
  const lark = object(document.lark_collector);
  lark.group_chat_mode = mode;
  lark.group_chat_allowlist = mode === "selected" ? selected : [];
  document.lark_collector = lark;
  atomicWrite(path, `${JSON.stringify(document, null, 2)}\n`, 0o600);
  config.connectors = connectors;
  config.lark_collector = lark;
  return { changed: true, mode, selected_chat_ids: mode === "selected" ? selected : [], historical_evidence_unchanged: true };
  } finally { lease.release(); }
}

export async function importLarkDocument(config: BusinessWikiConfig, store: Store, document: string, title?: string, kind = "document", options: { allowPlaintext?: boolean } = {}): Promise<Record<string, unknown>> {
  const client = new LarkClient(config);
  const target = larkSourceUrl(document) || (/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(document) ? document : "");
  if (!target) throw new Error("Use a Feishu or Lark HTTPS document URL or a document token");
  const fetched = object(client.run(["docs", "+fetch", "--doc", target, "--doc-format", "markdown", "--detail", "simple"]));
  const value = Object.keys(object(fetched.document)).length > 0 ? object(fetched.document) : fetched;
  const content = string(value.content);
  if (!content) throw new Error("Lark document returned no content");
  const key = pseudonymKey(config, store);
  const external = reference(key, "docs.opened:external", string(value.document_id ?? target));
  const revision = reference(key, "docs.opened:version", string(value.revision_id ?? `content-${sha256(content)}`));
  const sourceUrl = larkSourceUrl(pick(value, "url", "web_url", "link")) || larkSourceUrl(document);
  const receipt = await ingestExternalText(config, store, options.allowPlaintext === true ? content : sanitize(content, []), {
    allowPlaintext: options.allowPlaintext === true,
    title: sanitize(title ?? string(value.title ?? "飞书文档"), []),
    kind,
    originalUri: `lark://docs.opened/${external}/${revision}`,
    metadata: {
      provider: "lark",
      stream: "docs.opened",
      source_version: revision,
      ingest_mode: "explicit-lark-import",
      ...(sourceUrl ? { source_url: sourceUrl, source_label: sourceLabel(sourceUrl, "document") } : {}),
    },
  });
  return { ...receipt };
}
