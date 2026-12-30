import type { Delivery } from "./lark-progress";
import { count, dateLabel, esc, toolLabel } from "./display";

interface Background {
  configured?: string;
  selected?: string | null;
  last_provider?: string | null;
  last_attempt_at?: string | null;
  last_success_provider?: string | null;
  last_success_at?: string | null;
  last_failure_at?: string | null;
  last_failure_category?: string | null;
  last_failure_provider?: string | null;
  retry_at?: string | null;
  invocations?: number | null;
  failed_invocations?: number | null;
  interrupted_invocations?: number | null;
  model_mode?: string;
  model_alias?: string;
  fallback_allowed?: boolean;
}
interface Coverage {
  audited_pages?: number;
  attempted_pages?: number;
  pending_pages?: number;
  remaining_pages?: number;
  total_pages?: number;
  scan_complete?: boolean;
  sweep_complete?: boolean;
}
export interface Check {
  kind: string;
  status: string;
  finished_at?: string;
  segment?: { slug: string; reason: string; completed: number; total: number; awaiting_evidence?: number; retry_in_seconds?: number };
  report?: { issue_count?: number; error_summary?: string; coverage?: Coverage };
  retry_after_seconds?: number;
}
export interface RetrySummary {
  quarantined?: number;
  quick_retry?: number;
  provider_wait?: number;
  budget_wait?: number;
  next_retry_at?: string | null;
}
export interface Health {
  retry_summary?: RetrySummary;
  overall?: string;
  background?: Background;
  checks?: Check[];
  scheduler?: { platform?: string; healthy?: boolean; loaded?: boolean; conflict?: boolean };
  lark?: {
    status?: string;
    streams?: Array<{
      status: string;
      stream_label?: string;
      stream: string;
      discovered_through?: string;
      stale?: boolean;
      delivery?: Delivery | null;
    }>;
  };
}
interface Debt {
  pending?: number;
  ready?: number;
  cooling?: number;
  waiting_for_evidence?: number;
  oldest_at?: string;
  next?: Array<{ slug: string; reason: string; retry_at?: string | null; resume_on?: string; completed?: number; total?: number; finding?: string; awaiting_evidence?: number }>;
  days?: Array<{ day: string; added: number; completed: number; failed: number; last_pending: number }>;
}
export interface Maintenance {
  semantic?: Debt;
  deep?: Debt;
  index?: { indexed: number; unindexed: number; pages: number; oldest_unindexed_created_at?: string; backlog?: Debt };
}
const names: Record<string, string> = { structural: "结构检查", deep: "深度巡检", semantic: "语义巡检" };
const meanings: Record<string, string> = {
  "run-budget": "本轮时间或调用次数已用完",
  "in-progress": "分段检查中",
  "segment-planned": "已安排分段检查",
  "segment-preflight-failed": "分段检查准备失败",
  reviewed: "分段和整页复核已完成",
  "needs-evidence": "需要补充证据",
  "review-concern": "发现疑点，等待复查",
  "review-not-accepted": "复核退回",
  "invalid-audit-output": "检查结果未通过格式或覆盖校验",
  "validation-rejected": "输出校验未通过",
  "missing-cited-evidence": "引用、原文或字符位置需要核对",
  "review-unavailable": "复核暂时不可用",
  "unit-over-budget": "单段过长",
  "coherence-over-budget": "整页复核超限",
  "snapshot-changed": "资料已更新，重新检查",
  "isolated-single-page": "单页独立复查",
  "index-unavailable": "条件补齐暂时中断",
  conflict: "适用条件存在冲突",
  "candidate-exceeds-prompt-budget": "候选资料过长",
  "review-needs-split": "拆开单独复核",
  timeout: "请求超时",
  "agent-auth": "需要重新登录后台工具",
  "agent-timeout": "模型调用超时",
  "output-limit": "模型输出超限",
  "repository-timeout": "仓库身份查询超时",
  "vision-unavailable": "当前模型暂时无法读图",
  "model-unavailable": "工具所选模型暂时不可用",
  "response-schema-invalid": "模型与输出格式不兼容",
  "provider-transient": "模型服务暂时不可用",
  other: "未识别的调用故障",
  "login-required": "需要登录",
  authentication: "登录失效",
  auth: "登录失效",
  "invalid-output": "输出未通过校验",
  "permission-denied": "缺少权限",
  "account-changed": "登录账号有变化",
  "capture-disabled": "采集已关闭",
  "identity-unverified": "原账号待核对",
  integrity: "回执或文件需要核对",
  "process-failed": "工具进程未正常完成",
};
export function reason(key: string | null | undefined) {
  return key ? (Object.hasOwn(meanings, key) ? meanings[key] : key) : "暂无记录";
}

