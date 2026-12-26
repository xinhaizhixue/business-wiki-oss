import { count, dateLabel, esc } from "./display";
import type { Outcome } from "./view-data";

const verdicts: Record<string, string> = {
  useful: "有帮助", helped: "已解决", partial: "部分有帮助", adopted: "已采用，尚未验证",
  unhelpful: "没帮助", not_helped: "没帮助", misled: "产生误导", unknown: "无法判断",
  incorrect: "结论错误", outdated: "已过时", correction: "收到纠正", miss: "没有直接结果",
  missing_dependency: "缺前置步骤", inactive_dependency: "前置知识已停用",
  known_conflict: "结论冲突", conflicting_successors: "多个替代版本",
};
export const verdict = (key: string) => verdicts[key] || "待核对";

interface Learning {
  groups: number;
  checked: number;
  verified: number;
  items: Array<{
    query: string; status: string; occurrences: number; reasons: string[];
    checked: number; variants: number; last_failed: string; page?: string; source_id?: string;
  }>;
}

export function learningList(learning?: Learning) {
  const states: Record<string, string> = {
    waiting: "等待可验证的依据", pending_replay: "等待重查原问题",
    needs_verification: "已找到依据，等待实际验证", verified: "本版已验证", unavailable: "原检索范围暂不可用",
  };
  if (!learning?.groups) return '<p class="trace-audit-note">暂无重复缺口。检索无结果或反馈指出问题时，会按目录、范围和缺失事实归类。</p>';
  return `<p class="trace-audit-note">最近 512 次检索中有 ${count(learning.groups)} 组值得跟进。本次重查 ${count(learning.checked)} 道原题，确认 ${count(learning.verified)} 组。
    找到依据后，还要等后续使用得到验证。只统计已记录检索，不会自动向外部工具发送原问题。</p>
    ${learning.items.map(item => `<article class="learning-row">
      <div><strong>${esc(item.query)}</strong><p>${esc(item.reasons.map(verdict).join(" · "))} · ${count(item.occurrences)} 次 · 上次 ${dateLabel(item.last_failed)}</p></div>
      <span class="badge ${item.status === "verified" ? "green" : "caution"}">${esc(states[item.status] || "待核对")}</span>
      ${item.page ? `<button type="button" class="text-button" data-slug="${esc(item.page)}">核对结论 ↗</button>` : ""}
      ${item.source_id ? `<button type="button" class="text-button" data-source-id="${esc(item.source_id)}">查看依据 ↗</button>` : ""}
    </article>`).join("")}`;
}

interface Automatic {
  assessed_count?: number;
  judged_count?: number;
  adopted_count?: number;
  adopted_page_count?: number;
  helped_count?: number;
  partial_count?: number;
  not_helped_count?: number;
  misled_count?: number;
  recent?: Outcome[];
  last_error?: string;
}

export function outcomeList(auto: Automatic, feedback: Record<string, number>, total: number) {
  const evidence: Record<string, string> = { adoption: "采用依据", verification: "结果依据", contradiction: "相反依据" };
  const metric = (name: string, n: number | undefined) =>
    `<div class="value-digest-metric"><span>${name}</span><strong>${count(n)}</strong></div>`;
  const assessed = [
    metric("已解决", auto.helped_count), metric("部分有帮助", auto.partial_count),
    metric("没帮助", auto.not_helped_count), metric("产生误导", auto.misled_count),
  ];
  const explicit = Object.entries(feedback).map(([key, n]) => verdict(key) + " " + count(n)).join(" · ");
  return `<p class="trace-audit-note">自动评估已覆盖 ${count(auto.assessed_count)} / ${count(total)} 次检索。其中 ${count(auto.judged_count)} 次能判断结果。
    共 ${count(auto.adopted_count)} 次看到采用依据，涉及 ${count(auto.adopted_page_count)} 页。只有采用记录，无法证明任务已解决。</p>
    <div class="value-digest-metrics value-outcome-metrics">${assessed.join("")}</div>
    <p class="muted">用户反馈单独保留，每次检索取最新一次。${esc(explicit || "暂无反馈")}</p>
    ${auto.last_error ? `<p class="trace-audit-note">自动评估暂时延后。${esc(auto.last_error)}。现有判断保留，后台稍后重试。</p>` : ""}
    ${auto.recent?.length ? auto.recent.slice(0, 10).map(item => `<details class="trace-audit-item">
      <summary><strong>${esc(verdict(item.status))}</strong> · ${esc(item.query)}</summary>
      <div class="trace-audit-body"><p>${esc(item.reason)}</p><div class="trace-audit-chips">
      ${(item.page_slugs || []).map(slug => `<button class="trace-audit-chip trace-audit-page" type="button" data-slug="${esc(slug)}">${esc(slug)}</button>`).join("")}</div>
      ${(item.evidence || []).map(entry => `<div class="value-row"><div><strong>${esc(evidence[entry.kind] || "依据")}</strong>
        <span>${esc(entry.record_id)} · ${esc(entry.page_slug)}</span><blockquote>${esc(entry.quote)}</blockquote></div></div>`).join("")}
      <button class="trace-audit-chip trace-audit-source" type="button" data-source-id="${esc(item.event_id)}">查看会话事件</button>
      <p class="muted">${esc(item.query_id)} · ${dateLabel(item.evaluated_at)}</p></div></details>`).join("") :
      '<p class="trace-audit-note">等待可关联的任务结果。缺少会话回执或证据时保留为未知。</p>'}`;
}
