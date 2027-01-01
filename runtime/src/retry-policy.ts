import { createHash } from "node:crypto";

import type { BusinessWikiConfig, QueueRow } from "./contracts.js";

type JsonObject = Record<string, unknown>;

export type QueueFailureKind = "transient" | "semantic";

export interface QueueFailureCategory {
  key: string;
  label: string;
  detail: string;
  kind: QueueFailureKind;
}

export interface ProviderFailureSummary {
  provider: "traex" | "codex" | "claude";
  model: string;
  category: string;
  occurrences: number;
}

export type QueueSchedule = "quick" | "provider" | "cooldown" | "budget" | "review";

// Only typed output failures can stamp a batch. Keep the first retry
// intact so a transient failure can still reuse the validated analysis.
const roleFailure = "all configured Agent providers failed for role ";
const providerError = "AgentInvocationFailure: " + roleFailure;
export const outputRetry = "AgentInvocationFailure: output ";
const limited = outputRetry + "limit exceeded ";
const rejected = outputRetry + "validation failed ";
export const updateInterruption = "preempted by higher-priority Business Wiki update";
export const retryAlone = limited + "(retry separately). ";
const rejectedAlone = rejected + "(retry separately). ";
const isolated = [retryAlone, rejectedAlone];
const redraft = "Redraft for review. ";
const pause = /^\[(budget|cooldown)\] /;
export const isolatedOutputPatterns = isolated.map(prefix => prefix + "*");
export function outputRetryHint(rows: QueueRow[], kind: "output-limit" | "ruling-limit" | "invalid-output" = "output-limit"): string {
  const invalid = kind === "invalid-output";
  const alone = invalid ? rejectedAlone : retryAlone;
  // If a compact draft reached adjudication, keep using that same draft
  // request on later attempts instead of switching back to a longer one.
  if (rows.length < 2) {
    const prior = String(rows[0]?.error ?? "");
    const previous = proposalRetry(prior);
    // Reuse the draft and objection for the first retry. If even the
    // compact ruling overflowed, make a smaller draft and review it anew.
    if (previous === "redraft" || (kind === "ruling-limit" && !prior.startsWith(rejectedAlone) &&
        (previous === "adjudicator" || previous === "both"))) return alone + redraft;
    if (previous === "extractor" || previous === "both") return alone + "Compact draft. ";
    if (invalid && previous === "adjudicator") return alone + "Compact ruling. ";
    return alone;
  }
  const ids = rows.map(row => row.id).sort();
  const key = createHash("sha256").update(JSON.stringify(ids)).digest("hex");
  const batch = `(batch ${key}). `;
  return rows.every(row => String(row.error ?? "").startsWith(limited + batch) ||
    String(row.error ?? "").startsWith(rejected + batch)) ? alone : (invalid ? rejected : limited) + batch;
}

export function retryIndividually(error: unknown): boolean {
  const value = String(error ?? "");
  if (isolated.some(prefix => value.startsWith(prefix))) return true;
  // Older queues have no group marker. Only isolate a provider failure
  // whose reported attempts all reached their output limits.
  if (!value.startsWith(providerError)) return false;
  return onlyOutputLimits(providerFailureBreakdown(value));
}

export function onlyOutputLimits(attempts: ProviderFailureSummary[]): boolean {
  return attempts.length > 0 && attempts.every(item => item.category === "output-limit");
}

export function legacyReviewLimit(error: unknown): boolean {
  return typeof error === "string" && error.startsWith(roleFailure + "skeptic: ") &&
    onlyOutputLimits(providerFailureBreakdown(error));
}

// Keep the isolation prefix used for ordering. Replace the pause on
// successive deferrals so the original stage never moves out of reach.
export function deferredRetry(error: unknown, reason: string, kind: "budget" | "cooldown"): string {
  if (!retryIndividually(error)) return reason;
  const value = String(error);
  const prefix = isolated.find(p => value.startsWith(p));
  const stage = prefix ? value.slice(prefix.length).replace(pause, "") : value.slice("AgentInvocationFailure: ".length);
  return (prefix ?? retryAlone) + `[${kind}] ` + stage;
}

/** Only the leading provider role identifies the failed stage. An
 * adjudication retry can keep the original extraction and review inputs. */
export function proposalRetry(error: unknown): "extractor" | "adjudicator" | "both" | "redraft" | "validation" | undefined {
  if (!retryIndividually(error)) return;
  const raw = String(error);
  const prefix = isolated.find(p => raw.startsWith(p));
  const value = prefix ? prefix + raw.slice(prefix.length).replace(pause, "") : raw;
  if (isolated.some(prefix => value.startsWith(prefix + redraft))) return "redraft";
  // Preserve the compact draft request AND the need to review a new
  // no-op if that draft previously reached adjudication.
  if (isolated.some(prefix => value.startsWith(prefix + "Compact draft. " + roleFailure + "adjudicator: "))) return "both";
  if (value.startsWith(rejectedAlone)) {
    if (value.startsWith(rejectedAlone + "Compact draft. ")) return "extractor";
    if (value.startsWith(rejectedAlone + "Compact ruling. ")) return "adjudicator";
    return "validation";
  }
  return value.startsWith(retryAlone + roleFailure + "adjudicator: ") || value.startsWith(providerError + "adjudicator: ")
    ? "adjudicator" : "extractor";
}