export function retryNotice(summary?: RetrySummary) {
  if (!summary) return { title: "还没有重试统计", body: "暂时无法确认等待中的任务。" };
  const provider = Number(summary.provider_wait ?? 0);
  const quick = Math.max(0, Number(summary.quick_retry ?? 0) - provider);
  const review = Number(summary.quarantined ?? 0);
  const budget = Number(summary.budget_wait ?? 0);
  const parts = [
    provider && `${count(provider)} 条等待后台工具重试`,
    quick && `${count(quick)} 条等待快速重试`,
    review && `${count(review)} 条等待复查`,
    budget && `${count(budget)} 条因本轮处理时间或次数用完而延后`,
  ].filter(Boolean);
  const action = summary.next_retry_at
    ? Date.parse(summary.next_retry_at) <= Date.now() ? "已有任务到期，等待下一轮整理。" : "最早可重试或复查时间为 " + dateLabel(summary.next_retry_at) + "。"
    : "";
  return {
    title: quick || provider || review ? "等待重试与复查" : budget ? "等待下一轮整理" : "当前没有记录等待重试或复查",
    body: parts.length ? parts.join("，") + "。" + action : "原始资料会保留，整理通过后可在知识页查看。",
  };
}

interface ProviderCircuit {
  status?: string;
  category?: string | null;
  retry_at?: string | null;
  last_success_at?: string | null;
  last_failure_at?: string | null;
}

export function circuitCard(key: "traex" | "codex" | "claude", agent: {
  available?: Record<string, boolean>;
  allowed?: string[];
  provider_circuits?: Record<string, ProviderCircuit>;
}) {
  const circuit = agent.provider_circuits?.[key];
  const enabled = agent.allowed?.includes(key);
  const installed = agent.available?.[key];
  const cooling = circuit?.status === "cooling-down";
  const label = enabled === false ? "后台未启用"
    : installed === false ? "未找到工具" : cooling ? "等待重试"
    : circuit?.last_failure_at ? "等待恢复确认"
    : circuit?.last_success_at ? "最近调用成功" : "尚未验证";
  const detail = enabled === false ? (installed === false ? "未找到本机命令" : "当前后台设置不会调用此工具")
    : installed === false ? "请检查安装或命令路径"
    : cooling ? reason(circuit.category) + (circuit.retry_at ? " · " + dateLabel(circuit.retry_at) + " 后可重试" : "")
    : circuit?.last_failure_at ? reason(circuit.category) + " · " + dateLabel(circuit.last_failure_at)
    : circuit?.last_success_at ? "最近成功 " + dateLabel(circuit.last_success_at) : "尚无成功记录";
  const attention = enabled !== false && (installed === false || cooling || circuit?.last_failure_at);
  return `<article><div><strong>${toolLabel(key)}</strong><span class="runtime-state ${attention ? "error" : ""}">${label}</span></div><small>${esc(detail)}</small></article>`;
}
export function frontendNotice(status?: {unavailable?: string[]; refresh_required?: string[]}): string {
  const missing = status?.unavailable?.map(toolLabel).join("、");
  const refresh = status?.refresh_required?.map(toolLabel).join("、");
  return [
    missing ? `本机找不到 ${missing} 命令，前台接入暂不可用。已保留接入记录。` : "",
    refresh ? `本机已找到 ${refresh}，前台接入尚未重新安装。确认需要后可用 install 恢复。` : "",
  ].filter(Boolean).join(" ");
}

