import { esc } from "./display";
import { citation, scope, statuses, type Applicability, type Reference } from "./search-results";

interface Edition {
  at: string;
  title: string;
  status: string;
  validity_scope: string;
  applicability: Applicability | null;
  claims: Array<{ text: string; status: string; confidence: number; evidence: Reference[] }>;
  sources: Reference[];
}

export type Comparison =
  | { state: "none" | "unavailable" }
  | {
      state: "available";
      labels: Array<{ id: string; title: string }>;
      previous: Edition;
      current: Edition;
      scope_changed: boolean;
      body_changed: boolean;
    };

const missing = "没有可核对的旧版。历史可能已轮转，或原来的范围和依据无法确认。";
export function changeControl(state: string) {
  if (state === "unavailable") return '<p class="detail-footnote">' + missing + "</p>";
  if (state !== "available") return "";
  return `<section class="revision-panel">
    <button type="button" class="revision-toggle" aria-expanded="false" aria-controls="revisionContent">
      <span>这页有过更新</span><b>查看上次变化</b>
    </button>
    <div id="revisionContent" hidden aria-live="polite"></div></section>`;
}

function stamp(at: string) {
  return Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString("zh-CN", { hour12: false }) : "时间未记录";
}

function edition(page: Edition, prior: boolean, titles: Map<string, string>) {
  const app = page.applicability;
  const refs = (items: Reference[] = []) => items.map((ref) => citation(ref, titles)).join("");
  const field = (name: string, ids?: string[]) =>
    ids?.length ? `<span><b>${name}</b> ${esc(ids.join("、"))}</span>` : "";
  const scopeNotes = app
    ? `<div class="scope-lines">
    ${app.required ? "<span>符合条件时必读</span>" : ""}${field("依赖", app.requires)}${field("替代", app.supersedes)}${field("冲突", app.conflicts)}
  </div>`
    : "";
  const claims = page.claims
    .map(
      (claim) =>
        `<div class="revision-claim"><b>${esc(statuses[claim.status] || claim.status)} · ${Math.round(claim.confidence * 100)}%</b>
      <p>${esc(claim.text)}</p>${refs(claim.evidence)}</div>`,
    )
    .join("");
  const cited = [...page.claims.flatMap((c) => c.evidence), ...(app?.evidence ?? [])];
  const remaining = page.sources.filter(
    (r) =>
      !cited.some((c) => c.source_id === r.source_id && c.locator === r.locator && c.observation_id === r.observation_id),
  );
  return `<article class="revision-side${prior ? " prior" : ""}">
    <header><strong>${prior ? "上一版" : "当前版"}</strong><span>${esc(statuses[page.status] || page.status)}</span></header>
    <small>${prior ? "切换前的快照" : "本版发布"} · ${stamp(page.at)}</small>
    <h4>${esc(page.title)}</h4>
    ${scope({ applicability: app ?? undefined, validity_scope: page.validity_scope }, true)}${scopeNotes}${refs(app?.evidence)}
    ${claims ? `<h5>${prior ? "原来的说法" : "现在的说法"} · ${page.claims.length}</h5>${claims}` : ""}
    ${remaining.length ? `<h5>${prior ? "原来的其他引用" : "新增的其他引用"}</h5>${refs(remaining)}` : ""}
  </article>`;
}

export function renderComparison(data: Comparison, titles: Map<string, string>) {
  if (data.state !== "available") return `<p class="detail-footnote">${missing}</p>`;
  const { previous, current } = data;
  for (const item of data.labels) if (!titles.has(item.id)) titles.set(item.id, item.title || item.id);
  const notes = [
    data.scope_changed && "适用条件",
    previous.claims.length + current.claims.length > 0 && "结论",
    previous.sources.length + current.sources.length > 0 && "引用",
    data.body_changed && "正文或摘要",
  ]
    .filter(Boolean)
    .join("、");
  return `<div class="revision-intro">
      <strong>${notes ? notes + "有变化" : "页面信息有变化"}</strong>
      <p>仅列出有变化的结论和引用。上一版只供核对。生效日期请以适用条件和原文为准。</p>
    </div>${edition(current, false, titles)}${edition(previous, true, titles)}`;
}