// Existing queues carry the scheduler's reason in error. Match its leading
// marker only. An arbitrary future timestamp may just be a new scheduled item.
export const scheduleHintLength = 96;
export function queueSchedule(status: string, attempts: number, error: unknown): QueueSchedule | undefined {
  if (status === "quarantined") return "review";
  if (status !== "queued") return;
  const hint = String(error ?? "").slice(0, scheduleHintLength);
  if (hint.startsWith("all Agent providers cooling down until ")) return "cooldown";
  if (/^Background work deferred by (requests|deadline) budget$/.test(hint)) return "budget";
  const prefix = isolated.find(p => hint.startsWith(p));
  const paused = prefix && pause.exec(hint.slice(prefix.length))?.[1];
  if (paused === "budget" || paused === "cooldown") return paused;
  if (hint === updateInterruption ||
      hint === "source batch exceeds visual review budget" || hint === "remaining complete event windows require review" ||
      hint === "recovered orphaned processing item" || hint === "new provenance arrived during processing") return;
  if (attempts > 0) return "quick";
  if (hint.startsWith(outputRetry) || hint.startsWith(providerError)) return "provider";
}

export function scheduledReason(schedule: QueueSchedule, error: unknown): QueueFailureCategory | { key: string; label: string; detail: string } {
  if (schedule === "budget") {
    return { key: "run-budget", label: "等待下一轮整理", detail: "本轮时间或调用次数已用完。资料已保留，本次延后不计入失败。" };
  }
  if (schedule === "cooldown") {
    return { key: "provider-cooldown", label: "等待后台工具恢复", detail: "后台工具正在冷却。本次没有发起新调用，资料仍在队列中。" };
  }
  return queueFailureCategory(error);
}

const PROVIDER_FAILURE_LABELS: Record<string, string> = {
  "agent-auth": "Agent 身份不可用",
  "model-unavailable": "所选模型不可用",
  "vision-unavailable": "图片能力不可用",
  "agent-timeout": "模型调用超时",
  "output-limit": "模型输出超限",
  "repository-timeout": "仓库身份查询超时",
  "response-schema-invalid": "编译结构不兼容",
  "invalid-output": "模型输出未通过校验",
  "provider-transient": "模型服务暂时不可用",
  "process-failed": "Agent 进程未完成",
  other: "未知 Agent 故障",
};

function workerConfig(config: BusinessWikiConfig): JsonObject {
  return config.worker && typeof config.worker === "object" && !Array.isArray(config.worker)
    ? config.worker as JsonObject
    : {};
}

function boundedPolicyNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const numeric = Number(value);
  return Math.max(minimum, Math.min(Number.isFinite(numeric) ? numeric : fallback, maximum));
}

export function providerFailureCategory(raw: unknown): string {
  if (raw instanceof Error && raw.name === "ValidationError") return "invalid-output";
  const error = String(raw ?? "");
  if (/^Agent output (?:validation failed|is not valid JSON):/i.test(error)) return "invalid-output";
  if (/^(?:Error: )?Repository identity lookup timed out\./.test(error)) return "repository-timeout";
  if (/output limit exceeded|maximum output tokens exceeded|Agent output exceeded the 16 MB limit/i.test(error)) return "output-limit";
  if (/\b401\s+Unauthorized\b|\bUnauthorized\s*\(\s*401\s*\)|Invalid token|authentication|credential|not logged in|login required/i.test(error)) return "agent-auth";
  if (/model .* unavailable|metadata could not be resolved|thread\/start/i.test(error)) return "model-unavailable";
  if (/(?:image|vision).*(?:unsupported|not supported|unavailable)|does not support (?:image|vision)/i.test(error)) return "vision-unavailable";
  if (/timed out|timeout waiting|timeout/i.test(error)) return "agent-timeout";
  if (/invalid_json_schema|invalid schema for response_format|response_format[^\n]*schema/i.test(error)) return "response-schema-invalid";
  if (/output is not valid JSON|schema|validation|validate|missing required property|unexpected property|too many items|too few items/i.test(error)) return "invalid-output";
  if (/no healthy upstream|server_error|temporarily unavailable|connection reset|ECONN|\b(?:stream disconnected before completion|llm response empty stream)\b/i.test(error)) return "provider-transient";
  if (/executable was not found|Agent exited|app-server initialize|EACCES|ENOENT/i.test(error)) return "process-failed";
  return "other";
}