export function providerLine(background?: Background) {
  if (!background?.configured) return "后台工具待确认";
  if (background.configured === "auto") return "后台自动选择 · " + toolLabel(background.selected);
  return "后台只用 " + toolLabel(background.configured);
}
export function policyLine(value: string) {
  return value === "auto"
    ? "依次尝试 TraeX、Codex、Claude Code，跳过不可用或等待重试的工具。失败时可能将同一份资料交给下一个工具。"
    : "后台只用 " + toolLabel(value) + "。暂时不可用时保留任务，稍后自动重试。前台工具和采集设置保持原样。";
}
function reviewState(row: NonNullable<Debt["next"]>[number], delayed = Boolean(row.retry_at || row.resume_on === "evidence-change")) {
  const held = row.awaiting_evidence || 0;
  const continuing = held > 0 && row.reason === "needs-evidence" && !delayed;
  const parts = [continuing ? "继续核查其余段落" : reason(row.reason)];
  if (row.total) parts.push("通过 " + count(row.completed) + " / " + count(row.total) + " 段");
  if (held) parts.push(count(held) + " 段待补证");
  if (row.resume_on === "evidence-change") parts.push("等待页面或引用依据更新");
  if (row.resume_on === "additional-citations")
    parts.push(!held ? "待核对终审所需原文" : held > 1 && !row.completed ? "待合并核对各段原文" : "待核对同一结论的其他引用");
  return parts.join(" · ") + retryWindow(row.retry_at);
}
function retryWindow(retryAt?: string | null) {
  if (!retryAt) return "";
  const due = Date.parse(retryAt);
  if (!Number.isFinite(due)) return " · 重试时间待确认";
  return due <= Date.now() ? " · 已到重试时间，正在排队" : " · 最早可于 " + dateLabel(retryAt) + " 重试";
}
function checkText(check: Check) {
  const c = check.report?.coverage,
    segment = check.segment;
  const parts: string[] = [];
  if (check.status === "error") parts.push(check.report?.error_summary || "本轮未完成，尚无质量结论");
  if (check.status === "unhealthy") parts.push("发现需要核对的问题");
  if (c?.total_pages != null) {
    if (c.attempted_pages != null) parts.push("本批尝试 " + count(c.attempted_pages) + " 页");
    parts.push("已检查 " + count(c.audited_pages) + " 页");
    if (c.scan_complete && !c.sweep_complete) parts.push(c.pending_pages
      ? "已扫完一轮，仍有 " + count(c.pending_pages) + " 页待处理"
      : "最后一批尚未完成");
    else if (c.sweep_complete) parts.push("本轮完成");
    else parts.push("尚未扫描 " + count(c.remaining_pages) + " 页");
  }
  if (segment)
    parts.push(reviewState(segment, Boolean(segment.retry_in_seconds)));
  return parts.length ? parts.join(" · ") : "最近完成于 " + dateLabel(check.finished_at);
}

