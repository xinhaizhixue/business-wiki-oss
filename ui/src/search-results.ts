import type { PageRecord, EvidenceComparison } from "../../runtime/src/contracts.js";
import { citationRange, positionToken } from "../../runtime/src/citation-range.js";
import { count, dateLabel, esc } from "./display";

export interface Reference {
  source_id: string;
  observation_id?: string;
  locator: string;
}
export interface Applicability {
  subjects?: Array<{ id: string }>;
  actions?: Array<{ id: string }>;
  conditions?: string[];
  required?: boolean;
  requires?: string[];
  supersedes?: string[];
  conflicts?: string[];
  environments?: string[];
  excluded_subjects?: string[];
  excluded_actions?: string[];
  evidence?: Reference[];
}
interface Page {
  title: string;
  slug: string;
  page_type: string;
  retrieval_signals?: PageRecord["retrieval_signals"];
  review?: PageRecord["review"];
  incomplete_citations?: boolean;
  kind?: string;
  status: string;
  freshness?: string;
  freshness_requires_review?: boolean;
  updated_at?: string;
  validity_scope?: string;
  applicability?: Applicability;
  retention_until?: string;
  summary: string;
  sources?: Reference[];
  related?: Array<{
    slug: string;
    title: string;
    updated_at: string;
    status: string;
    relation: string;
    validity_scope: string;
  }>;
  claims?: Array<{ text: string; status: string; evidence: Reference[]; incomplete_citations?: boolean; revised_by?: number[]; code_check?: { status: string; checked_at: string } }>;
}
interface Context {
  id: string;
  project_choices?: string[];
  entry_count: number;
  omitted_count: number;
  unindexed_pages: number;
  next_offset: number | null;
  next_gap_offset: number | null;
  gap_count: number;
  entries: Page[];
  pending: string[];
  gaps: Array<{ kind: string; pages: string[]; detail: string }>;
}
export interface SearchResponse {
  query: string;
  trace_id?: string;
  generation?: string;
  pages: Page[];
  sources: Array<{
    source_id: string;
    title: string;
    id?: string;
    preview?: string;
    original_uri?: string;
    kind?: string;
    external_url?: string;
    external_label?: string;
  }>;
  task_context?: Context;
  comparison?: EvidenceComparison;
}
interface Position {
  offset: number;
  gap: number;
}
interface Cursor extends Position {
  id: string;
}
export const statuses: Record<string, string> = {
  verified: "已复核",
  provisional: "待核实",
  disputed: "有争议",
  superseded: "已有新版",
  retired: "已停用",
  expired: "已过期",
};
const gaps: Record<string, string> = {
  pending_correction: "有新纠正待复核，请先核对原文",
  unknown_subject: "没有找到这个项目的适用范围",
  unknown_action: "没有找到这个动作的适用范围",
  unresolved_subject: "项目待确认，可在上方补充",
  ambiguous_subject: "可能指向多个项目",
  subject_differs_from_cwd: "指定项目与当前目录不同",
  ambiguous_action: "操作有多种解释",
  unindexed_candidates: "有些相关旧页尚未补齐条件",
  unknown_legacy_scope: "库中有旧页缺少适用条件",
  known_conflict: "存在相互矛盾的知识",
  dependency_limit: "需继续查看前置条件",
  dependency_cycle: "前置条件相互引用",
  missing_dependency: "缺少前置知识",
  conflicting_successors: "有多份替代版本",
  inactive_dependency: "引用的旧知识已停用",
  excluded_dependency: "前置知识与当前任务无关",
  filtered_required_context: "筛选排除了前置知识",
  unverified_required_context: "前置知识仍待核对",
  unindexed_dependency: "前置知识缺少适用条件",
  unspecified_environment: "请在上方补充环境",
};
function reviewLabel(p: Page) {
  const review = p.review;
  if (!review) return "";
  const labels = {
    pending_correction: review.possible ? "可能涉及纠正，需复核" : "纠正待复核",
    other_scope: "属于其他范围", conflict: "证据有冲突", superseded: "已被替代", ambiguous: "请先确认范围",
  };
  return labels[review.kind] || "";
}
function label(p: Page) {
  const stale = p.freshness === "stale" || (p.retention_until && Date.parse(p.retention_until) < Date.now());
  const warning = reviewLabel(p) || (stale ? "可能已过期" : p.freshness_requires_review ? "代码待复核" : p.incomplete_citations ? "引用待核对" : "");
  const status = statuses[p.status] || p.status || "待确认";
  const text = warning && p.status !== "verified" ? status + " · " + warning : warning || status;
  return `<span class="badge ${p.status === "verified" && !warning ? "green" : "caution"}">${esc(text)}</span>`;
}
export function scope(p: Pick<Page, "applicability" | "validity_scope" | "retention_until">, details = false) {
  const a = p.applicability;
  const line = (name: string, values?: string[]) =>
    values?.length ? `<span><b>${name}</b> ${esc(values.join("、"))}</span>` : "";
  const subject = line(
    "项目",
    a?.subjects?.map((s) => s.id),
  );
  const fields = [
    subject,
    ...(!details ? [line("适用条件", a?.conditions)] : []),
    line("环境", a?.environments),
    line("范围", p.validity_scope ? [p.validity_scope] : undefined),
  ];
  if (details) {
    fields.push(
      line(
        "操作",
        a?.actions?.map((s) => s.id),
      ),
      line("适用条件", a?.conditions),
      line("不含项目", a?.excluded_subjects),
      line("不含操作", a?.excluded_actions),
    );
    if (!a) fields.push("<span>尚未补齐适用条件，使用前请核对原文。</span>");
    if (p.retention_until) fields.push(line("保留到", [new Date(p.retention_until).toLocaleDateString("zh-CN")]));
  }
  return fields.some(Boolean) ? `<div class="scope-lines">${fields.join("")}</div>` : "";
}
export function citation(ref: Reference, titles: Map<string, string>) {
  const position = citationRange(ref.locator);
  const range =
    position.kind === "positioned"
      ? `data-evidence-start="${position.start}" data-position="${positionToken(position)}"`
      : "";
  const action = position.kind === "invalid" ? "定位待核对，查看全文" : "查看原文";
  return `<button type="button" class="cite-original" data-source-id="${esc(ref.source_id)}" ${range}><span>${action} ↗</span> ${esc(titles.get(ref.source_id) || ref.source_id)} · ${esc(ref.locator)}</button>`;
}
export function explainPage(p: Page, evidence: Array<{ id: string; title: string }>, render: (text: string) => string) {
  const titles = new Map(evidence.map((item) => [item.id, item.title]));
  const refs = (items?: Reference[]) => (items || []).map((ref) => citation(ref, titles)).join("");
  const names: Record<string, string> = {
    requires: "前置条件",
    conflicts: "有冲突",
    supersedes: "替代了",
    successor: "请先核对新版",
  };
  const related = (p.related || [])
    .map(
      (other) =>
        `<button type="button" data-slug="${esc(other.slug)}" class="reference-link"><b>${esc(names[other.relation])}</b> ${esc(other.title)}<small>${esc(other.validity_scope)} · ${dateLabel(other.updated_at)}</small></button>`,
    )
    .join("");
  const warning = p.incomplete_citations ? "<p>部分引用缺少信息或与本页资料不符。使用相关结论前，请先核对原文。</p>" : "";
  const conditions = `<section class="detail-scope">${label(p)}${warning}${scope(p, true)}${refs(p.applicability?.evidence)}${related}</section>`;
  const claims = (p.claims || [])
    .map(
      (c, i) => {
        const pending = p.review?.kind === "pending_correction" && p.review.claim === i + 1;
        const change = c.revised_by?.length ? "已有修订，参看第 " + c.revised_by.join("、") + " 条" : "";
        const checked = c.code_check;
        const code = checked ? " · " + (checked.status === "fresh" ? "代码已核对" : checked.status === "stale" ? "代码已变化" : "代码待核对") + " " + dateLabel(checked.checked_at) : "";
        const status = esc(`${i + 1}. ${pending ? "此条纠正待复核" : change || statuses[c.status] || c.status}${code}`);
        const state = c.incomplete_citations
          ? `<span class="badge caution">引用待核对</span> <span class="claim-state">记录状态 · ${status}</span>`
          : `<span class="claim-state">${status}</span>`;
        return `<div class="claim-row">${state}${render(c.text)}${refs(c.evidence)}</div>`;
      },
    )
    .join("");
  return { conditions, claims: claims ? `<section class="detail-section"><h3>逐条核对依据</h3>${claims}</section>` : "" };
}