export function providerFailureBreakdown(raw: unknown): ProviderFailureSummary[] {
  const error = String(raw ?? "");
  const values = new Map<string, ProviderFailureSummary>();
  for (const match of error.matchAll(/(traex|codex|claude)\/([^#| ]+)(?:#\d+)?: ([\s\S]*?)(?= \| (?:traex|codex|claude)\/|$)/gi)) {
    const provider = match[1]!.toLocaleLowerCase() as "traex" | "codex" | "claude";
    const model = String(match[2] ?? "default").slice(0, 120);
    const category = providerFailureCategory(match[3]);
    const key = `${provider}\u0000${model}\u0000${category}`;
    const current = values.get(key);
    if (current) current.occurrences += 1;
    else values.set(key, { provider, model, category, occurrences: 1 });
  }
  return [...values.values()].sort((left, right) => left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model) || left.category.localeCompare(right.category));
}

export function normalizedFailureSignature(raw: unknown): string {
  const normalized = String(raw ?? "")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\b[0-9a-f]{8,}\b/gi, "[ID]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[TOKEN]")
    .replace(/\b\d+\b/g, "[N]")
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(normalized).digest("hex");
}

export function queueFailureCategory(raw: unknown): QueueFailureCategory {
  const error = String(raw ?? "");
  if (/Agent quarantine|decision.*quarantine|verdict.*quarantine/i.test(error) && !error.startsWith("AgentInvocationFailure: ")) {
    return {
      key: "needs-review",
      label: "暂时无法形成可靠结论",
      detail: "自动编译判断本批证据暂不适合进入已发布知识；系统会在较长冷却后重新评估，新证据到达时会立即重新排队。",
      kind: "semantic",
    };
  }
  if (/all configured Agent providers failed/i.test(error)) {
    const providers = providerFailureBreakdown(error);
    const labels = providers.map((item) => `${item.provider === "traex" ? "TraeX" : item.provider === "claude" ? "Claude" : "Codex"}：${PROVIDER_FAILURE_LABELS[item.category] ?? item.category}`).join("；");
    return {
      key: "providers-failed",
      label: "后台 Agent 未完成任务",
      detail: labels ? `${labels}。这是一次批次级故障，受影响记录数不等于模型调用次数。` : "本轮未完成编译，后台会按原设置重试。",
      kind: "transient",
    };
  }
  const category = providerFailureCategory(raw);
  if (category === "repository-timeout") {
    return { key: category, label: PROVIDER_FAILURE_LABELS[category]!, detail: "本机 Git 未及时返回仓库身份。任务已保留，重试时将重新核实适用范围。", kind: "transient" };
  }
  if (category === "output-limit") {
    return { key: category, label: PROVIDER_FAILURE_LABELS[category]!, detail: "模型在输出上限内未能返回完整结果。本次结果未采用，任务保留待重试。", kind: "transient" };
  }
  if (category === "agent-auth") {
    return { key: "agent-auth", label: "Agent 身份暂时不可用", detail: "后台模型身份当时未通过校验；身份恢复或短冷却到期后会自动重试。", kind: "transient" };
  }
  if (category === "model-unavailable") {
    return { key: "model-unavailable", label: "模型暂时不可用", detail: "所选模型或会话元数据当时不可用；模型恢复或短冷却到期后会自动重试。", kind: "transient" };
  }
  if (category === "agent-timeout") {
    return { key: "agent-timeout", label: "模型调用超时", detail: "后台模型没有在本轮时间预算内返回；系统会进行有界快速重试。", kind: "transient" };
  }
  if (category === "response-schema-invalid") {
    return { key: "response-schema-invalid", label: "编译结构与 Agent 不兼容", detail: "请求在模型执行前被输出结构校验拒绝；系统会暂停重复调用，升级或修复结构后再自动恢复。", kind: "transient" };
  }
  if (category === "invalid-output") {
    return { key: "invalid-output", label: "模型输出未通过校验", detail: "模型返回内容不符合确定性结构要求，系统没有发布它，并会自动重新尝试。", kind: "transient" };
  }
  if (category === "provider-transient") {
    return { key: category, label: "模型服务暂时不可用", detail: "这次请求没有收到完整结果。原始资料已保留，后台会稍后重试。", kind: "transient" };
  }
  if (category === "process-failed") {
    return { key: "providers-failed", label: "后台工具未完成任务", detail: "后台会按原设置重试，现有知识仍可查询。", kind: "transient" };
  }
  return { key: "processing-failed", label: "后台整理未完成", detail: "本轮没有形成可安全发布的结果；系统会在短冷却后再次尝试。", kind: "transient" };
}

export function automaticRecheckDelaySeconds(config: BusinessWikiConfig, raw: unknown): number {
  const worker = workerConfig(config);
  const category = queueFailureCategory(raw);
  if (category.kind === "semantic") {
    const hours = boundedPolicyNumber(worker.decision_recheck_hours, 6, 0.5, 168);
    return Math.round(hours * 3_600);
  }
  const minutes = boundedPolicyNumber(worker.failure_recheck_minutes, 30, 5, 1_440);
  return Math.round(minutes * 60);
}

export function recoverableAfterAgentSuccess(raw: unknown): boolean {
  // Success on another record does not resolve an isolated output failure.
  const value = String(raw ?? "");
  return !isolated.some(prefix => value.startsWith(prefix)) && queueFailureCategory(value).kind === "transient";
}