export function healthMessage(health: Health, pending: number) {
  const b = health.background,
    checks = health.checks ?? [];
  const problem = checks.find((c) => c.status === "error" || c.status === "unhealthy");
  const partial =
    checks.find((c) => c.segment && !c.report?.coverage?.sweep_complete) ?? checks.find((c) => c.status === "partial");
  const problemOf = (check: Check) => names[check.kind] ?? "巡检";
  if (b?.configured && !b.selected)
    return { tone: "warn", title: "后台工具不可用", body: providerLine(b) + "，请检查工具安装和登录状态。待办会保留。" };
  if (b?.retry_at)
    return {
      tone: "warn",
      title: toolLabel(b.selected) + " 正在等待重试",
      body: reason(b.last_failure_category) + "，预计 " + dateLabel(b.retry_at) + " 后再试。",
    };
  if (problem)
    return {
      tone: "warn",
      title: problemOf(problem) + (problem.status === "error" ? "没有完成" : "需要复查"),
      body: checkText(problem),
    };
  if (health.scheduler?.conflict)
    return { tone: "warn", title: "调度方式不一致", body: "已设置手动整理，但系统仍在自动调度。请核对本库的后台任务。" };
  if (health.scheduler?.healthy === false)
    return { tone: "warn", title: "自动整理未就绪", body: "请检查后台调度状态。已发布的内容仍可搜索。" };
  if (health.lark?.status === "degraded")
    return { tone: "warn", title: "部分飞书资料尚未同步", body: "查看授权与最近一次同步记录。" };
  if (health.scheduler?.platform === "manual")
    return {
      tone: "work",
      title: pending ? count(pending) + " 条资料等待手动整理" : "当前库使用手动整理",
      body: (partial ? checkText(partial) + "。" : "") + "可在知识管理页启动一次整理和巡检。",
    };
  if (health.retry_summary?.provider_wait)
    return { tone: "work", ...retryNotice(health.retry_summary) };
  if (partial) return { tone: "work", title: problemOf(partial) + "正在分批进行", body: checkText(partial) };
  if (pending)
    return { tone: "work", title: count(pending) + " 条资料待整理", body: "整理并通过复核后，结论会出现在知识页中。" };
  if (checks.length < 3 || health.overall !== "healthy")
    return { tone: "work", title: "还没有足够的巡检记录", body: "可以先搜索已有资料，或在管理页添加新内容。" };
  return { tone: "good", title: "最近三项巡检已完成", body: "查看每项检查的覆盖范围和时间。" };
}