export function pageHit(page: Page, kind: string, date: string) {
  const role = page.retrieval_signals?.source_title;
  const signals = page.retrieval_signals;
  const match = role === "claim" ? "结论引用了这份资料" : role === "applicability" ? "适用范围引用了这份资料" :
    signals?.action === "matched" ? "项目和操作都匹配" : signals?.scope === "target" ? "适用于当前对象" :
    signals?.graph ? "来自已匹配页面的关联" : Number(signals?.lexical) > 0 ? "正文或结论包含检索词" : "";
  return `<button type="button" class="result-card" data-slug="${esc(page.slug)}">
    <span class="result-card-head"><strong class="result-card-title">${esc(page.title)}</strong>${label(page)}</span>
    ${match ? `<span class="muted">${match}</span>` : ""}
    <span class="result-card-summary">${esc(page.summary || "暂无摘要")}</span>${scope(page)}
    <span class="result-card-foot"><span class="badge">${esc(kind)}</span><span class="muted">${new Set(page.sources?.map((s) => s.source_id)).size} 份依据</span>
      <span class="muted">${esc(date)}</span><span class="open-link">打开详情 ↗</span></span></button>`;
}
const first: Position = { offset: 0, gap: 0 };

/** The current search owns its cursor history. A changed generation or
 * context invalidates every continuation, including a backward step. */
export class ResultPages {
  private readonly history: Position[] = [];
  private readonly buttons = new Map<string, { cursor: Cursor; back: boolean }>();
  constructor(readonly filter: string) {}
  private pager(c?: Context) {
    if (!c?.id) return "";
    const history = this.history;
    const current = history.at(-1) ?? first;
    const button = (text: string, position: Position, back = false) => {
      const id = String(this.buttons.size);
      this.buttons.set(id, { cursor: { ...position, id: c.id }, back });
      return `<button type="button" class="outline-button" data-search-page="${id}">${text}</button>`;
    };
    let result = history.length ? button("返回上一批", history.at(-2) ?? first, true) : "";
    if (c.next_offset != null && c.next_offset > current.offset)
      result += button("下一批条件", { ...current, offset: c.next_offset });
    if (c.next_gap_offset != null && c.next_gap_offset > current.gap)
      result += button("更多待核对项", { ...current, gap: c.next_gap_offset });
    return result ? `<div class="result-pager">${result}</div>` : "";
  }
  async next(button: string, data: SearchResponse, read: (path: string) => Promise<SearchResponse>): Promise<void> {
    const step = this.buttons.get(button);
    if (!step) return;
    const { cursor, back } = step;
    const params = new URLSearchParams(this.filter);
    params.set("context_id", cursor.id);
    params.set("context_offset", String(cursor.offset));
    params.set("gap_offset", String(cursor.gap));
    const updated = await read("/api/search?" + params);
    if (updated.task_context?.id !== cursor.id || updated.generation !== data.generation)
      throw new Error("知识库已更新，请重新搜索。");
    Object.assign(data, updated);
    if (back) this.history.pop();
    else this.history.push({ offset: cursor.offset, gap: cursor.gap });
  }
  render(data: SearchResponse) {
    this.buttons.clear();
    const choices = data.task_context?.project_choices;
    const totals = choices?.length
      ? ["本地项目待确认"]
      : [`本地知识 ${count(data.pages.length)} 条`, `原始证据 ${count(data.sources.length)} 条`];
    const c = data.task_context;
    const choose = choices?.length ? `<section class="project-choice" aria-label="选择项目">
      <strong>多个项目使用这个名称</strong><p>选择要查的项目，保留其他筛选条件重新搜索。</p>
      <div>${choices.map((id, index) =>
        `<button type="button" class="reference-link" data-choose-project="${index}">${esc(id)}</button>`
      ).join("")}</div></section>` : "";
    let context = "";
    if (c && (c.entry_count || c.gap_count)) {
      const links = c.entries
        .map(
          (p) =>
            `<button type="button" data-slug="${esc(p.slug)}" class="reference-link">${esc(p.title)} ${label(p)}<small>${esc(p.summary)}</small>${scope(p)}</button>`,
        )
        .join("");
      const pending = c.pending
        .map((slug) => `<button class="reference-link" data-slug="${esc(slug)}">需看全文 · ${esc(slug)}</button>`)
        .join("");
      const warnings = c.gaps
        .map(
          (g) =>
            `<li>${esc(gaps[g.kind] || g.detail || g.kind)}${g.pages?.length ? " · " + esc(g.pages.join("、")) : ""}</li>`,
        )
        .join("");
      context = `<div class="subheading"><h2>适用条件</h2><span class="muted">共 ${count(c.entry_count)} 条</span></div>${links}${pending}
        ${warnings ? `<details class="queue-details"><summary>仍需核对 · ${count(c.gap_count)} 项</summary><ul>${warnings}</ul></details>` : ""}${this.pager(c)}`;
    }
    return { context, choose, totals: data.query ? totals.join(" · ") : "等待输入问题" };
  }
}
export function compareHits(response: SearchResponse) {
  const comparison = response.comparison;
  if (!comparison) return "";
  const pages = new Map(response.pages.map(p => [p.slug, p.title]));
  const titles = new Map(response.sources.map(s => [s.source_id, s.title]));
  const open = (slug: string) => `<button type="button" data-slug="${esc(slug)}" class="text-button">${esc(pages.get(slug) || slug)} ↗</button>`;
  const relations = { requires: "前置步骤", conflicts: "存在冲突", supersedes: "替代了", link: "相关记录" };
  const next = comparison.check_first.map(open).join(" · ");
  return `<section class="evidence-comparison panel">
    <h3>跨资料对照</h3><p>只比较本次命中的原文。重复记录合并计算，关联和重复出现都不能证明因果。</p>
    ${next ? `<p>优先核对　${next}</p>` : ""}
    ${comparison.observations.map(o => `<details>
      <summary>${esc(o.text)} <span class="badge ${o.state === "check" ? "caution" : ""}">${o.state === "check" ? "待核对 · " : ""}${count(o.cases.length)} 份原文</span></summary>
      <p>${esc([o.validity_scope, ...o.conditions].filter(Boolean).join(" · "))}</p>
      ${o.cases.map(c => `<div>${open(c.slug)} ${citation(c, titles)}</div>`).join("")}
    </details>`).join("") || "<p>尚无可以逐字核对的结论，请查看各页原文。</p>"}
    ${comparison.relations.map(r => `<p>${open(r.from)}　${relations[r.kind]}　${open(r.to)}</p>`).join("")}
  </section>`;
}