export function healthSections(health: Health, maintenance: Maintenance = {}, queue: Record<string, number> = {}) {
  const b = health.background ?? {};
  const pending = ["sources.queued", "events.queued", "sources.processing", "events.processing"].reduce(
    (sum, key) => sum + Number(queue[key] ?? 0),
    0,
  );
  const signal = healthMessage(health, pending);
  const checkRows = (["structural", "semantic", "deep"] as const)
    .map((kind) => {
      const item = health.checks?.find((check) => check.kind === kind);
      const labels: Record<string, string> = { healthy: "完成", partial: "进行中", unhealthy: "待复核", error: "未完成" };
      return `<div class="check-row ${item?.status === "healthy" ? "" : "warning"}"><div class="check-icon">${item?.status === "healthy" ? "✓" : item?.status === "partial" ? "◷" : "·"}</div><div><strong>${names[kind]}</strong><small>${esc(item ? checkText(item) : "还没有足够记录")}</small>${item?.finished_at ? `<small>${dateLabel(item.finished_at)}</small>` : ""}</div><span class="status-pill">${labels[item?.status ?? ""] ?? "待检查"}</span></div>`;
    })
    .join("");
  const metric = (label: string, value: string, description: string) =>
    `<div class="op-item"><small>${esc(label)}</small><strong>${esc(value)}</strong><span>${esc(description)}</span></div>`;
  const idx = maintenance.index;
  const days = idx?.backlog?.days ?? [];
  const pendingRows = (label: string, debt?: Debt) => {
    if (!debt?.pending) return "";
    const sample = debt.next ?? [];
    const hint = sample.length < debt.pending ? `<p class="op-note">这里展示其中 ${count(sample.length)} 页。其余记录仍保留在队列中。</p>` : "";
    const rows = sample.map((row) => `<div class="record-debt">
      <button type="button" class="text-button" data-slug="${esc(row.slug)}">${esc(row.slug)}</button>
      <span>${esc(reviewState(row))}</span>
      ${row.finding ? `<small>复核意见　${esc(row.finding)}</small>` : ""}
    </div>`).join("");
    const states = [
      debt.ready != null && count(debt.ready) + " 页可处理",
      debt.cooling && count(debt.cooling) + " 页等待重试",
      debt.waiting_for_evidence && count(debt.waiting_for_evidence) + " 页等待补充依据",
    ].filter(Boolean);
    return `<details class="queue-details"><summary>${label} · ${count(debt.pending)} 页待处理${states.length ? "（" + states.join("，") + "）" : ""}　最早登记于 ${dateLabel(debt.oldest_at)}</summary>${hint}${rows}</details>`;
  };
  const banner = `<article class="health-banner ${signal.tone === "warn" ? "warning" : ""}"><div class="health-orb">${signal.tone === "good" ? "✓" : signal.tone === "work" ? "◷" : "!"}</div><div><strong>${esc(signal.title)}</strong><p>${esc(signal.body)}</p></div></article><article class="health-stat"><span>待整理</span><strong>${count(pending)}</strong><small>排队和处理中</small></article><article class="health-stat"><span>后台调度</span><strong>${health.scheduler?.platform === "manual" ? "手动整理" : health.scheduler?.healthy ? "正常" : health.scheduler?.loaded ? "待检查" : "未就绪"}</strong><small>${esc(providerLine(b))}</small></article>`;
  const details = `<section class="panel"><div class="panel-heading"><h3>${esc(providerLine(b))}</h3><span class="muted">${b.fallback_allowed ? "允许换用备用工具" : "故障时保留任务"}</span></div>
    <div class="op-grid">
      ${metric("最近使用", toolLabel(b.last_provider), dateLabel(b.last_attempt_at))}
      ${metric("上次成功", dateLabel(b.last_success_at), toolLabel(b.last_success_provider))}
      ${metric("最近失败", b.last_failure_at ? reason(b.last_failure_category) : "暂无记录", b.last_failure_at ? toolLabel(b.last_failure_provider) + " · " + dateLabel(b.last_failure_at) : "尚无失败回执")}
      ${metric("实际发起调用", count(b.invocations), b.invocations == null ? "还没有足够记录" : "其中失败 " + count(b.failed_invocations) + " 次，调度中断 " + count(b.interrupted_invocations) + " 次")}
    </div>${health.retry_summary?.provider_wait ? `<p class="op-note">${esc(retryNotice(health.retry_summary).body)}可在时间线查看原因。</p>` : ""}<p class="op-note">${esc(b.model_mode === "inherit" ? "沿用工具自己的模型选择。" : "模型选择以各角色设置为准。")}调用按启动次数累计，发送前拦下的超限内容另计。${b.retry_at ? "下次尝试在 " + dateLabel(b.retry_at) + " 之后。" : ""}</p></section>
    <section class="panel"><div class="panel-heading"><h3>知识适用范围</h3><span class="muted">尚未补齐的旧页仍能搜索</span></div>
    <div class="op-grid">${metric("已补齐", count(idx?.indexed), "共 " + count(idx?.pages) + " 页")}${metric("待补齐", count(idx?.unindexed), idx?.unindexed ? "最早页面创建于 " + dateLabel(idx?.oldest_unindexed_created_at) : "按页统计")}
    ${metric("最近观测日新增", count(days[0]?.added), days[0]?.day ?? "暂无记录")}${metric("当日补齐", count(days[0]?.completed), days.length ? "复核未通过或失败 " + count(days[0]?.failed) + " 页次" : "暂无记录")}</div>
    ${days.length ? `<details class="queue-details"><summary>最近观测记录 · 按 UTC 日期</summary>${days.map((d) => `<p class="op-note">${esc(d.day)}　新增 ${count(d.added)}　补齐 ${count(d.completed)}　剩余 ${count(d.last_pending)}</p>`).join("")}</details>` : ""}
    ${pendingRows("语义巡检", maintenance.semantic)}${pendingRows("深度巡检", maintenance.deep)}${pendingRows("旧页复核", idx?.backlog)}</section>`;
  return { banner, details, checkRows };
}
