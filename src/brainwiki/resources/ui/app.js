var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
import { d as deliveryText } from "./chunks/lark-progress-nbAvt6NV.js";
function esc(value) {
  const substitutions = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (key) => substitutions[key] ?? "");
}
function dateLabel(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "暂无记录";
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}
function toolLabel(value) {
  return { traex: "TraeX", codex: "Codex", claude: "Claude Code", auto: "自动选择" }[value ?? ""] ?? "暂无记录";
}
function count(value) {
  return value === null || value === void 0 || !Number.isFinite(value) ? "—" : Number(value).toLocaleString("zh-CN");
}
function safeExternalHref(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}
function renderInline(value) {
  const text = String(value ?? "");
  const inline = /`([^`\n]+)`|\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]+)/gi;
  const pieces = [];
  let offset = 0;
  for (const match of text.matchAll(inline)) {
    const [whole, code, label2, target, plain] = match;
    pieces.push(esc(text.slice(offset, match.index)));
    offset = match.index + whole.length;
    if (code !== void 0) {
      pieces.push(`<code>${esc(code)}</code>`);
      continue;
    }
    const raw = target ?? plain;
    let end = raw.length;
    if (plain) while (end && ".,;!?，。；！？".includes(raw[end - 1])) end--;
    const address = raw.slice(0, end);
    const href = safeExternalHref(address);
    const caption = label2 ?? address;
    pieces.push(href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(caption)}</a>` : esc(target ? `${caption} (${address})` : address));
    pieces.push(esc(raw.slice(end)));
  }
  pieces.push(esc(text.slice(offset)));
  return pieces.join("");
}
class Superseded extends Error {
  constructor() {
    super("");
  }
}
function messageFor(error) {
  if (error instanceof Superseded) return "";
  if (error instanceof Error && /context changed|generation changed|restart pagination/i.test(error.message))
    return "知识库已更新，请从当前版本重新搜索。";
  if (error instanceof TypeError && /fetch|load failed|network/i.test(error.message))
    return "连接中断，请检查服务后刷新重试。";
  return error instanceof Error ? error.message : "请求没有完成，请稍后重试。";
}
class WorkspaceSession {
  constructor() {
    __publicField(this, "reads", /* @__PURE__ */ new Map());
    __publicField(this, "writes", /* @__PURE__ */ new Set());
    __publicField(this, "drafts", /* @__PURE__ */ new Map());
    __publicField(this, "revision", 0);
    __publicField(this, "target", null);
  }
  get busy() {
    return this.writes.size > 0;
  }
  get epoch() {
    return this.revision;
  }
  get current() {
    return this.target;
  }
  cancel(channel) {
    this.reads.get(channel)?.abort();
    this.reads.delete(channel);
  }
  reset() {
    for (const read of this.reads.values()) read.abort();
    this.reads.clear();
    this.revision++;
  }
  select(target, previous) {
    if (this.target && previous) this.drafts.set(this.target.write_target, previous);
    this.reset();
    this.target = { instance_id: target.instance_id, write_target: target.write_target, target_name: target.target_name };
    return this.drafts.get(target.write_target) ?? { title: "", text: "", kind: "note" };
  }
  async read(path, workspace, channel) {
    this.cancel(channel);
    const controller = new AbortController();
    this.reads.set(channel, controller);
    const url = new URL(path, location.origin);
    if (workspace) url.searchParams.set("workspace", workspace);
    const timer = setTimeout(() => controller.abort("timeout"), 45e3);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
        cache: "no-store"
      });
      const payload = await response.json();
      if (this.reads.get(channel) !== controller) throw new Superseded();
      if (!response.ok) throw new Error(payload.error || `请求失败（${response.status}）`);
      if (workspace && payload.instance_id && workspace !== payload.instance_id)
        throw new Error("知识库身份不一致，请重新选择。");
      return payload;
    } catch (error) {
      if (this.reads.get(channel) !== controller) throw new Superseded();
      if (controller.signal.reason === "timeout") throw new Error("本次读取超时，请刷新重试。");
      throw new Error(messageFor(error));
    } finally {
      clearTimeout(timer);
      if (this.reads.get(channel) === controller) this.reads.delete(channel);
    }
  }
  /** Record only observations from the displayed library. An unavailable
   * counter must not block a switch, replay a write, or count a failed read. */
  observe(queryId, kind, value, csrf) {
    const target = this.target;
    if (!target || !csrf || !queryId || target.instance_id !== new URL(location.href).searchParams.get("workspace"))
      return;
    const url = new URL("/api/query-interaction", location.origin);
    url.searchParams.set("workspace", target.instance_id);
    void fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Business-Wiki-OSS-CSRF": csrf,
        "X-Business-Wiki-OSS-Target": target.write_target
      },
      body: JSON.stringify({ query_id: queryId, kind, target: value }),
      signal: AbortSignal.timeout(5e3),
      cache: "no-store"
    }).catch(() => {
    });
  }
  async write(path, body, contentType, csrf, workspace, owner) {
    const target = this.target;
    if (!target || !owner || owner !== target.write_target || target.instance_id !== workspace || workspace !== new URL(location.href).searchParams.get("workspace") || !csrf) {
      throw new Error("目标知识库已变化，请保留草稿并重新选择。");
    }
    const url = new URL(path, location.origin);
    url.searchParams.set("workspace", workspace);
    const channel = url.pathname;
    if (this.writes.has(channel)) throw new Error("正在处理上一条提交，请稍候。");
    this.writes.add(channel);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": contentType,
          "X-Business-Wiki-OSS-CSRF": csrf,
          "X-Business-Wiki-OSS-Target": owner
        },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(12e4)
      });
      if (!response.ok) {
        const value = await response.json().catch(() => ({}));
        throw new Error(value.error || `请求失败（${response.status}）`);
      }
      const bytes = await response.blob();
      if (this.target !== target) throw new Superseded();
      return new Response(bytes, { status: response.status, headers: response.headers });
    } catch (error) {
      if (error instanceof TypeError || error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error("未收到保存回执，草稿已保留。请先核对时间线，再决定是否重试。");
      }
      throw error;
    } finally {
      this.writes.delete(channel);
    }
  }
}
function saveMessage(source, file = false) {
  if (source?.inserted === false || source?.state === "duplicate") return "相同内容已存在，未重复添加。";
  if (source?.inserted === true) return (file ? "文件" : "资料") + "已保存到本机，正在排队整理。";
  throw new Error("未收到明确的保存结果，请核对时间线。");
}
const stages = {
  queued: "已登记，等待整理",
  processing: "正在核对",
  quarantined: "证据已保留，等待重试",
  done: "已处理，当前页未引用"
};
class CorrectionEditor {
  constructor() {
    __publicField(this, "drafts", /* @__PURE__ */ new Map());
  }
  mount(root, target, page, save, done) {
    const key = JSON.stringify([target.write_target, page.slug]);
    const prior = this.drafts.get(key);
    const changed = prior && prior.revision !== page.content_hash;
    const draft = prior ?? { text: "", claim: 0, revision: page.content_hash };
    const history2 = (page.corrections || []).map((item) => `<button type="button" class="correction-record" data-source-id="${esc(item.id)}">
      ${esc(item.cited ? "本版已引用" : stages[item.status] || "请查看处理记录")} · ${esc(dateLabel(item.created_at))} ↗</button>`).join("");
    root.innerHTML = `<details class="correction-editor" ${prior ? "open" : ""}>
      <summary>补充资料或提出纠正</summary>
      <form>
        <p>提交到 <strong>${esc(target.target_name)}</strong>。先保存为依据，审核通过后才会更新知识。请勿填写密码或令牌。</p>
        ${changed ? '<p role="alert">原草稿对应的版本已变化。请重新读过本页，再选择适用的结论。</p>' : ""}
        <label>需要核对的内容<select required>
          ${changed ? '<option disabled selected value="">请重新选择</option>' : ""}
          <option value="0">整页或补充资料</option>
          ${page.claims.map((c, i) => `<option value="${i + 1}">${i + 1} · ${esc(c.text.slice(0, 72))}</option>`).join("")}
        </select></label>
        <label>补充说明和依据<textarea maxlength="100000" required rows="4" placeholder="哪里发生了变化？从何时、什么条件下生效？请注明依据。"></textarea></label>
        <button type="submit" class="primary-button">提交复核</button>
        <p role="status" aria-live="polite"></p>
      </form>
    </details><div class="correction-history">${history2}</div>`;
    const form = root.querySelector("form");
    const claim = form.querySelector("select");
    const text = form.querySelector("textarea");
    const status = form.querySelector("[role=status]");
    text.value = draft.text;
    if (!changed) claim.value = String(draft.claim);
    const remember = () => {
      if (text.value) this.drafts.set(key, {
        revision: claim.value ? page.content_hash : draft.revision,
        text: text.value,
        claim: Number(claim.value)
      });
      else this.drafts.delete(key);
    };
    text.addEventListener("input", remember);
    claim.addEventListener("change", remember);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!claim.value || !text.value.trim()) {
        status.textContent = "请选择范围并填写具体内容。";
        return;
      }
      remember();
      const current = this.drafts.get(key);
      const button = form.querySelector("button");
      text.disabled = claim.disabled = button.disabled = true;
      status.textContent = "正在保存到 " + target.target_name;
      try {
        const response = await save("/api/manage/correct", JSON.stringify({
          slug: page.slug,
          content_hash: current.revision,
          text: current.text,
          claim: current.claim || void 0
        }), "application/json", target.write_target);
        const { source } = await response.json();
        if (!source?.source_id || source.correction?.hash !== current.revision || source.correction.slug !== page.slug)
          throw new Error("未能核对回执。请保留草稿并查看时间线。");
        if (this.drafts.get(key) === current) this.drafts.delete(key);
        if (source.pending) done(current.claim);
        if (!root.isConnected) return;
        text.value = "";
        claim.value = "0";
        status.textContent = source.inserted ? "已登记，等待复核。当前版本保留。" : "已有相同记录，未重复提交。";
        const link = document.createElement("button");
        link.className = "text-button";
        link.type = "button";
        link.dataset.sourceId = source.source_id;
        link.textContent = "查看原始记录 ↗";
        status.append(" ", link);
      } catch (error) {
        status.textContent = messageFor(error);
      } finally {
        text.disabled = claim.disabled = button.disabled = false;
      }
    });
  }
}
const verdicts = {
  useful: "有帮助",
  helped: "已解决",
  partial: "部分有帮助",
  adopted: "已采用，尚未验证",
  unhelpful: "没帮助",
  not_helped: "没帮助",
  misled: "产生误导",
  unknown: "无法判断",
  incorrect: "结论错误",
  outdated: "已过时",
  correction: "收到纠正",
  miss: "没有直接结果",
  missing_dependency: "缺前置步骤",
  inactive_dependency: "前置知识已停用",
  known_conflict: "结论冲突",
  conflicting_successors: "多个替代版本"
};
const verdict = (key) => verdicts[key] || "待核对";
function learningList(learning) {
  const states = {
    waiting: "等待可验证的依据",
    pending_replay: "等待重查原问题",
    needs_verification: "已找到依据，等待实际验证",
    verified: "本版已验证",
    unavailable: "原检索范围暂不可用"
  };
  if (!learning?.groups) return '<p class="trace-audit-note">暂无重复缺口。检索无结果或反馈指出问题时，会按目录、范围和缺失事实归类。</p>';
  return `<p class="trace-audit-note">最近 512 次检索中有 ${count(learning.groups)} 组值得跟进。本次重查 ${count(learning.checked)} 道原题，确认 ${count(learning.verified)} 组。
    找到依据后，还要等后续使用得到验证。只统计已记录检索，不会自动向外部工具发送原问题。</p>
    ${learning.items.map((item) => `<article class="learning-row">
      <div><strong>${esc(item.query)}</strong><p>${esc(item.reasons.map(verdict).join(" · "))} · ${count(item.occurrences)} 次 · 上次 ${dateLabel(item.last_failed)}</p></div>
      <span class="badge ${item.status === "verified" ? "green" : "caution"}">${esc(states[item.status] || "待核对")}</span>
      ${item.page ? `<button type="button" class="text-button" data-slug="${esc(item.page)}">核对结论 ↗</button>` : ""}
      ${item.source_id ? `<button type="button" class="text-button" data-source-id="${esc(item.source_id)}">查看依据 ↗</button>` : ""}
    </article>`).join("")}`;
}
function outcomeList(auto, feedback, total) {
  const evidence = { adoption: "采用依据", verification: "结果依据", contradiction: "相反依据" };
  const metric = (name, n) => `<div class="value-digest-metric"><span>${name}</span><strong>${count(n)}</strong></div>`;
  const assessed = [
    metric("已解决", auto.helped_count),
    metric("部分有帮助", auto.partial_count),
    metric("没帮助", auto.not_helped_count),
    metric("产生误导", auto.misled_count)
  ];
  const explicit = Object.entries(feedback).map(([key, n]) => verdict(key) + " " + count(n)).join(" · ");
  return `<p class="trace-audit-note">自动评估已覆盖 ${count(auto.assessed_count)} / ${count(total)} 次检索。其中 ${count(auto.judged_count)} 次能判断结果。
    共 ${count(auto.adopted_count)} 次看到采用依据，涉及 ${count(auto.adopted_page_count)} 页。只有采用记录，无法证明任务已解决。</p>
    <div class="value-digest-metrics value-outcome-metrics">${assessed.join("")}</div>
    <p class="muted">用户反馈单独保留，每次检索取最新一次。${esc(explicit || "暂无反馈")}</p>
    ${auto.last_error ? `<p class="trace-audit-note">自动评估暂时延后。${esc(auto.last_error)}。现有判断保留，后台稍后重试。</p>` : ""}
    ${auto.recent?.length ? auto.recent.slice(0, 10).map((item) => `<details class="trace-audit-item">
      <summary><strong>${esc(verdict(item.status))}</strong> · ${esc(item.query)}</summary>
      <div class="trace-audit-body"><p>${esc(item.reason)}</p><div class="trace-audit-chips">
      ${(item.page_slugs || []).map((slug) => `<button class="trace-audit-chip trace-audit-page" type="button" data-slug="${esc(slug)}">${esc(slug)}</button>`).join("")}</div>
      ${(item.evidence || []).map((entry) => `<div class="value-row"><div><strong>${esc(evidence[entry.kind] || "依据")}</strong>
        <span>${esc(entry.record_id)} · ${esc(entry.page_slug)}</span><blockquote>${esc(entry.quote)}</blockquote></div></div>`).join("")}
      <button class="trace-audit-chip trace-audit-source" type="button" data-source-id="${esc(item.event_id)}">查看会话事件</button>
      <p class="muted">${esc(item.query_id)} · ${dateLabel(item.evaluated_at)}</p></div></details>`).join("") : '<p class="trace-audit-note">等待可关联的任务结果。缺少会话回执或证据时保留为未知。</p>'}`;
}
function interval(start, end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end;
}
function annotation(suffix) {
  const match = /^(?:[;,；，：#]\s*(.+)|\((.+)\)|（(.+)）)$/u.exec(suffix);
  const note = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return /[\p{L}§]/u.test(note) || /^\d+(?:\.\d+)+(?:、\d+(?:\.\d+)+)*$/.test(note);
}
function citationRange(value) {
  const locator = value.trim();
  const marker = /(?:^|(?:original_)?locator=)chars:/.exec(locator);
  if (!marker) return { kind: "descriptive" };
  if (locator.indexOf("chars:") !== marker.index + marker[0].length - "chars:".length) return { kind: "invalid" };
  const range = /^(\d+)-(\d+)(.*)$/u.exec(locator.slice(marker.index + marker[0].length));
  if (!range) return { kind: "invalid" };
  const start = Number(range[1]), end = Number(range[2]);
  if (!interval(start, end)) return { kind: "invalid" };
  let suffix = range[3].trim();
  const original = marker[0] === "original_locator=chars:";
  if (original && locator[marker.index - 1] === "(" && suffix.startsWith(")")) suffix = suffix.slice(1).trim();
  if (suffix && !annotation(suffix)) return { kind: "invalid" };
  const nested = [];
  for (const part of suffix.split("chars:").slice(1)) {
    const inside = /^(\d+)-(\d+)(?=$|[\s;；,，。)）])/u.exec(part);
    if (!original || !inside) return { kind: "invalid" };
    const a = Number(inside[1]), b = Number(inside[2]);
    if (!interval(a, b) || a < start || b > end) return { kind: "invalid" };
    nested.push({ start: a, end: b });
  }
  return { kind: "positioned", start, end, nested };
}
function positionToken(range) {
  return [range, ...range.nested].map((part) => part.start + "-" + part.end).join(",");
}
const statuses = {
  verified: "已复核",
  provisional: "待核实",
  disputed: "有争议",
  superseded: "已有新版",
  retired: "已停用",
  expired: "已过期"
};
const gaps = {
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
  unspecified_environment: "请在上方补充环境"
};
function reviewLabel(p) {
  const review = p.review;
  if (!review) return "";
  const labels = {
    pending_correction: review.possible ? "可能涉及纠正，需复核" : "纠正待复核",
    other_scope: "属于其他范围",
    conflict: "证据有冲突",
    superseded: "已被替代",
    ambiguous: "请先确认范围"
  };
  return labels[review.kind] || "";
}
function label(p) {
  const stale = p.freshness === "stale" || p.retention_until && Date.parse(p.retention_until) < Date.now();
  const warning = reviewLabel(p) || (stale ? "可能已过期" : p.freshness_requires_review ? "代码待复核" : p.incomplete_citations ? "引用待核对" : "");
  const status = statuses[p.status] || p.status || "待确认";
  const text = warning && p.status !== "verified" ? status + " · " + warning : warning || status;
  return `<span class="badge ${p.status === "verified" && !warning ? "green" : "caution"}">${esc(text)}</span>`;
}
function scope(p, details = false) {
  const a = p.applicability;
  const line = (name, values) => values?.length ? `<span><b>${name}</b> ${esc(values.join("、"))}</span>` : "";
  const subject = line(
    "项目",
    a?.subjects?.map((s) => s.id)
  );
  const fields = [
    subject,
    ...!details ? [line("适用条件", a?.conditions)] : [],
    line("环境", a?.environments),
    line("范围", p.validity_scope ? [p.validity_scope] : void 0)
  ];
  if (details) {
    fields.push(
      line(
        "操作",
        a?.actions?.map((s) => s.id)
      ),
      line("适用条件", a?.conditions),
      line("不含项目", a?.excluded_subjects),
      line("不含操作", a?.excluded_actions)
    );
    if (!a) fields.push("<span>尚未补齐适用条件，使用前请核对原文。</span>");
    if (p.retention_until) fields.push(line("保留到", [new Date(p.retention_until).toLocaleDateString("zh-CN")]));
  }
  return fields.some(Boolean) ? `<div class="scope-lines">${fields.join("")}</div>` : "";
}
function citation(ref, titles) {
  const position = citationRange(ref.locator);
  const range = position.kind === "positioned" ? `data-evidence-start="${position.start}" data-position="${positionToken(position)}"` : "";
  const action = position.kind === "invalid" ? "定位待核对，查看全文" : "查看原文";
  return `<button type="button" class="cite-original" data-source-id="${esc(ref.source_id)}" ${range}><span>${action} ↗</span> ${esc(titles.get(ref.source_id) || ref.source_id)} · ${esc(ref.locator)}</button>`;
}
function explainPage(p, evidence, render) {
  const titles = new Map(evidence.map((item) => [item.id, item.title]));
  const refs = (items) => (items || []).map((ref) => citation(ref, titles)).join("");
  const names2 = {
    requires: "前置条件",
    conflicts: "有冲突",
    supersedes: "替代了",
    successor: "请先核对新版"
  };
  const related = (p.related || []).map(
    (other) => `<button type="button" data-slug="${esc(other.slug)}" class="reference-link"><b>${esc(names2[other.relation])}</b> ${esc(other.title)}<small>${esc(other.validity_scope)} · ${dateLabel(other.updated_at)}</small></button>`
  ).join("");
  const warning = p.incomplete_citations ? "<p>部分引用缺少信息或与本页资料不符。使用相关结论前，请先核对原文。</p>" : "";
  const conditions = `<section class="detail-scope">${label(p)}${warning}${scope(p, true)}${refs(p.applicability?.evidence)}${related}</section>`;
  const claims = (p.claims || []).map(
    (c, i) => {
      const pending = p.review?.kind === "pending_correction" && p.review.claim === i + 1;
      const change = c.revised_by?.length ? "已有修订，参看第 " + c.revised_by.join("、") + " 条" : "";
      const checked = c.code_check;
      const code = checked ? " · " + (checked.status === "fresh" ? "代码已核对" : checked.status === "stale" ? "代码已变化" : "代码待核对") + " " + dateLabel(checked.checked_at) : "";
      const status = esc(pending ? "此条纠正待复核" : change || statuses[c.status] || c.status);
      const badge = c.incomplete_citations ? '<span class="badge caution">引用待核对</span> ' : "";
      const state = `${badge}<span class="claim-state">${i + 1}. ${badge ? "记录状态 · " : ""}${status}${esc(code)}</span>`;
      return `<div class="claim-row">${state}${render(c.text)}${refs(c.evidence)}</div>`;
    }
  ).join("");
  return { conditions, claims: claims ? `<section class="detail-section"><h3>逐条核对依据</h3>${claims}</section>` : "" };
}
function pageHit(page, kind, date) {
  const role = page.retrieval_signals?.source_title;
  const signals = page.retrieval_signals;
  const match = role === "claim" ? "结论引用了这份资料" : role === "applicability" ? "适用范围引用了这份资料" : signals?.action === "matched" ? "项目和操作都匹配" : signals?.scope === "target" ? "适用于当前对象" : signals?.graph ? "来自已匹配页面的关联" : Number(signals?.lexical) > 0 ? "正文或结论包含检索词" : "";
  return `<button type="button" class="result-card" data-slug="${esc(page.slug)}">
    <span class="result-card-head"><strong class="result-card-title">${esc(page.title)}</strong>${label(page)}</span>
    ${match ? `<span class="muted">${match}</span>` : ""}
    <span class="result-card-summary">${esc(page.summary || "暂无摘要")}</span>${scope(page)}
    <span class="result-card-foot"><span class="badge">${esc(kind)}</span><span class="muted">${new Set(page.sources?.map((s) => s.source_id)).size} 份依据</span>
      <span class="muted">${esc(date)}</span><span class="open-link">打开详情 ↗</span></span></button>`;
}
const first = { offset: 0, gap: 0 };
class ResultPages {
  constructor(filter) {
    __publicField(this, "filter");
    __publicField(this, "history", []);
    __publicField(this, "buttons", /* @__PURE__ */ new Map());
    this.filter = filter;
  }
  pager(c) {
    if (!c?.id) return "";
    const history2 = this.history;
    const current = history2.at(-1) ?? first;
    const button = (text, position, back = false) => {
      const id = String(this.buttons.size);
      this.buttons.set(id, { cursor: { ...position, id: c.id }, back });
      return `<button type="button" class="outline-button" data-search-page="${id}">${text}</button>`;
    };
    let result = history2.length ? button("返回上一批", history2.at(-2) ?? first, true) : "";
    if (c.next_offset != null && c.next_offset > current.offset)
      result += button("下一批条件", { ...current, offset: c.next_offset });
    if (c.next_gap_offset != null && c.next_gap_offset > current.gap)
      result += button("更多待核对项", { ...current, gap: c.next_gap_offset });
    return result ? `<div class="result-pager">${result}</div>` : "";
  }
  async next(button, data, read) {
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
  render(data) {
    this.buttons.clear();
    const choices = data.task_context?.project_choices;
    const totals = choices?.length ? ["本地项目待确认"] : [`本地知识 ${count(data.pages.length)} 条`, `原始证据 ${count(data.sources.length)} 条`];
    const c = data.task_context;
    const choose = choices?.length ? `<section class="project-choice" aria-label="选择项目">
      <strong>多个项目使用这个名称</strong><p>选择要查的项目，保留其他筛选条件重新搜索。</p>
      <div>${choices.map(
      (id, index) => `<button type="button" class="reference-link" data-choose-project="${index}">${esc(id)}</button>`
    ).join("")}</div></section>` : "";
    let context = "";
    if (c && (c.entry_count || c.gap_count)) {
      const links = c.entries.map(
        (p) => `<button type="button" data-slug="${esc(p.slug)}" class="reference-link">${esc(p.title)} ${label(p)}<small>${esc(p.summary)}</small>${scope(p)}</button>`
      ).join("");
      const pending = c.pending.map((slug) => `<button class="reference-link" data-slug="${esc(slug)}">需看全文 · ${esc(slug)}</button>`).join("");
      const warnings = c.gaps.map(
        (g) => `<li>${esc(gaps[g.kind] || g.detail || g.kind)}${g.pages?.length ? " · " + esc(g.pages.join("、")) : ""}</li>`
      ).join("");
      context = `<div class="subheading"><h2>适用条件</h2><span class="muted">共 ${count(c.entry_count)} 条</span></div>${links}${pending}
        ${warnings ? `<details class="queue-details"><summary>仍需核对 · ${count(c.gap_count)} 项</summary><ul>${warnings}</ul></details>` : ""}${this.pager(c)}`;
    }
    return { context, choose, totals: data.query ? totals.join(" · ") : "等待输入问题" };
  }
}
function compareHits(response) {
  const comparison = response.comparison;
  if (!comparison) return "";
  const pages = new Map(response.pages.map((p) => [p.slug, p.title]));
  const titles = new Map(response.sources.map((s) => [s.source_id, s.title]));
  const open = (slug) => `<button type="button" data-slug="${esc(slug)}" class="text-button">${esc(pages.get(slug) || slug)} ↗</button>`;
  const relations = { requires: "前置步骤", conflicts: "存在冲突", supersedes: "替代了", link: "相关记录" };
  const next = comparison.check_first.map(open).join(" · ");
  return `<section class="evidence-comparison panel">
    <h3>跨资料对照</h3><p>只比较本次命中的原文。重复记录合并计算，关联和重复出现都不能证明因果。</p>
    ${next ? `<p>优先核对　${next}</p>` : ""}
    ${comparison.observations.map((o) => `<details>
      <summary>${esc(o.text)} <span class="badge ${o.state === "check" ? "caution" : ""}">${o.state === "check" ? "待核对 · " : ""}${count(o.cases.length)} 份原文</span></summary>
      <p>${esc([o.validity_scope, ...o.conditions].filter(Boolean).join(" · "))}</p>
      ${o.cases.map((c) => `<div>${open(c.slug)} ${citation(c, titles)}</div>`).join("")}
    </details>`).join("") || "<p>尚无可以逐字核对的结论，请查看各页原文。</p>"}
    ${comparison.relations.map((r) => `<p>${open(r.from)}　${relations[r.kind]}　${open(r.to)}</p>`).join("")}
  </section>`;
}
const missing = "没有可核对的旧版。历史可能已轮转，或原来的范围和依据无法确认。";
function changeControl(state) {
  if (state === "unavailable") return '<p class="detail-footnote">' + missing + "</p>";
  if (state !== "available") return "";
  return `<section class="revision-panel">
    <button type="button" class="revision-toggle" aria-expanded="false" aria-controls="revisionContent">
      <span>这页有过更新</span><b>查看上次变化</b>
    </button>
    <div id="revisionContent" hidden aria-live="polite"></div></section>`;
}
function stamp(at) {
  return Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString("zh-CN", { hour12: false }) : "时间未记录";
}
function edition(page, prior, titles) {
  const app = page.applicability;
  const refs = (items = []) => items.map((ref) => citation(ref, titles)).join("");
  const field = (name, ids) => ids?.length ? `<span><b>${name}</b> ${esc(ids.join("、"))}</span>` : "";
  const scopeNotes = app ? `<div class="scope-lines">
    ${app.required ? "<span>符合条件时必读</span>" : ""}${field("依赖", app.requires)}${field("替代", app.supersedes)}${field("冲突", app.conflicts)}
  </div>` : "";
  const claims = page.claims.map(
    (claim) => `<div class="revision-claim"><b>${esc(statuses[claim.status] || claim.status)} · ${Math.round(claim.confidence * 100)}%</b>
      <p>${esc(claim.text)}</p>${refs(claim.evidence)}</div>`
  ).join("");
  const cited = [...page.claims.flatMap((c) => c.evidence), ...app?.evidence ?? []];
  const remaining = page.sources.filter(
    (r) => !cited.some((c) => c.source_id === r.source_id && c.locator === r.locator && c.observation_id === r.observation_id)
  );
  return `<article class="revision-side${prior ? " prior" : ""}">
    <header><strong>${prior ? "上一版" : "当前版"}</strong><span>${esc(statuses[page.status] || page.status)}</span></header>
    <small>${prior ? "切换前的快照" : "本版发布"} · ${stamp(page.at)}</small>
    <h4>${esc(page.title)}</h4>
    ${scope({ applicability: app ?? void 0, validity_scope: page.validity_scope }, true)}${scopeNotes}${refs(app?.evidence)}
    ${claims ? `<h5>${prior ? "原来的说法" : "现在的说法"} · ${page.claims.length}</h5>${claims}` : ""}
    ${remaining.length ? `<h5>${prior ? "原来的其他引用" : "新增的其他引用"}</h5>${refs(remaining)}` : ""}
  </article>`;
}
function renderComparison(data, titles) {
  if (data.state !== "available") return `<p class="detail-footnote">${missing}</p>`;
  const { previous, current } = data;
  for (const item of data.labels) if (!titles.has(item.id)) titles.set(item.id, item.title || item.id);
  const notes = [
    data.scope_changed && "适用条件",
    previous.claims.length + current.claims.length > 0 && "结论",
    previous.sources.length + current.sources.length > 0 && "引用",
    data.body_changed && "正文或摘要"
  ].filter(Boolean).join("、");
  return `<div class="revision-intro">
      <strong>${notes ? notes + "有变化" : "页面信息有变化"}</strong>
      <p>仅列出有变化的结论和引用。上一版只供核对。生效日期请以适用条件和原文为准。</p>
    </div>${edition(current, false, titles)}${edition(previous, true, titles)}`;
}
function control(label2, click, style = "outline-button") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = style;
  button.textContent = label2;
  button.addEventListener("click", () => click(button));
  return button;
}
function bindSourcePages(root, panel, restore) {
  const source = root.querySelector(".source-full-text")?.closest("section");
  if (!source) return;
  const selection = new URLSearchParams(panel.search);
  const params = new URLSearchParams();
  for (const key of ["project", "environment", "version", "filter_workspace", "status", "since", "until", "scope"]) {
    const value = selection.get(key);
    if (value) params.set(key, value);
  }
  const scoped = params.size > 0;
  params.set("limit", selection.get("limit") || "10");
  if (panel.generation) params.set("generation", panel.generation);
  const section = document.createElement("section");
  section.className = "source-citations";
  const toggle = control(scoped ? "查看当前筛选范围内的引用页" : "查看引用这份资料的知识页", () => {
    if (list.hidden) void load("");
    else {
      panel.cancel();
      list.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = initial;
    }
  }, "text-button");
  const initial = toggle.textContent;
  toggle.setAttribute("aria-expanded", "false");
  const list = document.createElement("div");
  list.id = "sourceCitations";
  toggle.setAttribute("aria-controls", list.id);
  list.hidden = true;
  section.append(toggle, list);
  source.before(section);
  async function load(cursor, focus = "") {
    if (cursor) params.set("cursor", cursor);
    else params.delete("cursor");
    toggle.setAttribute("aria-expanded", "true");
    toggle.textContent = "收起引用页";
    list.hidden = false;
    const info = document.createElement("p");
    info.setAttribute("role", "status");
    info.tabIndex = -1;
    info.className = "detail-footnote";
    info.textContent = "正在核对引用…";
    list.replaceChildren(info);
    try {
      const result = await panel.read("/api/source-citations/" + encodeURIComponent(panel.sourceId) + "?" + params);
      if (!info.isConnected || list.hidden) return;
      if (result.source_id !== panel.sourceId || (result.generation ?? "") !== panel.generation)
        throw new Error("资料已更新，请从新版重新查询。");
      const { total, offset, pages, previous_cursor: previous, next_cursor: next } = result;
      if (typeof total !== "number" || typeof offset !== "number" || !Array.isArray(pages) || !Number.isSafeInteger(total) || !Number.isSafeInteger(offset) || offset < 0 || total < offset || pages.length !== Math.min(total - offset, Number(params.get("limit"))) || (offset > 0 ? !previous || typeof previous !== "string" : previous !== null) || (offset + pages.length < total ? !next || typeof next !== "string" : next !== null) || pages.some((p) => !p || typeof p.title !== "string" || typeof p.slug !== "string" || p.role !== "claim" && p.role !== "applicability"))
        throw new Error("没有收到完整的引用列表。");
      const scope2 = scoped ? "当前筛选范围内" : "本库中";
      const end = offset + pages.length;
      const range = pages.length === 1 ? String(end) : offset + 1 + " 至 " + end;
      info.textContent = total ? scope2 + "共 " + total + " 页" + (pages.length === total ? "" : "，显示第 " + range + " 页") + "。请打开详情核实适用条件。" : scope2 + "未找到引用这份资料的结论或适用条件。";
      let target;
      for (const page of pages) {
        const row = control(page.title || page.slug, (sender) => panel.open(sender, { cursor, slug: page.slug }), "reference-link");
        const badge = document.createElement("span");
        badge.textContent = page.role === "claim" ? "结论引用" : "适用范围引用";
        row.prepend(badge);
        row.dataset.citingSlug = page.slug;
        if (page.slug === focus) target = row;
        list.append(row);
      }
      if (next || previous) {
        const nav = document.createElement("div");
        nav.className = "result-pager";
        if (typeof previous === "string") nav.append(control("上一批引用", () => void load(previous)));
        if (typeof next === "string") nav.append(control("下一批引用", () => void load(next)));
        list.append(nav);
      }
      (target ?? info).focus();
    } catch (error) {
      if (error instanceof Superseded || !info.isConnected || list.hidden) return;
      info.textContent = messageFor(error);
      list.append(control("重试读取", () => void load(cursor, focus)));
      if (cursor) list.append(control("从头查看引用", () => void load("")));
      info.focus();
    }
  }
  if (restore) void load(restore.cursor, restore.slug);
}
const names = { structural: "结构检查", deep: "深度巡检", semantic: "语义巡检" };
const meanings = {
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
  "process-failed": "工具进程未正常完成"
};
function reason(key) {
  return key ? Object.hasOwn(meanings, key) ? meanings[key] : key : "暂无记录";
}
function retryNotice(summary) {
  if (!summary) return { title: "还没有重试统计", body: "暂时无法确认等待中的任务。" };
  const provider = Number(summary.provider_wait ?? 0);
  const quick = Math.max(0, Number(summary.quick_retry ?? 0) - provider);
  const review = Number(summary.quarantined ?? 0);
  const budget = Number(summary.budget_wait ?? 0);
  const parts = [
    provider && `${count(provider)} 条等待后台工具重试`,
    quick && `${count(quick)} 条等待快速重试`,
    review && `${count(review)} 条等待复查`,
    budget && `${count(budget)} 条因本轮处理时间或次数用完而延后`
  ].filter(Boolean);
  const action = summary.next_retry_at ? Date.parse(summary.next_retry_at) <= Date.now() ? "已有任务到期，等待下一轮整理。" : "最早可重试或复查时间为 " + dateLabel(summary.next_retry_at) + "。" : "";
  return {
    title: quick || provider || review ? "等待重试与复查" : budget ? "等待下一轮整理" : "当前没有记录等待重试或复查",
    body: parts.length ? parts.join("，") + "。" + action : "原始资料会保留，整理通过后可在知识页查看。"
  };
}
function circuitCard(key, agent) {
  const circuit = agent.provider_circuits?.[key];
  const enabled = agent.allowed?.includes(key);
  const installed = agent.available?.[key];
  const cooling = circuit?.status === "cooling-down";
  const label2 = enabled === false ? "后台未启用" : installed === false ? "未找到工具" : cooling ? "等待重试" : circuit?.last_failure_at ? "等待恢复确认" : circuit?.last_success_at ? "最近调用成功" : "尚未验证";
  const detail = enabled === false ? installed === false ? "未找到本机命令" : "当前后台设置不会调用此工具" : installed === false ? "请检查安装或命令路径" : cooling ? reason(circuit.category) + (circuit.retry_at ? " · " + dateLabel(circuit.retry_at) + " 后可重试" : "") : circuit?.last_failure_at ? reason(circuit.category) + " · " + dateLabel(circuit.last_failure_at) : circuit?.last_success_at ? "最近成功 " + dateLabel(circuit.last_success_at) : "尚无成功记录";
  const attention = enabled !== false && (installed === false || cooling || circuit?.last_failure_at);
  return `<article><div><strong>${toolLabel(key)}</strong><span class="runtime-state ${attention ? "error" : ""}">${label2}</span></div><small>${esc(detail)}</small></article>`;
}
function frontendNotice(status) {
  const missing2 = status?.unavailable?.map(toolLabel).join("、");
  const refresh = status?.refresh_required?.map(toolLabel).join("、");
  return [
    missing2 ? `本机找不到 ${missing2} 命令，前台接入暂不可用。已保留接入记录。` : "",
    refresh ? `本机已找到 ${refresh}，前台接入尚未重新安装。确认需要后可用 install 恢复。` : ""
  ].filter(Boolean).join(" ");
}
function providerLine(background) {
  if (!background?.configured) return "后台工具待确认";
  if (background.configured === "auto") return "后台自动选择 · " + toolLabel(background.selected);
  return "后台只用 " + toolLabel(background.configured);
}
function policyLine(value) {
  return value === "auto" ? "依次尝试 TraeX、Codex、Claude Code，跳过不可用或等待重试的工具。失败时可能将同一份资料交给下一个工具。" : "后台只用 " + toolLabel(value) + "。暂时不可用时保留任务，稍后自动重试。前台工具和采集设置保持原样。";
}
function reviewState(row, delayed = Boolean(row.retry_at || row.resume_on === "evidence-change")) {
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
function retryWindow(retryAt) {
  if (!retryAt) return "";
  const due = Date.parse(retryAt);
  if (!Number.isFinite(due)) return " · 重试时间待确认";
  return due <= Date.now() ? " · 已到重试时间，正在排队" : " · 最早可于 " + dateLabel(retryAt) + " 重试";
}
function checkText(check) {
  const c = check.report?.coverage, segment = check.segment;
  const parts = [];
  if (check.status === "error") parts.push(check.report?.error_summary || "本轮未完成，尚无质量结论");
  if (check.status === "unhealthy") parts.push("发现需要核对的问题");
  if (c?.total_pages != null) {
    if (c.attempted_pages != null) parts.push("本批尝试 " + count(c.attempted_pages) + " 页");
    parts.push("已检查 " + count(c.audited_pages) + " 页");
    if (c.scan_complete && !c.sweep_complete) parts.push(c.pending_pages ? "已扫完一轮，仍有 " + count(c.pending_pages) + " 页待处理" : "最后一批尚未完成");
    else if (c.sweep_complete) parts.push("本轮完成");
    else parts.push("尚未扫描 " + count(c.remaining_pages) + " 页");
  }
  if (segment)
    parts.push(reviewState(segment, Boolean(segment.retry_in_seconds)));
  return parts.length ? parts.join(" · ") : "最近完成于 " + dateLabel(check.finished_at);
}
function healthMessage(health, pending) {
  const b = health.background, checks = health.checks ?? [];
  const problem = checks.find((c) => c.status === "error" || c.status === "unhealthy");
  const partial = checks.find((c) => c.segment && !c.report?.coverage?.sweep_complete) ?? checks.find((c) => c.status === "partial");
  const problemOf = (check) => names[check.kind] ?? "巡检";
  if (b?.configured && !b.selected)
    return { tone: "warn", title: "后台工具不可用", body: providerLine(b) + "，请检查工具安装和登录状态。待办会保留。" };
  if (b?.retry_at)
    return {
      tone: "warn",
      title: toolLabel(b.selected) + " 正在等待重试",
      body: reason(b.last_failure_category) + "，预计 " + dateLabel(b.retry_at) + " 后再试。"
    };
  if (problem)
    return {
      tone: "warn",
      title: problemOf(problem) + (problem.status === "error" ? "没有完成" : "需要复查"),
      body: checkText(problem)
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
      body: (partial ? checkText(partial) + "。" : "") + "可在知识管理页启动一次整理和巡检。"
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
function healthSections(health, maintenance = {}, queue = {}) {
  const b = health.background ?? {};
  const pending = ["sources.queued", "events.queued", "sources.processing", "events.processing"].reduce(
    (sum, key) => sum + Number(queue[key] ?? 0),
    0
  );
  const signal = healthMessage(health, pending);
  const checkRows = ["structural", "semantic", "deep"].map((kind) => {
    const item = health.checks?.find((check) => check.kind === kind);
    const labels = { healthy: "完成", partial: "进行中", unhealthy: "待复核", error: "未完成" };
    return `<div class="check-row ${item?.status === "healthy" ? "" : "warning"}"><div class="check-icon">${item?.status === "healthy" ? "✓" : item?.status === "partial" ? "◷" : "·"}</div><div><strong>${names[kind]}</strong><small>${esc(item ? checkText(item) : "还没有足够记录")}</small>${item?.finished_at ? `<small>${dateLabel(item.finished_at)}</small>` : ""}</div><span class="status-pill">${labels[item?.status ?? ""] ?? "待检查"}</span></div>`;
  }).join("");
  const metric = (label2, value, description) => `<div class="op-item"><small>${esc(label2)}</small><strong>${esc(value)}</strong><span>${esc(description)}</span></div>`;
  const idx = maintenance.index;
  const days = idx?.backlog?.days ?? [];
  const pendingRows = (label2, debt) => {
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
      debt.waiting_for_evidence && count(debt.waiting_for_evidence) + " 页等待补充依据"
    ].filter(Boolean);
    return `<details class="queue-details"><summary>${label2} · ${count(debt.pending)} 页待处理${states.length ? "（" + states.join("，") + "）" : ""}　最早登记于 ${dateLabel(debt.oldest_at)}</summary>${hint}${rows}</details>`;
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
function setupThemedSelects() {
  const refreshers = [];
  let closeActive;
  document.querySelectorAll("select").forEach((select) => {
    const shell = document.createElement("div");
    shell.className = "themed-select";
    select.before(shell);
    shell.append(select);
    select.hidden = true;
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "themed-select-trigger";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const label2 = select.labels?.[0]?.querySelector("span");
    if (label2) {
      label2.id || (label2.id = `${select.id}-label`);
      trigger.setAttribute("aria-labelledby", label2.id);
    }
    const list = document.createElement("div");
    list.id = `${select.id}-listbox`;
    list.className = "themed-select-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", label2?.textContent || "选项");
    list.hidden = true;
    trigger.setAttribute("aria-controls", list.id);
    shell.append(trigger);
    document.body.append(list);
    let active = -1;
    let opened = false;
    let prefix = "";
    let typedAt = 0;
    const available = () => Array.from(select.options).map((option, index) => ({ option, index })).filter(({ option }) => !option.disabled && !option.hidden);
    const close = () => {
      opened = false;
      list.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      trigger.removeAttribute("aria-activedescendant");
      if (closeActive === close) closeActive = void 0;
    };
    const highlight = (index) => {
      active = index;
      Array.from(list.children).forEach((node2, i) => node2.classList.toggle("is-active", i === active));
      const node = list.children[active];
      if (node) {
        trigger.setAttribute("aria-activedescendant", node.id);
        const top = node.offsetTop;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (top + node.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + node.offsetHeight - list.clientHeight;
      }
    };
    const choose = (index) => {
      const option = select.options[index];
      if (!option || option.disabled || option.hidden || select.disabled) return;
      const changed = select.selectedIndex !== index;
      select.selectedIndex = index;
      close();
      refresh();
      trigger.focus();
      if (changed) {
        select.dispatchEvent(new Event("input", { bubbles: true }));
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    };
    const refresh = () => {
      if (opened) close();
      trigger.textContent = select.selectedOptions[0]?.textContent || "请选择";
      trigger.disabled = select.disabled;
      if (select.disabled) close();
      list.replaceChildren(...Array.from(select.options).map((option, index) => {
        const node = document.createElement("div");
        node.id = `${list.id}-${index}`;
        node.className = "themed-select-option";
        node.setAttribute("role", "option");
        node.setAttribute("aria-selected", String(option.selected));
        node.setAttribute("aria-disabled", String(option.disabled));
        node.hidden = option.hidden;
        node.textContent = option.textContent;
        node.addEventListener("pointerdown", (event) => event.preventDefault());
        node.addEventListener("click", () => choose(index));
        node.addEventListener("pointermove", () => {
          if (!option.disabled) highlight(index);
        });
        return node;
      }));
      if (opened) highlight(active);
    };
    const open = () => {
      if (select.disabled) return;
      closeActive?.();
      refresh();
      list.hidden = false;
      opened = true;
      closeActive = close;
      trigger.setAttribute("aria-expanded", "true");
      const rect = trigger.getBoundingClientRect();
      const below = innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const upwards = below < Math.min(list.scrollHeight, 240) && above > below;
      list.style.position = "fixed";
      list.style.left = `${rect.left}px`;
      list.style.width = `${rect.width}px`;
      list.style.maxHeight = `${Math.max(40, Math.min(240, upwards ? above : below))}px`;
      list.style.top = upwards ? "auto" : `${rect.bottom + 6}px`;
      list.style.bottom = upwards ? `${innerHeight - rect.top + 6}px` : "auto";
      highlight(available().find(({ index }) => index === select.selectedIndex)?.index ?? available()[0]?.index ?? -1);
    };
    trigger.addEventListener("click", () => opened ? close() : open());
    trigger.addEventListener("keydown", (event) => {
      if (event.key === "Tab") {
        close();
        return;
      }
      if (event.key === "Escape") {
        if (opened) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
        return;
      }
      if (["Enter", " "].includes(event.key)) {
        event.preventDefault();
        if (opened) choose(active);
        else open();
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const wasOpen = opened;
        if (!opened) open();
        const items = available();
        const position = items.findIndex(({ index }) => index === active);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : !wasOpen ? position : Math.max(0, Math.min(items.length - 1, position + (event.key === "ArrowDown" ? 1 : -1)));
        if (items[next]) highlight(items[next].index);
        return;
      }
      if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        if (!opened) open();
        prefix = Date.now() - typedAt > 700 ? event.key : prefix + event.key;
        typedAt = Date.now();
        const match = available().find(({ option }) => option.text.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase()));
        if (match) highlight(match.index);
      }
    });
    trigger.addEventListener("blur", close);
    select.addEventListener("change", refresh);
    select.form?.addEventListener("reset", () => setTimeout(refresh));
    new MutationObserver(refresh).observe(select, { subtree: true, childList: true, characterData: true, attributes: true });
    refreshers.push(refresh);
    refresh();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest(".themed-select, .themed-select-list")) closeActive?.();
  });
  window.addEventListener("resize", () => closeActive?.());
  document.addEventListener("scroll", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest(".themed-select-list")) closeActive?.();
  }, true);
  return () => refreshers.forEach((refresh) => refresh());
}
(() => {
  const refreshThemedSelects = setupThemedSelects();
  const session = new WorkspaceSession();
  const corrections = new CorrectionEditor();
  document.body.dataset.view = "home";
  let switchNumber = 0;
  let resultPages = new ResultPages("");
  let detailParent = "";
  let detailGeneration = "";
  let importRevision = 0;
  let previousFocus = null;
  const state = {
    instances: [],
    instanceId: new URLSearchParams(window.location.search).get("workspace") || "",
    workspaceReady: false,
    workspaceSwitching: false,
    activeView: "home",
    overview: null,
    timeline: null,
    timelineRecent: [],
    graph: null,
    search: null,
    pages: null,
    projects: null,
    value: null,
    digest: null,
    runbooks: null,
    freshness: null,
    valueDays: 30,
    csrfToken: "",
    exchange: null,
    management: null,
    initialAccountLoad: 0,
    agentEnvironmentScope: null,
    deletePreview: null,
    importFile: null,
    importPayload: null,
    importPreview: null,
    graphController: null,
    pageType: "",
    pagesCursor: null,
    pagesHasMore: false,
    pagesLoading: false,
    timelineCursor: null,
    timelineHasMore: false,
    timelineLoading: false,
    valueLoading: false,
    timelineFilter: { from: null, to: null, waiting: false, preset: "all" },
    loading: 0
  };
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  function sourceExternalLink(source, label2 = "") {
    const href = safeExternalHref(source?.external_url);
    if (!href) return "";
    return `<a class="source-external-link" data-external-source href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label2 || source.external_label || "打开原始来源")} ↗</a>`;
  }
  const statusLabel = (value) => {
    const labels = {
      queued: "待整理",
      processing: "AI 正在整理",
      done: "已处理",
      quarantined: "等待自动复查",
      retry: "等待重试",
      degraded: "同步不完整",
      stale: "有来源未追平",
      idle: "运行正常",
      healthy: "运行正常",
      partial: "正在分批巡检",
      unhealthy: "发现知识问题",
      error: "检查未完成",
      initializing: "正在建立基线",
      disabled: "未启用",
      "not-started": "尚未开始",
      retrying: "正在重试",
      published: "已发布",
      verified: "已验证",
      provisional: "待进一步确认",
      disputed: "存在冲突",
      historical: "历史事实"
    };
    return labels[value] || value || "未知";
  };
  const kindLabel = (value) => {
    const labels = {
      document: "文档",
      "referenced-document": "参考文档",
      "business-note": "业务笔记",
      "operation-record": "操作记录",
      "chat-record": "聊天记录",
      "meeting-record": "会议记录",
      note: "笔记",
      reference: "参考资料",
      code: "代码证据",
      "business-concept": "业务概念",
      "code-architecture": "代码与架构",
      "business-decision": "业务决策",
      procedure: "操作流程",
      decision: "决策",
      incident: "问题记录",
      component: "系统组件",
      source: "证据来源"
    };
    return labels[value] || value || "知识";
  };
  const kindIcon = (value) => ({ document: "▤", "operation-record": "↗", "chat-record": "☏", "meeting-record": "◉", "business-decision": "◆", "code-architecture": "</>", "business-concept": "✦" })[value] || "•";
  const statusClass = (value) => ["degraded", "stale", "quarantined", "unhealthy", "error"].includes(value) ? "warning" : ["processing", "retrying", "retry", "partial"].includes(value) ? "warning" : "";
  function relativeTime(value) {
    if (!value) return "暂无时间";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value).slice(0, 16);
    const seconds = Math.round((Date.now() - date.getTime()) / 1e3);
    if (seconds < 60) return "刚刚";
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
    if (seconds < 604800) return `${Math.floor(seconds / 86400)} 天前`;
    return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
  }
  function fullTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false });
  }
  function timeUntil(value) {
    const timestamp = Date.parse(value || "");
    if (!Number.isFinite(timestamp)) return "时间待确认";
    const remaining = timestamp - Date.now();
    if (remaining <= 0) return "已到时间，等待下一轮整理";
    const minutes = Math.ceil(remaining / 6e4);
    if (minutes < 60) return `约 ${minutes} 分钟后`;
    const hours = Math.ceil(minutes / 60);
    if (hours < 48) return `约 ${hours} 小时后`;
    return `约 ${Math.ceil(hours / 24)} 天后`;
  }
  function dateInputValue(date) {
    const pad = (value) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  function timelineBoundary(value, endOfDay = false) {
    if (!value) return null;
    const parts = value.split("-").map(Number);
    if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null;
    const date = new Date(
      parts[0],
      parts[1] - 1,
      parts[2],
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0
    );
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  function setLoading(active) {
    state.loading += active ? 1 : -1;
    state.loading = Math.max(0, state.loading);
    $("#loadingBar").classList.toggle("visible", state.loading > 0);
  }
  function scopedPath(path) {
    const url = new URL(path, window.location.origin);
    if (state.instanceId) url.searchParams.set("workspace", state.instanceId);
    return `${url.pathname}${url.search}`;
  }
  let toastTimer;
  function toast(message) {
    if (!message) return;
    const node = $("#toast");
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 3500);
  }
  async function api(path, channel, workspace = state.instanceId) {
    setLoading(true);
    try {
      return await session.read(path, workspace, channel ?? path.split("?")[0]);
    } finally {
      setLoading(false);
    }
  }
  async function exchangeRequest(path, body, contentType, owner = session.current?.write_target) {
    if (!state.workspaceReady || state.workspaceSwitching || !owner) throw new Error("请选择并等待目标知识库加载完成。");
    setLoading(true);
    try {
      return await session.write(path, body, contentType, state.csrfToken, state.instanceId, owner);
    } finally {
      setLoading(false);
    }
  }
  function handleError(error) {
    if (error instanceof Superseded) return;
    toast(messageFor(error));
  }
  function showIssue(message = "") {
    const node = $("#workspaceIssue");
    node.hidden = !message;
    $("#workspaceIssueMessage").textContent = message;
  }
  const formatBytes = (value) => {
    const bytes = Number(value || 0);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  };
  function emptyState(title, detail) {
    return `<div class="empty-state"><div><strong>${esc(title)}</strong><p>${esc(detail)}</p></div></div>`;
  }
  function valueLoadingState(title) {
    return `<div class="value-loading"><div class="skeleton line"></div><div class="skeleton line short"></div><small>${esc(title)}</small></div>`;
  }
  function closeWorkspaceMenu() {
    const button = $("#workspaceSwitcher");
    const menu = $("#workspaceMenu");
    button.setAttribute("aria-expanded", "false");
    menu.hidden = true;
  }
  function renderWorkspaceMenu() {
    const selected = state.instances.find((item) => item.instance_id === state.instanceId);
    if (selected) $("#workspaceName").textContent = selected.name;
    const menu = $("#workspaceMenu");
    menu.innerHTML = state.instances.map((item) => {
      const active = item.instance_id === state.instanceId;
      return `<button class="workspace-option" type="button" role="option" aria-selected="${active}" data-instance-id="${esc(item.instance_id)}"><span class="workspace-option-dot"></span><span class="workspace-option-copy"><strong>${esc(item.name)}</strong><small title="${esc(item.root)}">${esc(item.root)}</small></span><span class="workspace-option-check">${active ? "✓" : ""}</span></button>`;
    }).join("");
    $("#workspaceSwitcher").title = state.instances.length > 1 ? `切换工作区（${state.instances.length} 个可用）` : "当前机器只有一个活动工作区";
    const docs = $(".docs-link");
    if (docs) docs.href = state.instanceId ? `/docs.html?workspace=${encodeURIComponent(state.instanceId)}` : "/docs.html";
  }
  function loadUpdateNotice() {
    void api("/api/update-notice").then((payload) => {
      const node = $("#updateNotice");
      node.hidden = !payload.update;
      if (payload.update) node.innerHTML = `发现新版本 <strong>${esc(payload.update.available_version)}</strong>（当前 ${esc(payload.update.current_version)}）。在运行 Wiki 的机器上执行 <code>business-wiki-oss update</code> 升级，完成后重新打开 UI。`;
    }).catch(() => {
    });
  }
  async function loadInstances() {
    loadUpdateNotice();
    const payload = await api("/api/instances");
    state.csrfToken = payload.csrf_token || "";
    state.instances = payload.instances || [];
    const selected = payload.selected_instance_id || "";
    if (payload.invalid_workspace || !selected || state.instanceId && selected !== state.instanceId) {
      state.instanceId = "";
      $("#workspaceName").textContent = "请选择知识库";
      renderWorkspaceMenu();
      showIssue("原知识库已失效。请在工作区菜单重新选择，当前禁止写入。");
      return false;
    }
    state.instanceId = selected;
    renderWorkspaceMenu();
    return true;
  }
  function lockInputs() {
    const locked = state.workspaceSwitching || !state.workspaceReady;
    for (const form of $$("#addKnowledgeForm, #addKnowledgeFileForm")) {
      for (const input of form.elements) input.disabled = locked || form.dataset.pending === "true";
      const label2 = form.id === "addKnowledgeForm" ? "保存到" : "上传到";
      $("button[type=submit]", form).textContent = form.dataset.pending === "true" ? "正在提交…" : locked ? "等待知识库就绪" : label2 + " " + session.current?.target_name;
    }
    $$(".view-panel").forEach((panel) => {
      panel.inert = locked;
    });
    $$(".nav-item").forEach((button) => {
      button.disabled = locked;
    });
  }
  function requireOverview(value, identifier) {
    if (value.instance_id !== identifier || typeof value.write_target !== "string" || !value.write_target || typeof value.target_name !== "string" || !value.target_name.trim()) throw new Error("无法核对知识库，请刷新后重试。");
  }
  function commitWorkspace(identifier, overview) {
    const draft = session.select(
      { instance_id: identifier, write_target: overview.write_target, target_name: overview.target_name },
      { title: $("#addKnowledgeTitle").value, text: $("#addKnowledgeText").value, kind: $("#addKnowledgeKind").value }
    );
    state.instanceId = identifier;
    state.workspaceReady = true;
    const url = new URL(window.location.href);
    url.searchParams.set("workspace", identifier);
    history.replaceState({}, "", url.pathname + url.search + url.hash);
    resetWorkspaceState();
    for (const form of $$("#addKnowledgeForm, #addKnowledgeFileForm")) form.dataset.owner = overview.write_target;
    $("#addKnowledgeTitle").value = draft.title;
    $("#addKnowledgeText").value = draft.text;
    $("#addKnowledgeKind").value = draft.kind;
    $("#addKnowledgeFileForm").reset();
    $("#addKnowledgeFileName").textContent = "选择文档、图片或 PDF";
    $("#addKnowledgeReceipt").textContent = "";
    $("#exportClipboardText").value = "";
    $("#exportClipboardPanel").hidden = true;
    $("#deleteSourceId").value = "";
    $("#deleteSourcePlan").textContent = "尚未预览任何资料。";
    for (const node of $$("#globalSearchInput,#heroSearchInput,#searchViewInput")) node.value = "";
    $("#searchFilters").reset();
    resultPages = new ResultPages("");
    state.search = { query: "", pages: [], sources: [] };
    renderSearch();
    state.overview = overview;
    renderWorkspaceMenu();
    renderOverview();
    refreshThemedSelects();
    showIssue();
  }
  function resetWorkspaceState() {
    state.initialAccountLoad++;
    state.pageType = "";
    state.timelineFilter = { from: null, to: null, waiting: false, preset: "all" };
    state.timelineRecent = [];
    $("#timelineFrom").value = "";
    $("#timelineTo").value = "";
    for (const panel of $$("[data-view-panel]")) {
      panel.classList.toggle("awaiting-workspace", !["home", "search"].includes(panel.dataset.viewPanel));
    }
    for (const node of $$("#drawerContent,#graphFull,#graphPreview,#timelinePreview")) node.replaceChildren();
    $("#drawerTitleText").textContent = "";
    state.overview = null;
    state.timeline = null;
    state.graph = null;
    state.search = null;
    state.pages = null;
    state.projects = null;
    state.value = null;
    state.digest = null;
    state.runbooks = null;
    state.freshness = null;
    state.valueLoading = false;
    state.exchange = null;
    state.management = null;
    state.agentEnvironmentScope = null;
    resetAgentEnvironmentDraftRows();
    state.deletePreview = null;
    state.importFile = null;
    state.importPayload = null;
    state.importPreview = null;
    state.graphController = null;
    state.pagesCursor = null;
    state.pagesHasMore = false;
    state.pagesLoading = false;
    state.timelineCursor = null;
    state.timelineHasMore = false;
    state.timelineLoading = false;
    clearImport();
    closeDetail();
  }
  async function optionalPanels() {
    const epoch = session.epoch;
    const work = [loadTimeline(), loadGraph(), loadExchange()];
    if (!["home", "search", "timeline", "map", "exchange"].includes(state.activeView)) work.push(showView(state.activeView));
    const results = await Promise.allSettled(work);
    if (session.epoch !== epoch) return;
    const failed = results.some((result) => result.status === "rejected" && !(result.reason instanceof Superseded));
    if (failed) showIssue("部分面板暂时打不开，仍可搜索和切换知识库。");
  }
  async function switchWorkspace(identifier, initial = false) {
    closeWorkspaceMenu();
    if (session.busy) {
      toast("正在保存资料，请等本次提交完成再切换。");
      return;
    }
    if (!identifier || !state.instances.some((item) => item.instance_id === identifier)) return;
    if (!initial && identifier === state.instanceId && state.workspaceReady && !state.workspaceSwitching) return;
    const sequence = ++switchNumber;
    session.reset();
    state.workspaceSwitching = true;
    lockInputs();
    try {
      const overview = await api("/api/overview", "switch", identifier);
      if (sequence !== switchNumber) return;
      requireOverview(overview, identifier);
      commitWorkspace(identifier, overview);
      if (!initial) toast("已切换到 " + overview.target_name);
    } catch (error) {
      if (sequence !== switchNumber || error instanceof Superseded) return;
      const action = state.workspaceReady ? "已保留原知识库和草稿。" : "请刷新或重新选择知识库。";
      showIssue("无法打开目标知识库。" + messageFor(error) + " " + action);
      return;
    } finally {
      if (sequence === switchNumber) {
        state.workspaceSwitching = false;
        lockInputs();
      }
    }
    await optionalPanels();
  }
  async function refreshWorkspace() {
    if (session.busy || state.workspaceSwitching) return;
    const button = $("#refreshButton");
    button.classList.add("spinning");
    try {
      if (!state.workspaceReady) {
        if (await loadInstances()) await switchWorkspace(state.instanceId, true);
      } else {
        await loadOverview();
        state.pages = null;
        state.projects = null;
        state.management = null;
        state.value = null;
        showIssue();
        await optionalPanels();
        if ($("#workspaceIssue").hidden) toast("已刷新当前知识库");
      }
    } catch (error) {
      if (!(error instanceof Superseded)) showIssue(messageFor(error) + " 请刷新重试。");
    } finally {
      button.classList.remove("spinning");
    }
  }
  function renderOverview() {
    const data = state.overview;
    if (!data) return;
    $("#workspaceName").textContent = data.workspace?.name || "我的知识空间";
    $("#projectWorkspaceName").textContent = data.workspace?.name || "当前工作区";
    $("#projectWorkspaceRoot").textContent = data.workspace?.root || "本地工作区";
    $("#versionLabel").textContent = `Business Wiki · ${data.version_label || data.version || "本地版"}`;
    ["pages", "sources", "pending", "claims"].forEach((key) => {
      const node = $(`[data-metric="${key}"]`);
      if (node) node.textContent = Number(data.metrics?.[key] || 0).toLocaleString("zh-CN");
    });
    const health = data.health || {};
    const current = healthMessage(health, data.metrics?.pending ?? 0);
    $("#healthDot").classList.toggle("warning", current.tone === "warn");
    $("#homeWorkspace").textContent = data.workspace?.name || data.target_name;
    $("#homeUpdated").textContent = data.generation?.published_at ? "上次发布 " + dateLabel(data.generation.published_at) : "尚无发布记录";
    $("#homeProvider").textContent = providerLine(health.background);
    $("#libraryPrivacy").textContent = data.target_name && data.target_name !== data.workspace?.name ? "保存至 " + data.target_name : "仅使用已配置的资料来源";
    $("#homeAlert").hidden = false;
    $("#homeAlert").dataset.tone = current.tone;
    $("#homeAlertTitle").textContent = current.title;
    $("#homeAlertDetail").textContent = current.body;
    const worker = health.scheduler?.platform === "manual" ? "手动整理" : health.scheduler?.conflict ? "调度方式不一致" : health.scheduler?.loaded ? health.scheduler.healthy ? "已启用自动整理" : "调度需要检查" : "未检测到自动调度";
    const completed = health.background?.last_success_at;
    $("#signalContent").innerHTML = `<strong>${esc(worker)}</strong><p>${esc(completed ? "上次调用成功于 " + dateLabel(completed) : "尚无调用成功记录")} · 等待整理 ${count(data.metrics?.pending)} 条</p>`;
    $(".signal-pulse").dataset.tone = current.tone;
    $("#signalTime").textContent = data.generation?.published_at ? `快照 ${relativeTime(data.generation.published_at)}发布` : "尚无发布记录";
    const first2 = !data.metrics?.pages && !data.metrics?.sources;
    const hints = [];
    if (first2) hints.push("<strong>开始使用这个库</strong><p>先添加笔记或文件，再用上方搜索查看原文。本地保存和搜索无需账号。连接 Agent 后，整理内容可能会发往所选模型服务。</p>");
    if (data.helped) hints.push(`<span>近 7 天检测到采用与验证　<button type="button" class="text-button" data-slug="${esc(data.helped.slug)}">${esc(data.helped.title)} ↗</button></span>`);
    if (data.attention) hints.push(`<span>有争议，需核对　<button type="button" class="text-button" data-slug="${esc(data.attention.slug)}">${esc(data.attention.title)} ↗</button></span>`);
    $("#homeGuidance").innerHTML = hints.join("");
    $("#homeNext").hidden = hints.length === 0;
    $("#homeAdd").hidden = !first2;
    $("#homeValue").hidden = first2;
    if (data.stats?.oldest_pending_at) $("#signalContent p").textContent += " · 最早待处理 " + dateLabel(data.stats.oldest_pending_at);
    const recent = data.recent_pages || [];
    $("#recentPages").innerHTML = recent.length ? recent.map(knowledgeCard).join("") : emptyState("还没有知识页", "原始资料保存后即可搜索。启用后台整理并通过审核后，知识页会显示在这里。");
    renderCategories(data.categories || []);
    renderLibraryFilters(data.categories || []);
    renderTimelinePreview(state.timelineRecent);
    renderGraph($("#graphPreview"), state.graph);
    renderProjectTypes(data.categories || []);
  }
  const freshnessReasons = {
    "awaiting code check after publication": "引用已更新，等待后台核对代码",
    "invalid claim evidence": "引用记录格式异常，请核对原始依据",
    "missing or ambiguous source observation": "缺少对应的采集记录，或有多份记录无法确定",
    "repository snapshot is unavailable": "未找到对应的代码仓库或文件路径",
    "repository or Git worktree no longer exists": "仓库或工作区已不存在",
    "repository snapshot could not be verified": "暂时无法核对仓库版本",
    "repository has uncommitted changes": "当前仓库有未提交的改动",
    "source was not clean at capture": "采集时文件有未提交或未核实的改动",
    "claim evidence matches the current commit": "采集版本与当前版本一致",
    "no recorded Git blob for comparison": "缺少采集时的文件指纹",
    "Git object lookup failed": "读取文件版本失败，后台将重试",
    "evidence path no longer exists at current HEAD": "当前版本中已找不到该文件",
    "evidence file is unchanged at current HEAD": "文件内容未变化",
    "evidence file changed after the recorded revision": "采集后文件内容已经变化"
  };
  function knowledgeCard(page) {
    const warning = page.freshness === "stale" ? "可能已过期" : page.freshness_requires_review ? "代码待复核" : "";
    const type = page.page_type_label || { label: kindLabel(page.page_type), icon: kindIcon(page.page_type) };
    const confidence = Math.max(0, Math.min(1, Number(page.confidence || 0)));
    return `<article class="knowledge-card" data-slug="${esc(page.slug)}" tabindex="0" role="button">
      <div class="knowledge-type">${esc(type.icon || kindIcon(page.page_type))}</div>
      <div class="knowledge-main"><div class="knowledge-title">${warning ? `<span class="badge caution">${warning}</span> ` : ""}${esc(page.title)}</div><div class="knowledge-summary">${esc(page.summary || "暂无摘要")}</div>
      <div class="knowledge-meta"><span>${esc(type.label || kindLabel(page.page_type))}</span><span>·</span><span>${Number(page.source_count || 0)} 个证据</span><span>·</span><span>${relativeTime(page.updated_at)}</span><span class="confidence-bar" title="可信度"><span style="width:${Math.round(confidence * 100)}%"></span></span></div></div>
      <button class="knowledge-open" aria-label="打开知识详情">↗</button></article>`;
  }
  function renderCategories(categories) {
    const node = $("#categoryBars");
    if (!categories.length) {
      node.innerHTML = emptyState("还没有类型分布", "知识页出现后会自动形成结构。 ");
      return;
    }
    const max = Math.max(...categories.map((item) => Number(item.count || 0)), 1);
    node.innerHTML = categories.slice(0, 5).map((item) => `<div class="category-row"><span>${esc(item.label || kindLabel(item.key))}</span><div class="bar-track"><span style="width:${Math.max(7, Math.round(Number(item.count || 0) / max * 100))}%"></span></div><strong>${Number(item.count || 0)}</strong></div>`).join("");
  }
  function renderProjectTypes(categories) {
    const node = $("#projectTypeList");
    node.innerHTML = categories.length ? categories.slice(0, 7).map((item) => `<div class="type-list-row"><div class="type-list-icon">${esc(kindIcon(item.key))}</div><div><strong>${esc(item.label || kindLabel(item.key))}</strong><small>已编译到当前知识快照</small></div><b>${Number(item.count || 0)}</b></div>`).join("") : emptyState("还没有项目知识", "代码、跨仓关系和发布记录会在后台整理后显示在这里。");
  }
  function renderProjects(data) {
    $("[data-view-panel=projects]").classList.remove("awaiting-workspace");
    if (!data) return;
    const summary = data.summary || {};
    $("#repositoryCount").textContent = `${Number(summary.repositories || 0)} 个已配置仓库`;
    $("#projectSummary").innerHTML = [
      ["仓库", summary.repositories, "当前工作区纳入观察的代码目录"],
      ["Git 仓库", summary.git_repositories, "可以显示分支、提交和工作区状态"],
      ["知识页", summary.pages, "已经编译成可复用结论"],
      ["证据", summary.sources, "文档、对话和操作记录"]
    ].map(([label2, value, detail]) => `<article class="project-summary-stat"><span>${esc(label2)}</span><strong>${Number(value || 0).toLocaleString("zh-CN")}</strong><small>${esc(detail)}</small></article>`).join("");
    const repositories = data.repositories || [];
    $("#repositoryList").innerHTML = repositories.length ? repositories.map((repo) => {
      const stateLabel = !repo.exists ? "目录不存在" : !repo.is_git ? "普通目录" : repo.dirty ? "有未提交改动" : "工作区干净";
      const stateClass = !repo.exists || !repo.ok ? "warning" : repo.dirty ? "dirty" : "";
      return `<article class="repository-row ${stateClass}"><div class="repository-icon">${repo.is_git ? "⌘" : "·"}</div><div class="repository-main"><div class="repository-title"><strong>${esc(repo.id)}</strong><span class="repository-state ${stateClass}">${esc(stateLabel)}</span></div><p>${esc(repo.path)}</p><div class="repository-meta"><span>分支：${esc(repo.branch || "—")}</span><span>提交：${esc(repo.commit || "—")}</span></div>${repo.error ? `<small class="repository-error">${esc(repo.error)}</small>` : ""}</div><span class="repository-watch">${repo.watch ? "已纳入观察" : "未观察"}</span></article>`;
    }).join("") : emptyState("还没有配置仓库", "在工作区配置 roots 后，这里会显示分支、提交和工作区状态。");
  }
  function renderLibraryFilters(categories) {
    const node = $("#libraryFilters");
    const current = state.pageType;
    node.innerHTML = `<button class="filter-chip ${current ? "" : "active"}" data-type="">全部</button>${categories.slice(0, 7).map((item) => `<button class="filter-chip ${current === item.key ? "active" : ""}" data-type="${esc(item.key)}">${esc(item.label || kindLabel(item.key))}</button>`).join("")}`;
  }
  function timelineTarget(item) {
    if (item.source_id) return `data-source-id="${esc(item.source_id)}"`;
    if (item.slug) return `data-slug="${esc(item.slug)}"`;
    return "";
  }
  function timelineTitle(item) {
    if (item.type !== "event") return item.title;
    const labels = {
      Stop: "本轮对话结束",
      UserPromptSubmit: "收到新问题",
      SessionEnd: "会话结束",
      RepositorySnapshotChanged: "项目代码有更新"
    };
    return Object.hasOwn(labels, item.title) ? labels[item.title] : item.title;
  }
  function timelineDetail(item) {
    return (item.detail || "").replace(/ · memory:\/\/content\/[a-f0-9]+$/i, " · 本地资料");
  }
  function renderTimelinePreview(items) {
    const node = $("#timelinePreview");
    if (!items.length) {
      node.innerHTML = emptyState("时间线还是空的", "新的对话、文档和知识更新会出现在这里。");
      return;
    }
    node.innerHTML = items.slice(0, 5).map((item) => `<div class="timeline-row ${esc(item.type)}" ${timelineTarget(item)} tabindex="${item.source_id || item.slug ? "0" : "-1"}"><span class="timeline-marker"></span><div class="timeline-info"><strong>${esc(timelineTitle(item))}</strong><p>${esc(timelineDetail(item))}</p></div><time class="timeline-time">${esc(relativeTime(item.at))}</time></div>`).join("");
  }
  function searchNotice(html = "") {
    $("#searchNotice").hidden = !html;
    $("#searchNotice").innerHTML = html ? html + `<button type="button" class="text-button" data-search-retry>重新搜索</button>` : "";
  }
  function observe(kind, target = "") {
    const id = state.search?.trace_id;
    if (state.activeView !== "search" || !id || document.hidden || !state.workspaceReady || state.workspaceSwitching) return;
    session.observe(id, kind, target, state.csrfToken);
  }
  function generationParam() {
    const current = detailGeneration || state.activeView === "search" && state.search?.generation;
    return current ? "generation=" + encodeURIComponent(current) : "";
  }
  function detailError(error) {
    if (error instanceof Superseded) return;
    if (state.activeView === "search") searchNotice(esc(messageFor(error)));
    handleError(error);
  }
  async function loadSearchPage(button) {
    const current = resultPages;
    if (!state.search || button.disabled) return;
    button.disabled = true;
    try {
      await current.next(button.dataset.searchPage, state.search, async (path) => await api(path));
      if (current !== resultPages || !state.search || state.activeView !== "search") return;
      renderSearch();
      observe("render");
    } catch (error) {
      if (current === resultPages) detailError(error);
    } finally {
      button.disabled = false;
    }
  }
  function renderSearch() {
    const data = state.search;
    if (!data) return;
    const view = resultPages.render(data);
    $("#resultCount").textContent = view.totals;
    $("#pageResultCount").textContent = data.pages?.length ? `${data.pages.length} 条` : "";
    const pages = data.pages || [];
    const local = pages.length ? pages.map((page) => pageHit(page, kindLabel(page.page_type || page.kind || ""), relativeTime(page.updated_at))).join("") : view.choose || emptyState(
      data.query ? "本地没有直接匹配的知识页" : "从一个问题开始",
      data.query ? "可以查看原始证据和适用条件，或调整上方的筛选。" : "搜索会同时查找已发布的知识页和原始证据。"
    );
    $("#searchComparison").innerHTML = compareHits(data);
    $("#searchPages").innerHTML = local;
    $("#searchContext").innerHTML = view.choose ? "" : view.context;
    searchNotice();
    const sources = data.sources || [];
    if (view.choose) {
      $("#searchSources").innerHTML = emptyState("请选择项目", "选定项目后，这里会显示它的原始依据。");
      $("#searchFeedback").hidden = true;
      return;
    }
    $("#searchSources").innerHTML = sources.length ? sources.map((source) => `<div class="source-entry"><button class="source-item" type="button" data-source-id="${esc(source.source_id || source.id)}"><strong>${esc(source.title || source.id)}</strong><p>${esc(source.preview || "没有文字预览")}</p><span class="source-uri">${esc(String(source.original_uri || "").startsWith("lark://") ? "飞书内部来源定位" : source.original_uri || source.kind || "来源证据")}</span><span class="source-open">查看完整来源 ↗</span></button>${sourceExternalLink(source)}</div>`).join("") : emptyState("暂无单独证据结果", "搜索命中知识页后，可以在知识详情里查看它的完整证据链。");
    const feedback = $("#searchFeedback");
    feedback.hidden = !data.trace_id;
    $$("[data-feedback]", feedback).forEach((button) => button.classList.remove("selected"));
  }
  function traceModeLabel(value) {
    return { brief: "任务 brief", search: "普通搜索" }[value] || value || "检索";
  }
  function tracePageChip(page) {
    return `<button class="trace-audit-chip trace-audit-page" type="button" data-slug="${esc(page.slug)}"><strong>${esc(page.title || page.slug)}</strong><small>${esc(page.slug)}${page.status && page.status !== "unknown" ? ` · ${esc(statusLabel(page.status))}` : ""}</small></button>`;
  }
  function traceSourceChip(source) {
    const title = source.title && source.title !== source.id ? source.title : "来源证据";
    return `<button class="trace-audit-chip trace-audit-source" type="button" data-source-id="${esc(source.id)}"><strong>${esc(title)}</strong><small>${esc(source.id)}${source.kind ? ` · ${esc(kindLabel(source.kind))}` : ""}</small></button>`;
  }
  function renderTraceAudit(traces) {
    const node = $("#valueTraces");
    if (!traces.length) {
      node.innerHTML = emptyState("近期没有可回看的检索回执", "只有未使用 --no-record 的 search / brief 才会出现在这里；只读调用请回到 Codex 任务日志确认。");
      return;
    }
    node.innerHTML = traces.map((item, index) => {
      const context = item.task_context || {};
      const pages = item.pages || [];
      const sources = item.sources || [];
      const sourceIds = item.source_ids || sources.map((source) => source.id);
      const contextBadge = context.id ? context.complete === true ? `<span class="badge green">上下文已完整带入</span>` : context.complete === false ? `<span class="badge amber">已带入部分上下文，可继续展开</span>` : `<span class="badge">上下文状态未知</span>` : `<span class="badge">普通检索</span>`;
      const contextDetails = context.id ? `<div class="trace-audit-context"><span>Context：<code>${esc(context.id)}</code></span><span>对象：${esc((context.subjects || []).join("、") || "当前工作区")}</span><span>动作：${esc((context.actions || []).join("、") || "未指定")}</span>${context.complete === false ? `<span class="trace-audit-warning">尚有 ${Number(context.omitted_count || 0).toLocaleString("zh-CN")} 项未完整展开${context.gap_kinds?.length ? ` · ${esc(context.gap_kinds.join("、"))}` : ""}</span>` : ""}</div>` : `<div class="trace-audit-context"><span>普通搜索，没有任务上下文包</span></div>`;
      return `<details class="trace-audit-item" ${index === 0 ? "open" : ""}><summary><div class="trace-audit-summary"><div><strong>${esc(item.query)}</strong><span>${esc(traceModeLabel(item.mode))} · ${esc(fullTime(item.created_at))} · ${contextBadge}</span></div><div class="trace-audit-state"><b>已记录</b><small>${esc(item.trace_id || item.query_id || "无 trace")}</small></div></div></summary><div class="trace-audit-body"><div class="trace-audit-meta"><span>前端：${esc(item.frontend || "unknown")}</span><span>结果：${Number(item.result_count || 0).toLocaleString("zh-CN")}</span><span>上下文：${Number(item.context_chars || 0).toLocaleString("zh-CN")} 字符</span><span>耗时：${Math.round(Number(item.duration_ms || 0))} ms</span></div>${contextDetails}<div class="trace-audit-evidence-grid"><section><h4>实际带入的知识页 · ${pages.length}</h4><div class="trace-audit-chips">${pages.length ? pages.map(tracePageChip).join("") : `<span class="muted">没有命中已发布知识页</span>`}</div></section><section><h4>来源证据 · ${sourceIds.length}</h4><div class="trace-audit-chips">${sources.length ? sources.map(traceSourceChip).join("") : sourceIds.length ? `<span class="trace-audit-source-id">${sourceIds.map((id) => esc(id)).join("、")}</span>` : `<span class="muted">没有单独来源</span>`}</div></section></div><p class="trace-audit-footnote">点击知识页或来源可继续查看完整内容。trace 只说明检索实际选择了什么，不代表答案一定正确。</p></div></details>`;
    }).join("");
  }
  function renderValue() {
    $("[data-view-panel=value]").classList.remove("awaiting-workspace");
    if (!state.value) {
      $("#valueMetrics").innerHTML = Array.from({ length: 4 }, () => `<article class="project-summary-stat"><div class="skeleton line"></div><div class="skeleton line short"></div></article>`).join("");
      $("#learningList").innerHTML = valueLoadingState("正在核对近期问题");
      $("#valueTraces").innerHTML = valueLoadingState("正在读取最近 Agent 检索回执");
      $("#valueTopPages").innerHTML = valueLoadingState("正在统计 Agent 真实检索");
      $("#valueMisses").innerHTML = valueLoadingState("正在检查零召回与明确负反馈");
      $("#valueCorrections").innerHTML = valueLoadingState("正在读取待核查的对话纠正");
      $("#valueOutcomes").innerHTML = valueLoadingState("正在读取自动效果评估");
    }
    const value = state.value || {};
    if (state.value) {
      const automatic = value.automatic || {};
      const usage = value.usage || {};
      const impact = value.impact || {};
      $("#valueMetrics").innerHTML = [
        ["记录的检索", count(value.query_count), `近 ${value.period_days || state.valueDays} 天 · 已关联反馈或评估 ${count(impact.linked)} 次`],
        ["能判断结果", count(impact.judged), `无法判断或暂无反馈 ${count(impact.unknown)} 次`],
        ["已解决", count(impact.solved), `部分有帮助 ${count(impact.partial)} 次 · 同一检索优先采用用户反馈`],
        ["产生误导", count(impact.misled), `另有 ${count(impact.unhelpful)} 次没有帮助或信息有误`],
        ["直接命中", count(usage.direct_hits), `无直接匹配 ${count(usage.direct_misses)} 次，其中仅有适用知识 ${count(usage.context_only)} 次`],
        ["展示了结果", count(usage.shown), `有交付记录 ${count(usage.delivery_known)} 次 · 网页按渲染、工具按输出计`],
        ["打开知识页", count(usage.opened_page), "按检索去重，只计可关联的查看记录"],
        ["打开原文依据", count(usage.opened_source), `待选项目 ${count(usage.project_choices)} 次 · 旧记录无法区分 ${count(usage.direct_unknown)} 次`]
      ].map(([label2, metric, detail]) => `<article class="project-summary-stat"><span>${esc(label2)}</span><strong>${esc(metric)}</strong><small>${esc(detail)}</small></article>`).join("");
      $("#learningList").innerHTML = learningList(value.learning);
      $("#valueOutcomes").innerHTML = outcomeList(automatic, value.feedback || {}, value.query_count);
      renderTraceAudit(value.recent_traces || []);
      const top = value.top_pages || [];
      const visibleTop = top.slice(0, 10);
      $("#valueTopPages").innerHTML = visibleTop.length ? `${visibleTop.map((item) => `<button class="value-row" type="button" data-slug="${esc(item.slug)}"><div><strong>${esc(item.title)}</strong><span>${esc(item.tier || "hot")} · ${esc(item.slug)}</span></div><b>${Number(item.uses || 0)} 次</b></button>`).join("")}${top.length > visibleTop.length ? `<p class="value-more">还有 ${top.length - visibleTop.length} 条低频召回记录</p>` : ""}` : emptyState("还没有召回记录", "已记录的检索选中知识页后，这里会显示召回次数；是否有用需明确评价。");
      const missMap = /* @__PURE__ */ new Map();
      (value.recent_misses || []).forEach((item) => missMap.set(item.query_id || item.query, item));
      (value.recent_feedback || []).filter((item) => item.rating && !["useful", "unknown"].includes(item.rating)).forEach((item) => missMap.set(item.query_id || item.query, item));
      const misses = [...missMap.values()].slice(0, 10);
      $("#valueMisses").innerHTML = misses.length ? misses.map((item) => `<div class="value-row"><div><strong>${esc(item.query)}</strong><span>${esc(item.rating ? verdict(item.rating) : "零召回")} · ${relativeTime(item.created_at)}</span></div></div>`).join("") : emptyState("暂无零召回或明确负反馈记录", "返回规则、背景或候选来源也算有召回；这不表示问题已经得到解答。");
      const corrections2 = value.recent_corrections || [];
      $("#valueCorrections").innerHTML = `<p class="trace-audit-note">${Number(value.automatic_feedback_count || 0)} 条自动捕获信号。纠正可能针对 Agent 回答或操作，尚未确认与 Wiki 知识有关，不计入有用率。</p>${corrections2.length ? corrections2.slice(0, 10).map((item) => `<div class="value-row"><div><strong>${esc(item.query)}</strong><span>待核查关联 · ${relativeTime(item.created_at)}</span></div></div>`).join("") : emptyState("暂无自动纠正信号", "明确评价可在搜索结果中提交。")}`;
    }
    const digest = state.digest;
    if (!digest) {
      $("#valueDigest").innerHTML = valueLoadingState("正在生成近期知识简报");
    } else if (digest.error) {
      $("#valueDigest").innerHTML = emptyState("知识简报暂时不可用", digest.error);
    } else {
      const changes = digest.new_or_updated_pages || [];
      const attention = digest.freshness_attention || [];
      const knowledgeValue = digest.knowledge_value || {};
      $("#valueDigest").innerHTML = `<div class="value-digest-metrics"><div class="value-digest-metric"><span>知识变化</span><strong>${changes.length}</strong></div><div class="value-digest-metric"><span>近期检索</span><strong>${Number(knowledgeValue.query_count || 0)}</strong></div><div class="value-digest-metric"><span>新鲜度关注</span><strong>${attention.length}</strong></div></div><div class="value-digest-section"><strong>最近变化</strong>${changes.length ? changes.slice(0, 6).map((item) => `<div class="value-digest-item"><span>${esc(item.title)}</span><small>${esc(statusLabel(item.status))}</small></div>`).join("") : `<div class="value-digest-item"><span>近期没有新的知识变化</span></div>`}</div>`;
    }
    const runbooks = state.runbooks?.runbooks || [];
    $("#valueRunbooks").innerHTML = !state.runbooks ? valueLoadingState("正在整理可复用操作手册") : state.runbooks.error ? emptyState("操作手册暂时不可用", state.runbooks.error) : runbooks.length ? runbooks.slice(0, 8).map((item) => `<button class="value-row" type="button" data-slug="${esc(item.slug)}"><div><strong>${esc(item.title)}</strong><span>${esc(item.summary || "操作知识")}</span></div><b>${Number(item.outcomes?.success || 0)} 成功</b></button>`).join("") : emptyState("还没有可识别的操作手册", "操作记录编译成 procedure 或 operation-record 后会出现在这里。");
    const freshness = state.freshness?.items || [];
    $("#valueFreshness").innerHTML = !state.freshness ? valueLoadingState("正在检查代码证据新鲜度") : state.freshness.error ? emptyState("新鲜度暂时不可用", state.freshness.error) : freshness.length ? freshness.slice(0, 12).map((item) => `<button class="value-row" type="button" data-slug="${esc(item.page_slug)}"><div><strong>${esc(item.claim)}</strong><span>${esc([freshnessReasons[item.reason] || item.reason, [item.repository, item.repo_path].filter(Boolean).join("/")].filter(Boolean).join(" · "))}</span></div><b>${esc(statusLabel(item.status))}</b></button>`).join("") : emptyState("还没有代码新鲜度记录", "后台 Worker 会为带 Git 证据的 Claim 自动建立复核状态。");
  }
  async function submitFeedback(rating) {
    const traceId = state.search?.trace_id;
    if (!traceId) return;
    const response = await exchangeRequest(
      "/api/feedback",
      JSON.stringify({ query_id: traceId, rating }),
      "application/json"
    );
    await response.json();
    if (traceId !== state.search?.trace_id) return;
    $$("[data-feedback]").forEach((button) => button.classList.toggle("selected", button.dataset.feedback === rating));
    state.value = null;
    toast("反馈已记录，会进入真实问题评测");
  }
  function renderLibrary() {
    $("[data-view-panel=library]").classList.remove("awaiting-workspace");
    const data = state.pages;
    if (!data) {
      if (state.pagesLoading) {
        $("#libraryTotal").textContent = "正在读取…";
        $("#libraryGrid").innerHTML = Array.from({ length: 6 }, () => `<article class="library-card"><div class="skeleton line"></div><div class="skeleton line short"></div></article>`).join("");
      }
      renderLibraryLoadState();
      return;
    }
    $("#libraryTotal").textContent = `${data.total || 0} 个知识页`;
    $("#libraryGrid").innerHTML = data.pages?.length ? data.pages.map((page) => `<article class="library-card" data-slug="${esc(page.slug)}" tabindex="0" role="button"><div class="knowledge-type">${esc(page.page_type_label?.icon || kindIcon(page.page_type))}</div><h3>${esc(page.title)}</h3><p>${esc(page.summary || "暂无摘要")}</p><div class="knowledge-meta"><span>${esc(page.page_type_label?.label || kindLabel(page.page_type))}</span><span>·</span><span>${Number(page.source_count || 0)} 个证据</span><span>·</span><span>${relativeTime(page.updated_at)}</span></div><div class="library-card-foot"><span class="muted">可信度 ${Math.round(Number(page.confidence || 0) * 100)}%</span><button>查看知识 ↗</button></div></article>`).join("") : emptyState("这个分类还没有知识", "换一个筛选条件，或等待后台整理新的内容。");
    renderLibraryLoadState();
  }
  function renderLibraryLoadState() {
    const loaded = state.pages?.pages?.length || 0;
    const total = Number(state.pages?.total || 0);
    const button = $("#libraryLoadMore");
    const hint = $("#libraryHint");
    if (button) {
      button.disabled = !state.pagesHasMore || state.pagesLoading;
      button.textContent = state.pagesLoading ? "正在加载…" : state.pagesHasMore ? "加载更多知识" : total ? "已加载全部知识" : "暂无知识";
    }
    if (hint) {
      hint.textContent = state.pagesLoading ? "正在读取下一页…" : state.pagesHasMore ? `已加载 ${loaded.toLocaleString("zh-CN")} / ${total.toLocaleString("zh-CN")} 条，继续向下滚动会自动加载。` : total ? `已加载全部 ${total.toLocaleString("zh-CN")} 条。` : "";
    }
    $("#libraryLoadSentinel")?.setAttribute("aria-busy", state.pagesLoading ? "true" : "false");
  }
  function renderTimelineFull() {
    $("[data-view-panel=timeline]").classList.remove("awaiting-workspace");
    const items = state.timeline?.items || [];
    $("#timelineFull").innerHTML = items.length ? items.map((item) => {
      const queue = item.queue || {};
      const reason$1 = queue.reason ?? { label: "", detail: "" };
      const budget = queue.schedule === "budget";
      const waitingForRetry = item.status === "quarantined" || queue.quick_retry || budget;
      const actionLabel = item.status === "quarantined" ? "最早复查时间" : budget ? "最早继续时间" : "最早重试时间";
      const progress = queue.schedule === "provider" || queue.schedule === "cooldown" || budget ? "本次等待不扣减处理次数" : queue.attempts ? "已计入处理次数 " + count(queue.attempts) + " 次" : "原始资料已保留";
      const providerFailures = Array.isArray(queue.provider_failures) ? queue.provider_failures : [];
      const providerSummary = providerFailures.length ? `<div class="timeline-provider-failures">${providerFailures.map((failure) => `<span>${esc(toolLabel(failure.provider))} · ${esc(reason(failure.category))}${Number(failure.occurrences || 1) > 1 ? ` × ${Number(failure.occurrences)}` : ""}</span>`).join("")}</div>` : "";
      const recheck = waitingForRetry ? `<div class="timeline-recheck"><div class="timeline-recheck-copy"><strong>${esc(reason$1.label || "后台整理未完成")}</strong><span>${esc(progress)}</span>${providerSummary}</div><div class="timeline-recheck-time"><b>${actionLabel}</b><time>${queue.retry_at ? esc(fullTime(queue.retry_at)) : "等待调度"}</time><small>${queue.retry_at ? timeUntil(queue.retry_at) : "等待下一轮整理"}</small></div><p>${esc(reason$1.detail || queue.explanation || "原始记录仍保留，系统稍后会自动复查。")}</p></div>` : "";
      const displayStatus = queue.quick_retry ? "retry" : item.status;
      return `<div class="timeline-event ${waitingForRetry ? "needs-recheck" : ""}" ${timelineTarget(item)} tabindex="${item.source_id || item.slug ? "0" : "-1"}"><span class="timeline-marker"></span><article class="timeline-event-card"><div class="timeline-event-head"><strong>${esc(timelineTitle(item))}</strong><time>${esc(fullTime(item.at))}</time></div><p>${esc(timelineDetail(item))}</p><div class="knowledge-meta"><span class="badge">${esc(item.kind_label?.label || kindLabel(item.kind))}</span><span class="timeline-status ${statusClass(displayStatus)}">${esc(statusLabel(displayStatus))}</span></div>${recheck}</article></div>`;
    }).join("") : state.timelineLoading ? emptyState("正在读取时间线", "请稍候。") : state.timelineFilter.waiting ? emptyState("所选时间内没有等待记录", "可以切换到全部时间，或查看所有活动。") : emptyState("所选时间内没有活动", "更新资料后可在这里查看处理进度。");
    for (const control2 of $$(".timeline-filter input, .timeline-filter button, #timelineWaiting"))
      control2.disabled = state.timelineLoading;
    for (const button of $$("[data-timeline-days]"))
      button.classList.toggle("active", button.dataset.timelineDays === state.timelineFilter.preset);
    const toggle = $("#timelineWaiting");
    toggle.setAttribute("aria-pressed", String(state.timelineFilter.waiting));
    toggle.classList.toggle("active", state.timelineFilter.waiting);
    toggle.textContent = state.timelineFilter.waiting ? "查看所有活动" : "只看等待中";
    const notice = retryNotice(state.timeline?.retry_summary);
    $("#timelineRecheckTitle").textContent = "全库 · " + notice.title;
    $("#timelineRecheckSummary").textContent = notice.body;
    const range = $("#timelineRange");
    if (range) {
      range.textContent = items.length ? `已加载 ${items.length} 条 · ${fullTime(items[items.length - 1].at)} 至 ${fullTime(items[0].at)}` : state.timelineLoading ? "正在读取时间范围…" : "所选时间内没有记录";
    }
    const loadMore = $("#timelineLoadMore");
    if (loadMore) {
      loadMore.disabled = !state.timelineHasMore || state.timelineLoading;
      loadMore.textContent = state.timelineLoading ? "正在加载…" : state.timelineHasMore ? "加载更早记录" : "已经到所选范围末尾";
    }
    $("#timelineLoadSentinel")?.setAttribute("aria-busy", state.timelineLoading ? "true" : "false");
    const hint = $("#timelineHint");
    if (hint) {
      hint.textContent = state.timelineLoading ? "正在读取更早的记录…" : state.timelineHasMore ? "继续向下滚动会自动加载；也可以点击按钮。" : items.length ? "已经加载到所选时间范围的末尾。" : "可以调整上方日期范围后重试。";
    }
  }
  function graphLayout(nodes) {
    if (!nodes.length) return { positions: /* @__PURE__ */ new Map(), width: 1200, height: 700 };
    const columns = Math.min(6, Math.max(4, Math.ceil(Math.sqrt(nodes.length))));
    const rows = Math.ceil(nodes.length / columns);
    const width = Math.max(1280, columns * 245 + 120);
    const height = Math.max(700, rows * 124 + 80);
    const xStep = (width - 120) / Math.max(columns - 1, 1);
    const yStep = (height - 80) / Math.max(rows - 1, 1);
    const slots = [];
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        slots.push({ x: 60 + column * xStep, y: 40 + row * yStep });
      }
    }
    const map = /* @__PURE__ */ new Map();
    const focus = nodes.find((node) => node.focus);
    if (focus) {
      map.set(focus.id, { x: width / 2, y: height / 2 });
      const center = { x: width / 2, y: height / 2 };
      slots.sort((a, b) => (a.x - center.x) ** 2 + (a.y - center.y) ** 2 - ((b.x - center.x) ** 2 + (b.y - center.y) ** 2));
    }
    const rest = nodes.filter((node) => !focus || node.id !== focus.id);
    rest.forEach((node, index) => map.set(node.id, slots[index] || { x: width / 2, y: height / 2 }));
    return { positions: map, width, height };
  }
  function createGraphController(viewport, world, width, height, interactive) {
    let scale = 1;
    let translateX = 0;
    let translateY = 0;
    let dragging = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let originX = 0;
    let originY = 0;
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const apply = () => {
      world.style.transform = `translate(${translateX}px, ${translateY}px) scale(${scale})`;
    };
    const fit = () => {
      const rect = viewport.getBoundingClientRect();
      scale = clamp(Math.min((rect.width - 32) / width, (rect.height - 32) / height), 0.36, 1);
      translateX = (rect.width - width * scale) / 2;
      translateY = (rect.height - height * scale) / 2;
      apply();
    };
    const zoom = (factor, originX2 = viewport.clientWidth / 2, originY2 = viewport.clientHeight / 2) => {
      const next = clamp(scale * factor, 0.36, 2.4);
      const ratio = next / scale;
      translateX = originX2 - (originX2 - translateX) * ratio;
      translateY = originY2 - (originY2 - translateY) * ratio;
      scale = next;
      apply();
    };
    if (interactive) {
      viewport.addEventListener("pointerdown", (event) => {
        if (event.target.closest(".graph-node")) return;
        dragging = true;
        pointerId = event.pointerId;
        startX = event.clientX;
        startY = event.clientY;
        originX = translateX;
        originY = translateY;
        viewport.classList.add("dragging");
        viewport.setPointerCapture(pointerId);
      });
      viewport.addEventListener("pointermove", (event) => {
        if (!dragging || event.pointerId !== pointerId) return;
        translateX = originX + event.clientX - startX;
        translateY = originY + event.clientY - startY;
        apply();
      });
      const stop = (event) => {
        if (event.pointerId !== pointerId) return;
        dragging = false;
        viewport.classList.remove("dragging");
      };
      viewport.addEventListener("pointerup", stop);
      viewport.addEventListener("pointercancel", stop);
      viewport.addEventListener("wheel", (event) => {
        event.preventDefault();
        zoom(event.deltaY < 0 ? 1.12 : 0.89, event.offsetX, event.offsetY);
      }, { passive: false });
    }
    return { fit, zoom, getScale: () => scale };
  }
  function renderGraph(container, data) {
    if (!container) return;
    if (!data?.nodes?.length) {
      container.innerHTML = emptyState("知识地图还在等待第一条关系", "当知识页之间出现引用、后继或项目关联后，这里会变成一张可探索的地图。");
      return;
    }
    const compact = container.classList.contains("small");
    const visibleNodes = compact ? data.nodes.slice(0, 12) : data.nodes;
    const visibleIds = new Set(visibleNodes.map((node) => node.id));
    const graph = { ...data, nodes: visibleNodes, edges: (data.edges || []).filter((edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to)) };
    const layout = graphLayout(graph.nodes);
    const lines = graph.edges.map((edge) => {
      const from = layout.positions.get(edge.from);
      const to = layout.positions.get(edge.to);
      return from && to ? `<line class="graph-edge ${graph.focus ? "focus" : ""}" x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}"/>` : "";
    }).join("");
    const nodes = graph.nodes.map((node) => {
      const point = layout.positions.get(node.id);
      return `<button class="graph-node ${node.focus ? "focus" : ""}" data-slug="${esc(node.id)}" style="left:${point.x}px;top:${point.y}px" title="${esc(node.title)}"><span class="graph-node-dot ${node.kind === "chat-record" ? "cyan" : ""}"></span><span>${esc(node.title)}</span></button>`;
    }).join("");
    container.innerHTML = `<div class="graph-viewport"><div class="graph-world" style="width:${layout.width}px;height:${layout.height}px"><svg class="graph-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">${lines}</svg>${nodes}</div>${compact ? "" : '<span class="graph-zoom-hint">拖动空白处移动 · 滚轮缩放</span>'}</div>`;
    const viewport = $(".graph-viewport", container);
    const controller = createGraphController(viewport, $(".graph-world", viewport), layout.width, layout.height, !compact);
    if (!compact) state.graphController = controller;
    requestAnimationFrame(controller.fit);
  }
  function renderHealth(data) {
    $("[data-view-panel=health]").classList.remove("awaiting-workspace");
    const health = data?.health || {};
    const sections = healthSections(health, data?.maintenance, data?.queue);
    $("#healthOverview").innerHTML = sections.banner;
    const running = state.overview?.serving;
    const title = running?.port_fallback ? `请求的 ${running.requested_port} 端口已占用，实际使用 ${running.port}` : `服务端口 ${running?.port ?? "待确认"}`;
    $("#operationFacts").innerHTML = sections.details + (running ? `<details class="queue-details service-info"><summary>${esc(title)} · 运行中的版本 ${esc(state.overview?.version)} · ${esc(running.launch)}</summary><p class="op-note">进程 ${esc(running.pid)} · ${esc(running.entry)}</p></details>` : "");
    const lark = health.lark || {};
    const streams = lark.streams || [];
    $("#streamHealth").innerHTML = streams.length ? streams.map((stream) => `<div class="stream-row ${statusClass(stream.status)}"><div class="stream-icon">◌</div><div><strong>${esc(stream.stream_label || stream.stream)}</strong><small>${stream.discovered_through ? `已看到 ${fullTime(stream.discovered_through)}` : "还没有发现数据"}${stream.stale ? " · 有一段时间未追平" : ""}</small><small>${esc(deliveryText(stream.delivery))}</small></div><span class="status-pill ${statusClass(stream.status)}">${esc(statusLabel(stream.status))}</span></div>`).join("") : `<div class="stream-row"><div class="stream-icon">—</div><div><strong>飞书采集未启用</strong><small>本地文档和对话仍然可以形成知识。</small></div><span class="status-pill">未启用</span></div>`;
    $("#checkHealth").innerHTML = sections.checkRows;
  }
  function renderExchange() {
    $("[data-view-panel=exchange]").classList.remove("awaiting-workspace");
    const data = state.exchange;
    if (!data) return;
    const counts = data.counts || {};
    $("#exportWarning").textContent = "将导出「" + (state.overview?.workspace?.name ?? "当前本地库") + "」的原始文件、对话事件和知识页快照。原件可能包含私密内容，请核对范围后妥善保管。导入时只追加资料，结论需重新复核。";
    $("#exchangeCounts").innerHTML = [
      ["原始证据", counts.sources],
      ["对话与事件", counts.events],
      ["知识快照", counts.pages_snapshot]
    ].map(([label2, value]) => `<div class="exchange-count"><span>${esc(label2)}</span><strong>${Number(value || 0).toLocaleString("zh-CN")}</strong></div>`).join("");
  }
  function resetImportPlan() {
    importRevision++;
    state.importPayload = null;
    state.importPreview = null;
    $("#importPlan").innerHTML = `<div class="import-plan-empty"><div><strong>还没有导入计划</strong><p>选择文件或粘贴文本后，先点“预览导入计划”。这里会告诉你新增、重复、版本差异和冲突分别有多少。</p></div></div>`;
  }
  function renderImportPlan(data) {
    const plan = data.plan || {};
    const target = data.target?.name || state.overview?.workspace?.name;
    const safe = Boolean(data.safe_to_apply);
    const potential = data.potential_conflicts || [];
    const hard = data.hard_conflicts || [];
    const details = [...hard, ...potential].slice(0, 12);
    $("#importPlan").innerHTML = `<div class="import-plan-head"><div><span class="eyebrow">导入到本地库 · ${esc(target)}</span><h2>${safe ? "请核对资料与版本差异" : "发现不能合并的冲突"}</h2></div><span class="import-verdict ${safe ? "" : "danger"}">${safe ? "仅追加，不覆盖" : "已阻止写入"}</span></div><div class="import-plan-stats">${[
      ["新增证据", plan.new_sources],
      ["完全重复", Number(plan.duplicate_sources || 0) + Number(plan.duplicate_events || 0)],
      ["来源新版本", plan.potential_source_versions],
      ["将进入队列", plan.will_queue],
      ["新增事件", plan.new_events],
      ["来源信息更新", plan.provenance_updates],
      ["页面快照差异", plan.page_snapshot_conflicts],
      ["阻断冲突", plan.hard_conflicts]
    ].map(([label2, value]) => `<div class="import-plan-stat"><span>${esc(label2)}</span><strong>${Number(value || 0).toLocaleString("zh-CN")}</strong></div>`).join("")}</div>${details.length ? `<div class="import-conflicts"><h3>${hard.length ? "需要处理的冲突" : "系统会保留的版本差异"}</h3>${details.map((item) => `<div class="import-conflict"><strong>${esc(item.kind === "same-origin-new-content" ? "同一来源出现不同内容" : item.kind === "page-snapshot-difference" ? "页面快照有差异" : item.kind === "source-size" ? "资料过大" : "记录编号冲突")}</strong><br />${esc(item.original_uri || item.id || "")}${item.resolution ? `<br />处理方式：${esc(item.resolution)}` : ""}</div>`).join("")}</div>` : ""}<div class="exchange-actions"><button class="primary-button" id="importApplyButton" type="button" ${safe ? "" : "disabled"}>确认导入并排队</button><span class="muted">包校验：${esc(String(data.package?.package_sha256 || "").slice(0, 16))}… · ${formatBytes(data.package?.size_bytes)}</span></div>`;
    $("#importApplyButton")?.addEventListener("click", applyImport);
  }
  async function loadExchange() {
    const identifier = state.instanceId;
    const payload = await api("/api/exchange");
    if (identifier !== state.instanceId) return;
    state.exchange = payload;
    renderExchange();
  }
  async function downloadExport() {
    try {
      const response = await exchangeRequest(
        "/api/exchange/export",
        JSON.stringify({ mode: "archive" }),
        "application/json"
      );
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") || "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const name = match?.[1] || "business-wiki-oss-export.bwk";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1e3);
      toast(`已生成 ${name}`);
    } catch (error) {
      handleError(error);
    }
  }
  async function generateClipboardExport() {
    try {
      const response = await exchangeRequest(
        "/api/exchange/export",
        JSON.stringify({ mode: "clipboard" }),
        "application/json"
      );
      const data = await response.json();
      $("#exportClipboardText").value = data.clipboard || "";
      $("#exportClipboardPanel").hidden = false;
      $("#exportClipboardText").select();
      toast(`已生成 ${formatBytes(data.size_bytes)} 的可复制知识包`);
    } catch (error) {
      handleError(error);
    }
  }
  async function copyExportText() {
    const node = $("#exportClipboardText");
    if (!node.value) {
      toast("请先生成可复制知识包");
      return;
    }
    try {
      await navigator.clipboard.writeText(node.value);
      toast("已复制完整知识包");
    } catch (_) {
      node.focus();
      node.select();
      if (document.execCommand("copy")) toast("已复制完整知识包");
      else toast("浏览器未允许自动复制，请按 ⌘C / Ctrl+C");
    }
  }
  function setImportFile(file) {
    state.importFile = file || null;
    $("#importFileName").textContent = file ? `${file.name} · ${formatBytes(file.size)}` : "点击选择，或把文件拖到这里";
    if (file) $("#importPackageText").value = "";
    resetImportPlan();
  }
  function importBody() {
    if (state.importFile) {
      return { body: state.importFile, contentType: "application/vnd.business-wiki.package+zip" };
    }
    const text = $("#importPackageText").value.trim();
    if (!text) throw new Error("请先选择 .bwk 文件或粘贴知识包文本");
    return { body: text, contentType: "text/plain; charset=utf-8" };
  }
  async function previewImport() {
    try {
      const payload = importBody();
      const revision = ++importRevision;
      const response = await exchangeRequest(
        "/api/exchange/import/preview",
        payload.body,
        payload.contentType
      );
      const data = await response.json();
      if (revision !== importRevision) return;
      state.importPayload = payload;
      if (data.safe_to_apply && (!data.preview_id || !data.package?.package_sha256)) {
        resetImportPlan();
        throw new Error("预览回执不完整，请重新选择资料并预览。");
      }
      state.importPreview = data;
      renderImportPlan(data);
      toast(data.safe_to_apply ? "预览完成，可以确认导入" : "预览发现阻断冲突，未写入任何内容");
    } catch (error) {
      handleError(error);
    }
  }
  async function applyImport() {
    if (!state.importPayload || !state.importPreview?.safe_to_apply || !state.importPreview.preview_id || !state.importPreview.package?.package_sha256) {
      toast("请先完成安全预览");
      return;
    }
    const button = $("#importApplyButton");
    if (button) {
      button.disabled = true;
      button.textContent = "正在导入…";
    }
    const revision = importRevision;
    try {
      const expected = state.importPreview.package?.package_sha256 || "";
      const response = await exchangeRequest(
        `/api/exchange/import/apply?sha256=${encodeURIComponent(expected)}&preview=${encodeURIComponent(state.importPreview.preview_id)}`,
        state.importPayload.body,
        state.importPayload.contentType
      );
      const result = await response.json();
      if (revision !== importRevision) {
        toast("原预览已完成导入，请刷新核对。");
        return;
      }
      if (button) button.textContent = "已导入";
      const plan = $("#importPlan");
      plan.insertAdjacentHTML("beforeend", `<div class="import-result"><strong>导入完成</strong><br />新增证据 ${Number(result.inserted_sources || 0)} 条，新增事件 ${Number(result.inserted_events || 0)} 条，来源信息更新 ${Number(result.provenance_updated || 0)} 条；共有 ${Number(result.preview?.plan?.will_queue || 0)} 项已进入后台整理队列。当前知识页没有被直接覆盖。</div>`);
      state.importPreview = null;
      state.importPayload = null;
      state.timeline = null;
      await Promise.all([loadOverview(), loadTimeline(), loadExchange()]);
      toast(result.changes ? "证据已导入，等待后台复核。" : "内容已存在，这次没有新增资料。");
    } catch (error) {
      if (button && revision === importRevision) {
        resetImportPlan();
        $("#importPlan").textContent = messageFor(error) + " 请先核对后重新预览。";
      }
      handleError(error);
    }
  }
  function clearImport() {
    state.importFile = null;
    $("#importPackageFile").value = "";
    $("#importPackageText").value = "";
    $("#importFileName").textContent = "点击选择，或把文件拖到这里";
    resetImportPlan();
  }
  async function postJson(path, body = {}) {
    const response = await exchangeRequest(path, JSON.stringify(body), "application/json");
    return response.json();
  }
  function modelSourceLabel(value) {
    return { "user-config": "继承用户默认", "business-wiki-oss": "Business Wiki 指定", "role-override": "角色单独指定", "agent-default": "Agent 内置默认" }[value] || value || "未知来源";
  }
  function renderAgentEnvironmentResolution(adapter, record) {
    const node = $(`#${adapter}EnvironmentResolution`);
    const label2 = adapter === "traex" ? "TraeX" : adapter === "claude" ? "Claude" : "Codex";
    if (!record) {
      node.innerHTML = `<div class="runtime-head"><strong>${label2} 最近解析</strong><span class="runtime-state stale">尚无记录</span></div><p>点击“测试 ${label2} 环境”，或等待下一次 ${label2} 编译调用。</p>`;
      return;
    }
    const stale = record.current === false;
    const stateClass = stale ? "stale" : record.ok ? "" : "error";
    const stateText = stale ? "配置已变更" : record.ok ? "解析成功" : "解析失败";
    const source = record.source === "manual-test" ? "手动测试" : "真实 Agent 调用";
    const keys = record.injected_keys || [];
    const details = record.ok ? `${source} · ${Number(record.duration_ms || 0).toLocaleString("zh-CN")}ms${record.checked_at ? ` · ${relativeTime(record.checked_at)}` : ""}` : `${source}${record.checked_at ? ` · ${relativeTime(record.checked_at)}` : ""}${record.error ? ` · ${record.error}` : ""}`;
    node.innerHTML = `<div class="runtime-head"><strong>${label2} 最近解析</strong><span class="runtime-state ${stateClass}">${stateText}</span></div><p>${esc(details)}</p>${keys.length ? `<div class="environment-runtime-keys">${keys.map((key) => `<code>${esc(key)}</code>`).join("")}</div>` : "<p>未注入自定义变量。</p>"}`;
  }
  function agentEnvironmentVariableLimit() {
    return Math.max(1, Number(state.management?.environment?.limits?.variables_per_scope || 64));
  }
  function environmentVariableDraftMarkup(index) {
    return `<div class="environment-variable-draft-row" data-environment-variable-draft-row><label class="manage-field"><span>变量名 <em class="environment-variable-draft-index">${index + 1}</em></span><input data-environment-variable-name maxlength="128" placeholder="例如 HTTPS_PROXY" /></label><label class="manage-field"><span>变量值</span><input data-environment-variable-value type="text" autocomplete="off" placeholder="输入变量值" /></label><label class="environment-secret-toggle"><input data-environment-variable-secret type="checkbox" checked /><span>按敏感值处理</span></label><button class="text-button environment-variable-draft-remove" type="button" data-remove-environment-variable-draft-row aria-label="移除第 ${index + 1} 行变量">移除此行</button></div>`;
  }
  function updateEnvironmentVariableDraftSummary() {
    const rows = $$("[data-environment-variable-draft-row]", $("#agentEnvironmentDraftRows"));
    rows.forEach((row, index) => {
      const marker = $(".environment-variable-draft-index", row);
      const remove = $("[data-remove-environment-variable-draft-row]", row);
      if (marker) marker.textContent = String(index + 1);
      if (remove) remove.setAttribute("aria-label", `移除第 ${index + 1} 行变量`);
    });
    const limit = agentEnvironmentVariableLimit();
    $("#addEnvironmentVariableRow").disabled = rows.length >= limit;
    $("#agentEnvironmentDraftSummary").textContent = `待保存 ${rows.length} 行，单个作用域最多 ${limit} 个变量；同名变量更新旧值，其他变量保持不变。`;
  }
  function resetAgentEnvironmentDraftRows() {
    const node = $("#agentEnvironmentDraftRows");
    if (!node) return;
    node.innerHTML = environmentVariableDraftMarkup(0);
    updateEnvironmentVariableDraftSummary();
  }
  function ensureAgentEnvironmentDraftRows() {
    const node = $("#agentEnvironmentDraftRows");
    if (node && !$("[data-environment-variable-draft-row]", node)) resetAgentEnvironmentDraftRows();
  }
  function addAgentEnvironmentDraftRow() {
    const node = $("#agentEnvironmentDraftRows");
    const rows = $$("[data-environment-variable-draft-row]", node);
    if (rows.length >= agentEnvironmentVariableLimit()) {
      toast(`单个作用域最多配置 ${agentEnvironmentVariableLimit()} 个变量`);
      return;
    }
    node.insertAdjacentHTML("beforeend", environmentVariableDraftMarkup(rows.length));
    updateEnvironmentVariableDraftSummary();
    $("[data-environment-variable-draft-row]:last-child [data-environment-variable-name]", node)?.focus();
  }
  function removeAgentEnvironmentDraftRow(button) {
    const row = button.closest("[data-environment-variable-draft-row]");
    if (!row) return;
    const rows = $$("[data-environment-variable-draft-row]", $("#agentEnvironmentDraftRows"));
    if (rows.length === 1) {
      $("[data-environment-variable-name]", row).value = "";
      $("[data-environment-variable-value]", row).value = "";
      $("[data-environment-variable-secret]", row).checked = true;
      $("[data-environment-variable-value]", row).type = "text";
    } else row.remove();
    updateEnvironmentVariableDraftSummary();
  }
  function hasAgentEnvironmentDraftValues() {
    return $$("[data-environment-variable-draft-row]", $("#agentEnvironmentDraftRows")).some(
      (row) => String($("[data-environment-variable-name]", row).value || "").trim() || String($("[data-environment-variable-value]", row).value || "")
    );
  }
  function renderAgentEnvironment(environment, agent = {}) {
    const select = $("#agentEnvironmentScope");
    const scopes = environment?.scopes || {};
    const scopeLabels = { common: "公共环境", traex: "仅 TraeX", codex: "仅 Codex", claude: "仅 Claude" };
    const configuredScopes = ["common", "traex", "codex", "claude"].filter((scope22) => scopes[scope22]?.configured);
    if (!state.agentEnvironmentScope || !scopes[state.agentEnvironmentScope]) {
      state.agentEnvironmentScope = configuredScopes.length === 1 ? configuredScopes[0] : agent.selected && scopes[agent.selected]?.configured ? agent.selected : scopes.common?.configured ? "common" : configuredScopes[0] || "common";
    }
    for (const option of select.options) {
      const configured = Boolean(scopes[option.value]?.configured);
      option.textContent = `${scopeLabels[option.value] || option.value}${configured ? "（已配置）" : "（未配置）"}`;
    }
    const scope2 = state.agentEnvironmentScope ?? "common";
    select.value = scope2;
    const current = environment?.scopes?.[scope2] || { variables: [], resolver: { configured: false } };
    const variables = current.variables || [];
    const limit = Number(environment?.limits?.variables_per_scope || 64);
    $("#agentEnvironmentVariableSummary").textContent = variables.length ? `已保存 ${variables.length}/${limit} 个变量；值保存在当前实例，支持查看和复制` : `尚未保存变量；单个作用域最多 ${limit} 个，值可在页面查看`;
    $("#agentEnvironmentVariables").innerHTML = variables.length ? variables.map((variable) => `<div class="environment-variable-row"><div><strong>${esc(variable.name)}</strong><small>${variable.secret ? "敏感值" : "普通值"} · 已配置${variable.updated_at ? ` · ${relativeTime(variable.updated_at)}` : ""}</small>${variable.secret ? '<details class="environment-sensitive"><summary>查看敏感值</summary>' : ""}<code class="environment-variable-value">${esc(variable.value ?? "")}</code>${variable.secret ? "</details>" : ""}</div><button class="text-button danger" type="button" data-remove-environment-variable="${esc(variable.name)}">删除</button></div>`).join("") : '<span class="muted">尚未配置变量。</span>';
    const resolver = current.resolver || { configured: false };
    $("#agentEnvironmentResolverStatus").textContent = resolver.configured ? `${resolver.available ? "可用" : "不可用"} · ${resolver.args_count || 0} 个参数 · ${resolver.timeout_seconds || 5} 秒${resolver.error ? ` · ${resolver.error}` : ""}` : "未配置";
    $("#agentEnvironmentResolverExecutable").value = resolver.executable || "";
    $("#agentEnvironmentResolverArgs").value = "";
    $("#agentEnvironmentResolverArgs").placeholder = resolver.args_count ? `已保存 ${resolver.args_count} 个参数；重新保存时请完整填写` : "--profile\nbusiness-wiki-oss";
    $("#agentEnvironmentResolverTimeout").value = String(resolver.timeout_seconds || 5);
    $("#clearEnvironmentResolver").disabled = !resolver.configured;
    $("#clearEnvironmentScope").disabled = !variables.length;
    ensureAgentEnvironmentDraftRows();
    updateEnvironmentVariableDraftSummary();
    renderAgentEnvironmentResolution("traex", environment?.last_resolution?.traex || null);
    renderAgentEnvironmentResolution("codex", environment?.last_resolution?.codex || null);
    renderAgentEnvironmentResolution("claude", environment?.last_resolution?.claude || null);
  }
  function renderManagement() {
    $("[data-view-panel=manage]").classList.remove("awaiting-workspace");
    const data = state.management;
    if (!data) return;
    const agent = data.agent || {};
    const models = agent.models || {};
    const traex = models.traex || {};
    const codex = models.codex || {};
    const claude = models.claude || {};
    const queue = data.queue || {};
    const pending = Number(queue["sources.queued"] || 0) + Number(queue["sources.processing"] || 0) + Number(queue["events.queued"] || 0) + Number(queue["events.processing"] || 0);
    const summaries = [
      ["当前后台工具", agent.selected ? toolLabel(agent.selected) : "不可用", providerLine(data.background)],
      ["TraeX 模型", traex.effective_model || "default", modelSourceLabel(traex.source)],
      ["Codex 模型", codex.effective_model || "default", modelSourceLabel(codex.source)],
      ["Claude 模型", claude.effective_model || "default", modelSourceLabel(claude.source)],
      ["等待整理", pending.toLocaleString("zh-CN"), "Source 与 Event"]
    ];
    $("#manageSummary").innerHTML = summaries.map(([label2, value, detail]) => `<article class="manage-summary"><span>${esc(label2)}</span><strong title="${esc(value)}">${esc(value)}</strong><small>${esc(detail)}</small></article>`).join("");
    const frontendState = frontendNotice(data.installation?.frontend_status);
    $("#frontendState").textContent = frontendState;
    $("#frontendState").hidden = !frontendState;
    $("#manageAgentProvider").value = agent.configured || "auto";
    $("#agentPolicy").textContent = policyLine($("#manageAgentProvider").value);
    for (const [adapter, model] of [["traex", traex], ["codex", codex], ["claude", claude]]) {
      const mode = model.mode === "explicit" ? "explicit" : "inherit";
      const modeInput = $(`#${adapter}ModelMode`);
      const modelInput = $(`#${adapter}ModelInput`);
      modeInput.value = mode;
      modelInput.value = model.configured_model || (mode === "inherit" ? "" : model.effective_model || "");
      modelInput.disabled = mode !== "explicit";
      $(`#${adapter}ModelOptions`).innerHTML = (model.available_models || []).map((value) => `<option value="${esc(value)}"></option>`).join("");
      $(`#${adapter}ModelCurrent`).textContent = `当前：${model.effective_model || "default"} · ${modelSourceLabel(model.source)}${model.model_provider ? ` · provider ${model.model_provider}` : ""}`;
    }
    const larkEnabled = Boolean(data.lark?.enabled);
    $("#manageLarkStatus").textContent = larkEnabled ? "已启用，将按策略定期增量采集" : "未启用，已有证据和知识不受影响";
    $("#toggleLark").textContent = larkEnabled ? "关闭采集" : "启用采集";
    $("#toggleLark").dataset.enabled = String(larkEnabled);
    $("#manageLarkSharing").href = scopedPath("/lark-sharing.html");
    $("#manageInitialLarkSharing").href = scopedPath("/lark-sharing.html?mode=initial");
    const schedulerPlatform = data.installation?.manifest?.scheduler?.platform || data.installation?.scheduler?.platform || "未安装";
    $("#manageWorkerMode").textContent = schedulerPlatform === "manual" ? "手动调度，点击后会开始整理并按审核结果发布。" : `由 ${schedulerPlatform} 调度，已有任务运行时排到下一轮。`;
    const failures = data.queue_failures || {};
    $("#agentReliability").innerHTML = `<div class="reliability-metrics"><article><span>近 7 天实际失败批次</span><strong>${Number(failures.actual_failed_batches || 0).toLocaleString("zh-CN")}</strong></article><article><span>受影响知识记录</span><strong>${Number(failures.affected_records || 0).toLocaleString("zh-CN")}</strong></article></div><div class="provider-circuit-grid">${circuitCard("traex", agent)}${circuitCard("codex", agent)}${circuitCard("claude", agent)}</div><p class="manage-help">一批资料可能包含多条记录，受影响条数不代表调用次数。这里只统计有时间记录的失败批次。</p>`;
    const storage = data.storage || {};
    const generationStatuses = Object.fromEntries((storage.generation_history?.statuses || []).map((item) => [item.status, Number(item.count || 0)]));
    const databaseBytes = Number(storage.database?.bytes || 0);
    const freeBytes = Number(storage.database?.free_pages || 0) * Number(storage.database?.page_size || 0);
    $("#storageCapacity").innerHTML = `<div class="reliability-metrics"><article><span>热数据库</span><strong>${formatBytes(databaseBytes)}</strong><small>${freeBytes > 0 ? `${formatBytes(freeBytes)} 可回收页` : "当前无明显空洞"}</small></article><article><span>精确回滚窗口</span><strong>${Number(generationStatuses.published || 0).toLocaleString("zh-CN")}</strong><small>最多 ${Number(storage.policy?.generation_history_limit || 50)} 代 / ${formatBytes(Number(storage.policy?.generation_history_max_bytes || 2 * 1024 * 1024 * 1024))}</small></article></div><p class="manage-help">历史元数据仍会保留，但不会为每一代永久复制全部页面。自动压缩每天执行一次；需要立即回收旧版本空间时，可先运行 <code>business-wiki-oss storage --compact-history</code> 预览。</p>`;
    renderAgentEnvironment(data.environment || {}, agent);
    refreshThemedSelects();
  }
  async function loadStorageFootprint() {
    const panel = $("#storageFootprint");
    panel.textContent = "正在单独统计磁盘占用…";
    try {
      const result = await api("/api/storage");
      const bytes = result.allocated_bytes || {};
      const info = { raw: "原始资料", database: "数据库与日志文件", generations: "当前与历史版本", archives: "压缩归档", temporary: "暂存与待入库", logs: "运行记录" };
      panel.innerHTML = `<div class="op-grid">${Object.entries(info).map(([key, name]) => `<div class="op-item"><small>${name}</small><strong>${bytes[key] == null ? "待确认" : esc(formatBytes(bytes[key]))}</strong></div>`).join("")}</div>
        <p class="op-note">${dateLabel(result.measured_at)} · 按磁盘占用统计，硬链接只计一次。${result.complete ? "" : "部分目录未测完，可重新加载。"}</p>`;
    } catch (error) {
      if (!(error instanceof Superseded)) panel.textContent = "空间统计暂不可用，可刷新重试。";
    }
  }
  async function loadManagement() {
    const identifier = state.instanceId;
    const payload = await api("/api/manage");
    if (identifier !== state.instanceId) return;
    state.management = payload;
    renderManagement();
    void loadInitialLarkAccount(identifier);
    void loadStorageFootprint();
  }
  async function loadInitialLarkAccount(identifier) {
    const generation = ++state.initialAccountLoad;
    $("#manageInitialLarkName").textContent = "初始授权账号";
    $("#manageInitialLarkStatus").textContent = "正在读取已有授权…";
    try {
      const response = await fetch(scopedPath("/api/manage/lark-initial/me"), { headers: { Accept: "application/json" }, cache: "no-store" });
      const value = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(value.error || "初始账号暂不可读取");
      if (identifier !== state.instanceId || generation !== state.initialAccountLoad) return;
      const account = value.account;
      if (!account) {
        $("#manageInitialLarkStatus").textContent = "未读取到现有初始账号；可进入管理页查看状态。不会自动发起重新授权。";
        return;
      }
      $("#manageInitialLarkName").textContent = `初始授权账号：${account.name || "已登记账号"}`;
      const enabled = [["private-chat", "私聊"], ["documents", "文档"], ["group-chat", "群聊"], ["meetings", "会议"]].filter(([kind]) => account.sharing?.[kind]).map(([, label2]) => label2);
      const status = value.registered === false ? "沿用已有授权" : !account.connected ? "已解除接入" : account.paused ? "已暂停" : "已接入";
      $("#manageInitialLarkStatus").textContent = `${status} · 共享范围：${enabled.join("、") || "全部关闭"} · ${value.authorization?.verified ? "沿用已有授权，无需重新授权" : "原有授权暂不可用，仍可管理已保存的范围"}`;
    } catch (error) {
      if (identifier !== state.instanceId || generation !== state.initialAccountLoad) return;
      $("#manageInitialLarkStatus").textContent = error instanceof Error ? messageFor(error) : "初始账号暂不可读取，其他管理功能可继续使用。";
    }
  }
  async function saveAgentProvider() {
    const provider = $("#manageAgentProvider").value;
    await postJson("/api/manage/agent/provider", { provider });
    await loadManagement();
    toast(`后台编译 Agent 已设置为 ${provider === "auto" ? "自动选择" : "固定使用 " + toolLabel(provider)}`);
  }
  async function saveAgentModel(adapter) {
    const mode = $(`#${adapter}ModelMode`).value;
    const model = String($(`#${adapter}ModelInput`).value || "").trim();
    if (mode === "explicit" && !model) throw new Error("指定模型时必须填写模型 ID");
    await postJson("/api/manage/agent/model", { adapter, mode, model });
    await loadManagement();
    toast(`${adapter === "traex" ? "TraeX" : adapter === "claude" ? "Claude" : "Codex"} 模型策略已保存`);
  }
  async function addKnowledge(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const title = String($("#addKnowledgeTitle").value || "").trim();
    const text = String($("#addKnowledgeText").value || "");
    const kind = $("#addKnowledgeKind").value;
    if (!title || !text.trim()) throw new Error("请填好标题和正文。");
    await submitDraft(form, "/api/manage/add-text", JSON.stringify({ title, text, kind }), "application/json", false);
  }
  async function addKnowledgeFile(event) {
    event.preventDefault();
    const file = $("#addKnowledgeFile").files?.[0];
    if (!file) throw new Error("请先选择要添加的文件。");
    const maximum = Number(state.management?.limits?.upload_bytes || 32 * 1024 * 1024);
    if (file.size > maximum) throw new Error(`文件超过 ${formatBytes(maximum)} 的页面上传上限`);
    const params = new URLSearchParams({ filename: file.name, kind: "document" });
    const title = String($("#addKnowledgeFileTitle").value || "").trim();
    if (title) params.set("title", title);
    await submitDraft(event.currentTarget, `/api/manage/add-file?${params}`, file, file.type || "application/octet-stream", true);
  }
  async function submitDraft(form, path, body, contentType, file) {
    if (form.dataset.pending === "true") return;
    const epoch = session.epoch;
    if (!form.dataset.owner || form.dataset.owner !== state.overview?.write_target || state.overview?.instance_id !== state.instanceId) {
      throw new Error("草稿所属库和当前库不一致，已保留草稿。");
    }
    form.dataset.pending = "true";
    $("#addKnowledgeReceipt").dataset.status = "busy";
    $("#addKnowledgeReceipt").textContent = "正在提交到 " + session.current?.target_name;
    lockInputs();
    try {
      const response = await exchangeRequest(path, body, contentType, form.dataset.owner);
      const result = await response.json();
      if (epoch !== session.epoch) return;
      const receipt = saveMessage(result.source, file);
      if (file) {
        form.reset();
        $("#addKnowledgeFileName").textContent = "选择文档、图片或 PDF";
      } else {
        $("#addKnowledgeTitle").value = "";
        $("#addKnowledgeText").value = "";
      }
      $("#addKnowledgeReceipt").dataset.status = "saved";
      $("#addKnowledgeReceipt").textContent = receipt;
      toast(receipt);
      state.timeline = null;
      state.management = null;
      void Promise.allSettled([loadOverview(), loadManagement(), loadTimeline()]);
    } catch (error) {
      if (epoch === session.epoch) {
        $("#addKnowledgeReceipt").dataset.status = "error";
        $("#addKnowledgeReceipt").textContent = messageFor(error) + " 内容已保留。";
        handleError(error);
      }
    } finally {
      form.dataset.pending = "false";
      lockInputs();
    }
  }
  async function toggleLark() {
    const enabled = $("#toggleLark").dataset.enabled !== "true";
    await postJson("/api/manage/lark", { enabled });
    await Promise.all([loadManagement(), loadHealth()]);
    toast(enabled ? "飞书增量采集已启用" : "飞书增量采集已关闭，已有知识保持不变");
  }
  async function wakeWorker() {
    await postJson("/api/manage/worker/wake");
    toast("已请求后台 Worker 开始下一轮整理");
    setTimeout(() => loadManagement().catch(() => {
    }), 1200);
  }
  async function saveAgentEnvironmentVariables(event) {
    event.preventDefault();
    const scope2 = $("#agentEnvironmentScope").value;
    const rows = $$("[data-environment-variable-draft-row]", $("#agentEnvironmentDraftRows"));
    const variables = rows.map((row, index) => ({
      index,
      name: String($("[data-environment-variable-name]", row).value || "").trim(),
      value: String($("[data-environment-variable-value]", row).value || ""),
      secret: Boolean($("[data-environment-variable-secret]", row).checked)
    })).filter((variable) => variable.name || variable.value);
    if (!variables.length) throw new Error("请至少填写一个环境变量");
    const incomplete = variables.find((variable) => !variable.name || !variable.value);
    if (incomplete) throw new Error(`第 ${incomplete.index + 1} 行需要同时填写变量名和变量值`);
    const duplicate = variables.find((variable, index) => variables.findIndex((candidate) => candidate.name === variable.name) !== index);
    if (duplicate) throw new Error(`变量名重复：${duplicate.name}`);
    await postJson("/api/manage/agent/environment/variable", { action: "set-many", scope: scope2, variables: variables.map(({ index: _index, ...variable }) => variable) });
    resetAgentEnvironmentDraftRows();
    await loadManagement();
    toast(`${variables.length} 个变量已保存到 ${scope2} Agent 环境，值可在页面查看`);
  }
  async function removeAgentEnvironmentVariable(name) {
    const scope2 = $("#agentEnvironmentScope").value;
    await postJson("/api/manage/agent/environment/variable", { action: "remove", scope: scope2, name });
    await loadManagement();
    toast(`${name} 已从 ${scope2} Agent 环境删除`);
  }
  async function saveAgentEnvironmentResolver(event) {
    event.preventDefault();
    const scope2 = $("#agentEnvironmentScope").value;
    const executable = String($("#agentEnvironmentResolverExecutable").value || "").trim();
    const args = String($("#agentEnvironmentResolverArgs").value || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    const timeout_seconds = Number($("#agentEnvironmentResolverTimeout").value || 5);
    await postJson("/api/manage/agent/environment/resolver", { action: "set", scope: scope2, executable, args, timeout_seconds });
    await loadManagement();
    toast(`${scope2} Agent 环境解析器已保存`);
  }
  async function clearAgentEnvironmentResolver() {
    const scope2 = $("#agentEnvironmentScope").value;
    await postJson("/api/manage/agent/environment/resolver", { action: "clear", scope: scope2 });
    await loadManagement();
    toast(`${scope2} Agent 环境解析器已移除`);
  }
  async function clearAgentEnvironmentScope() {
    const scope2 = $("#agentEnvironmentScope").value;
    if (!window.confirm(`确认删除 ${scope2} 作用域的全部静态环境变量吗？启动前解析器会保留。`)) return;
    await postJson("/api/manage/agent/environment/variable", { action: "clear", scope: scope2 });
    await loadManagement();
    toast(`${scope2} 静态环境变量已清空`);
  }
  async function testAgentEnvironment(adapter) {
    const result = await postJson("/api/manage/agent/environment/test", { adapter });
    await loadManagement();
    const keys = result.injected_keys || [];
    const resolverCount = (result.resolver_runs || []).length;
    toast(`${adapter === "traex" ? "TraeX" : adapter === "claude" ? "Claude" : "Codex"} 环境解析成功：${keys.length} 个变量${resolverCount ? `，执行 ${resolverCount} 个解析器` : ""}`);
  }
  function renderDeletePlan(plan) {
    const node = $("#deleteSourcePlan");
    if (!plan) {
      node.className = "delete-plan";
      node.innerHTML = "<span>尚未预览任何 Source。</span>";
      return;
    }
    const source = plan.source || {};
    node.className = `delete-plan ${plan.safe_to_apply ? "safe" : "blocked"}`;
    node.innerHTML = `<strong>${esc(source.title || plan.source_id)}</strong><p>Source：${esc(plan.source_id)} · ${esc(source.kind || "未知类型")} · ${esc(source.status || "未知状态")}</p><p>${plan.safe_to_apply ? "没有任何已发布 Generation 引用，可以删除原始证据。" : `已发布知识仍在引用，系统已阻止删除（当前 ${Number(plan.published_references?.current_page_count || 0)} 页，历史 ${Number(plan.published_references?.published_page_version_count || 0)} 个版本）。`}</p>${plan.safe_to_apply ? `<button class="outline-button danger" id="applySourceDelete" type="button">确认删除 ${esc(plan.source_id)}</button>` : ""}`;
    $("#applySourceDelete")?.addEventListener("click", applySourceDelete);
  }
  async function previewSourceDelete(event) {
    event?.preventDefault();
    const sourceId = String($("#deleteSourceId").value || "").trim();
    const plan = await postJson("/api/manage/source/delete/preview", { source_id: sourceId });
    state.deletePreview = plan;
    renderDeletePlan(plan);
    toast(plan.safe_to_apply ? "删除影响预览完成，请再次确认" : "该 Source 已被发布知识引用，不能直接删除");
  }
  async function applySourceDelete() {
    const sourceId = state.deletePreview?.source_id;
    if (!sourceId || !state.deletePreview?.safe_to_apply) throw new Error("请先完成安全删除预览");
    await postJson("/api/manage/source/delete/apply", { source_id: sourceId });
    state.deletePreview = null;
    $("#deleteSourceId").value = "";
    renderDeletePlan(null);
    await Promise.all([loadOverview(), loadManagement()]);
    toast(`已删除原始证据 ${sourceId}`);
  }
  const viewNames = { home: ["知识首页", "总览"], search: ["全局搜索", "搜索结果"], library: ["我的知识", "全部知识"], projects: ["项目与代码", "工作区上下文"], value: ["知识价值", "真实使用"], timeline: ["时间线", "记忆轨迹"], map: ["知识地图", "关联关系"], health: ["AI 工作状态", "后台运行"], manage: ["管理与设置", "知识库控制台"], exchange: ["导入与导出", "知识迁移"] };
  async function showView(view) {
    if (!state.workspaceReady || state.workspaceSwitching) {
      toast("请先选择知识库，等待加载完成。");
      return;
    }
    if (!viewNames[view]) view = "home";
    state.activeView = view;
    document.body.dataset.view = view;
    if (view !== "search") {
      session.cancel("/api/search");
      closeDetail();
    } else if (state.search?.trace_id) observe("render");
    window.scrollTo({ top: 0, behavior: "auto" });
    $$(".nav-item").forEach((item) => {
      const selected = item.dataset.view === view;
      item.classList.toggle("active", selected);
      if (selected) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
    $("#toast").classList.remove("show");
    $(`.nav-item[data-view="${view}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    $$("[data-view-panel]").forEach((panel) => panel.classList.toggle("active", panel.dataset.viewPanel === view));
    $("#breadcrumbRoot").textContent = viewNames[view][0];
    $("#breadcrumbCurrent").textContent = viewNames[view][1];
    if (view === "library" && !state.pages) await loadPages();
    if (view === "timeline" && !state.timeline) await loadTimeline();
    if (view === "map" && !state.graph) await loadGraph();
    if (view === "projects" && !state.projects) await loadProjects();
    if (view === "value" && !state.value) await loadValue();
    if (view === "health") await loadHealth();
    if (view === "manage" && !state.management) await loadManagement();
    if (view === "exchange" && !state.exchange) await loadExchange();
    if (view === "map" && state.graph) requestAnimationFrame(() => renderGraph($("#graphFull"), state.graph));
  }
  async function loadOverview() {
    const identifier = state.instanceId;
    const payload = await api("/api/overview");
    if (identifier !== state.instanceId) return;
    requireOverview(payload, identifier);
    if (payload.write_target !== session.current?.write_target) {
      state.workspaceReady = false;
      lockInputs();
      throw new Error("保存目标发生变化，已暂停写入，请重新选择。");
    }
    state.overview = payload;
    renderOverview();
  }
  async function loadTimeline(append = false, filter = state.timelineFilter) {
    if (state.timelineLoading) return;
    const epoch = session.epoch;
    state.timelineLoading = true;
    renderTimelineFull();
    try {
      const parameters = new URLSearchParams({ limit: "60" });
      if (append && state.timelineCursor) parameters.set("before", state.timelineCursor);
      if (filter.from) parameters.set("from", filter.from);
      if (filter.to) parameters.set("to", filter.to);
      if (filter.waiting) parameters.set("waiting", "1");
      const identifier = state.instanceId;
      const payload = await api(`/api/timeline?${parameters.toString()}`);
      if (identifier !== state.instanceId) return;
      state.timelineFilter = filter;
      if (append && state.timeline) {
        state.timeline = { ...payload, items: [...state.timeline.items, ...payload.items || []] };
      } else {
        state.timeline = { ...payload, items: payload.items ?? [] };
      }
      state.timelineCursor = payload.next_cursor || null;
      state.timelineHasMore = Boolean(payload.has_more);
      if (!append && !filter.waiting && !filter.from && !filter.to) {
        state.timelineRecent = state.timeline.items.slice(0, 5);
        renderTimelinePreview(state.timelineRecent);
      }
    } catch (error) {
      if (epoch === session.epoch) {
        const previous = state.timelineFilter;
        $("#timelineFrom").value = previous.from ? dateInputValue(new Date(previous.from)) : "";
        $("#timelineTo").value = previous.to ? dateInputValue(new Date(previous.to)) : "";
      }
      throw error;
    } finally {
      if (epoch === session.epoch) {
        state.timelineLoading = false;
        renderTimelineFull();
      }
    }
  }
  async function applyTimelineFilter(preset = "", waiting = state.timelineFilter.waiting) {
    if (state.timelineLoading) {
      toast("请等待当前一页加载完成");
      return;
    }
    const fromValue = $("#timelineFrom").value;
    const toValue = $("#timelineTo").value;
    if (fromValue && toValue && fromValue > toValue) {
      toast("开始日期不能晚于结束日期");
      return;
    }
    await loadTimeline(false, {
      from: timelineBoundary(fromValue),
      to: timelineBoundary(toValue, true),
      preset,
      waiting
    });
  }
  async function selectTimelinePreset(value, clearWaiting = false) {
    if (state.timelineLoading) return;
    const now = /* @__PURE__ */ new Date();
    if (value === "all") {
      $("#timelineFrom").value = "";
      $("#timelineTo").value = "";
    } else {
      const days = Number(value);
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (days > 1) start.setDate(start.getDate() - (days - 1));
      $("#timelineFrom").value = dateInputValue(start);
      $("#timelineTo").value = dateInputValue(now);
    }
    await applyTimelineFilter(value, clearWaiting ? false : state.timelineFilter.waiting);
  }
  function setupTimelineAutoLoad() {
    if (!("IntersectionObserver" in window)) return;
    const sentinel = $("#timelineLoadSentinel");
    const panel = $("[data-view-panel=timeline]");
    if (!sentinel || !panel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && panel.classList.contains("active") && state.timelineHasMore && !state.timelineLoading) {
        loadTimeline(true).catch((error) => handleError(error));
      }
    }, { rootMargin: "600px 0px" });
    observer.observe(sentinel);
  }
  function setupLibraryAutoLoad() {
    if (!("IntersectionObserver" in window)) return;
    const sentinel = $("#libraryLoadSentinel");
    const panel = $("[data-view-panel=library]");
    if (!sentinel || !panel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && panel.classList.contains("active") && state.pagesHasMore && !state.pagesLoading) {
        loadPages(true).catch((error) => handleError(error));
      }
    }, { rootMargin: "600px 0px" });
    observer.observe(sentinel);
  }
  async function loadGraph(focus = "") {
    const identifier = state.instanceId;
    const payload = await api(`/api/graph${focus ? `?focus=${encodeURIComponent(focus)}` : ""}`);
    if (identifier !== state.instanceId) return;
    if (!Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) throw new Error("没有收到完整的图谱数据。");
    state.graph = payload;
    $("[data-view-panel=map]").classList.remove("awaiting-workspace");
    renderGraph($("#graphPreview"), state.graph);
    if ($("[data-view-panel=map]").classList.contains("active")) renderGraph($("#graphFull"), state.graph);
  }
  async function loadPages(append = false) {
    if (state.pagesLoading) return;
    const epoch = session.epoch;
    state.pagesLoading = true;
    if (!append) {
      state.pages = null;
      state.pagesCursor = null;
      state.pagesHasMore = false;
    }
    renderLibrary();
    const identifier = state.instanceId;
    const pageType = state.pageType;
    try {
      const parameters = new URLSearchParams({ limit: "60" });
      if (append && state.pagesCursor) parameters.set("before", state.pagesCursor);
      if (pageType) parameters.set("type", pageType);
      const payload = await api(`/api/pages?${parameters.toString()}`);
      if (identifier !== state.instanceId || pageType !== state.pageType) return;
      const previous = append ? state.pages?.pages || [] : [];
      state.pages = { ...payload, pages: [...previous, ...payload.pages || []] };
      state.pagesCursor = payload.next_cursor || null;
      state.pagesHasMore = Boolean(payload.has_more);
    } finally {
      if (epoch === session.epoch && identifier === state.instanceId && pageType === state.pageType) {
        state.pagesLoading = false;
        renderLibrary();
      }
    }
  }
  async function loadHealth() {
    const identifier = state.instanceId;
    const payload = await api("/api/health");
    if (identifier === state.instanceId) renderHealth(payload);
  }
  async function loadProjects() {
    const identifier = state.instanceId;
    const payload = await api("/api/projects");
    if (identifier !== state.instanceId) return;
    state.projects = payload;
    renderProjects(state.projects);
    renderProjectTypes(state.projects.categories || []);
  }
  async function loadValue() {
    if (state.valueLoading) return;
    const epoch = session.epoch;
    const identifier = state.instanceId;
    state.valueLoading = true;
    state.value = null;
    state.digest = null;
    renderValue();
    const loadPart = async (key, path) => {
      try {
        const payload = await api(path);
        if (identifier === state.instanceId) state[key] = payload;
      } catch (error) {
        if (error instanceof Superseded || epoch !== session.epoch) return;
        if (identifier === state.instanceId) state[key] = { error: messageFor(error) };
      }
      if (identifier === state.instanceId) renderValue();
    };
    try {
      const value = await api(`/api/value?days=${state.valueDays}`);
      if (identifier !== state.instanceId) return;
      state.value = value;
      renderValue();
      const essentials = [loadPart("digest", `/api/digest?days=${Math.min(state.valueDays, 7)}`)];
      if (!state.freshness) essentials.push(loadPart("freshness", "/api/freshness"));
      await Promise.all(essentials);
      if (epoch === session.epoch && !state.runbooks) await loadPart("runbooks", "/api/runbooks?limit=20");
    } finally {
      if (epoch === session.epoch && identifier === state.instanceId) state.valueLoading = false;
    }
  }
  async function runSearch(query) {
    const value = String(query || "").trim();
    if (!value) {
      toast("请输入一个问题或关键词");
      return;
    }
    $("#globalSearchInput").value = value;
    $("#heroSearchInput").value = value;
    $("#searchViewInput").value = value;
    if (!state.workspaceReady || state.workspaceSwitching) return;
    if (state.activeView !== "search") $("#searchFilters").reset();
    const filters = $("#searchFilters");
    if (!filters.reportValidity()) return;
    const parameters = new URLSearchParams({ q: value, compact: "true" });
    for (const [key, field] of new FormData(filters)) if (String(field).trim()) parameters.set(key, String(field).trim());
    const epoch = session.epoch;
    resultPages = new ResultPages(parameters.toString());
    const current = resultPages;
    state.search = null;
    session.cancel("/api/search");
    closeDetail();
    await showView("search");
    if (epoch !== session.epoch || current !== resultPages || state.activeView !== "search") return;
    searchNotice();
    $("#searchContext").replaceChildren();
    $("#searchFeedback").hidden = true;
    $("#resultCount").textContent = "正在查询…";
    $("#pageResultCount").textContent = "";
    $("#searchPages").innerHTML = valueLoadingState("正在查找知识和证据");
    $("#searchSources").replaceChildren();
    try {
      const identifier = state.instanceId;
      const payload = await api("/api/search?" + parameters);
      if (identifier !== state.instanceId || current !== resultPages || state.activeView !== "search") return;
      if (typeof payload.query !== "string" || !Array.isArray(payload.pages) || !Array.isArray(payload.sources))
        throw new Error("没有收到完整的搜索结果，请重试。");
      state.search = payload;
      renderSearch();
      observe("render");
    } catch (error) {
      if (error instanceof Superseded || epoch !== session.epoch) return;
      if (current !== resultPages || state.activeView !== "search") return;
      $("#resultCount").textContent = "查询未完成";
      searchNotice("连接或请求失败，请检查筛选条件和服务状态。");
      $("#searchPages").innerHTML = emptyState("未能读取结果", messageFor(error));
      handleError(error);
    }
  }
  function evidenceEntry(item) {
    const locator = String(item.original_uri || item.stored_path || item.id || "");
    const attribution = item.attribution || {};
    const attributionText = [
      attribution.chat_name ? `群聊：${attribution.chat_name}` : "",
      attribution.sender_name ? `发送人：${attribution.sender_name}` : "",
      attribution.owner_name ? `所有者：${attribution.owner_name}` : "",
      attribution.editor_name ? `编辑者：${attribution.editor_name}` : ""
    ].filter(Boolean).join(" · ");
    return `<div class="evidence-entry"><button class="evidence-card" type="button" data-source-id="${esc(item.id)}"><strong>${esc(item.title || item.id)}</strong>${attributionText ? `<span class="evidence-attribution">${esc(attributionText)}</span>` : ""}<p>${esc(item.preview || "没有可显示的文字预览")}</p><span class="evidence-uri">${esc(locator.startsWith("lark://") ? "飞书内部来源定位" : locator)}</span><span class="evidence-open">查看完整来源 ↗</span></button>${sourceExternalLink(item)}</div>`;
  }
  function bindComparison(slug, generation, titles) {
    const button = document.querySelector("#drawerContent .revision-toggle");
    const content = document.querySelector("#revisionContent");
    if (!button || !content) return;
    let loaded = false;
    button.addEventListener("click", async () => {
      const show = content.hidden;
      button.setAttribute("aria-expanded", String(show));
      button.querySelector("b").textContent = show ? "收起对照" : "查看上次变化";
      content.hidden = !show;
      if (!show) {
        session.cancel("comparison");
        return;
      }
      if (loaded) return;
      content.textContent = "正在核对两版资料…";
      try {
        const data = await api(`/api/page-comparison/${encodeURIComponent(slug)}?generation=${encodeURIComponent(generation)}`, "comparison");
        if (!button.isConnected || content.hidden) return;
        if (data.generation !== generation) throw new Error("资料已经更新，请从新版重新查询。");
        content.innerHTML = renderComparison(data, titles);
        loaded = true;
      } catch (error) {
        if (error instanceof Superseded || !button.isConnected) return;
        content.textContent = messageFor(error);
      }
    });
  }
  async function openDetail(slug, opener, returnToCitations) {
    if (!slug) return;
    try {
      const data = await api(`/api/page/${encodeURIComponent(slug)}?${generationParam()}`, "detail");
      session.cancel("source-pages");
      const page = data.page || {};
      $("#drawerTitleText").textContent = page.title || "知识详情";
      const evidence = data.evidence || [];
      session.cancel("comparison");
      detailParent = slug;
      detailGeneration = data.generation || "";
      const explanation = explainPage(page, evidence, renderInline);
      const roles = (item) => item.usage_roles || ["claim"];
      const direct = evidence.filter((item) => roles(item).includes("claim"));
      const applicability = evidence.filter((item) => !roles(item).includes("claim") && roles(item).includes("applicability"));
      const supplementary = evidence.filter((item) => !roles(item).includes("claim") && !roles(item).includes("applicability"));
      const evidenceSection = (title, items, note = "") => items.length ? `<section class="detail-section"><h3>${esc(title)} · ${items.length}</h3>${note ? `<p class="detail-footnote">${esc(note)}</p>` : ""}${items.map(evidenceEntry).join("")}</section>` : "";
      const sources = evidenceSection("结论依据", direct) + evidenceSection("适用范围依据", applicability) + evidenceSection("延伸阅读", supplementary, "这些资料尚未绑定到具体声明，不能仅凭列在这里就认定其支持全部结论。");
      $("#drawerContent").innerHTML = `<p class="detail-summary">${esc(page.summary || "暂无摘要")}</p><div class="detail-meta"><span class="badge">${esc(page.page_type_label?.label || kindLabel(page.page_type))}</span><span class="badge">记录置信度 ${Math.round(Number(page.confidence || 0) * 100)}%</span><span class="muted">更新于 ${fullTime(page.updated_at)}</span></div>${explanation.conditions}<div id="pageCorrection"></div>${changeControl(page.revision)}${explanation.claims}<section class="detail-section"><h3>正文</h3><div class="detail-body">${renderMarkdown(page.body || page.summary || "暂无正文")}</div></section>${sources || `<section class="detail-section"><h3>来源</h3><p class="detail-footnote">这条知识暂时没有可展开的来源记录。</p></section>`}<section class="detail-section"><h3>它在系统中的位置</h3><p class="detail-footnote">知识页：${esc(page.slug)}<br />快照：${esc(page.generation_id || "—")}<br />有效范围：${esc(page.validity_scope || "当前工作区")}</p></section>`;
      if (returnToCitations) {
        const back = document.createElement("button");
        back.type = "button";
        back.className = "text-button";
        back.textContent = "← 返回原件引用列表";
        back.addEventListener("click", returnToCitations);
        $("#drawerContent").prepend(back);
      }
      if (session.current && state.csrfToken && page.content_hash) {
        corrections.mount($("#pageCorrection"), session.current, page, exchangeRequest, (claim) => {
          state.value = null;
          if (!state.search) return;
          for (const hit of [...state.search.pages, ...state.search.task_context?.entries ?? []]) {
            if (hit.slug === slug) hit.review = { kind: "pending_correction", ...claim ? { claim } : {} };
          }
          for (const card of $$("#searchPages [data-slug], #searchContext [data-slug]")) {
            if (card.dataset.slug !== slug) continue;
            const label2 = card.querySelector(".badge");
            if (label2) {
              label2.textContent = "纠正待复核";
              label2.className = "badge caution";
            }
          }
          if (state.activeView === "search") searchNotice("已登记纠正。请在审核前核对原文，重新搜索可查看当前提示。");
        });
      }
      bindComparison(slug, detailGeneration, new Map(evidence.map((item) => [item.id, item.title || item.id])));
      showDetail(opener);
      if (!returnToCitations) observe("page", slug);
    } catch (error) {
      detailError(error);
    }
  }
  async function openSource(sourceId, opener, offset = 0, expectedFingerprint = "", position = "", restore) {
    if (!sourceId) return;
    try {
      const selection = position ? "&position=" + encodeURIComponent(position) : "";
      const data = await api(`/api/source/${encodeURIComponent(sourceId)}?offset=${offset}${selection}&${generationParam()}`, "detail");
      const source = data.source || {};
      if (source.id !== sourceId) throw new Error("来源与当前选择不一致，请重新打开。");
      if (restore) detailParent = restore.parent;
      if (expectedFingerprint && source.content_fingerprint !== expectedFingerprint) {
        toast("来源内容已更新，从开头重新读取");
        return openSource(sourceId, opener);
      }
      session.cancel("source-pages");
      session.cancel("comparison");
      detailGeneration = data.generation || "";
      $("#drawerTitleText").textContent = source.title || "完整证据来源";
      const text = source.text || "暂无可显示的文字内容";
      const back = detailParent ? `<button class="text-button" type="button" data-slug="${esc(detailParent)}">← 返回知识页</button>` : "";
      offset = Number(source.offset ?? offset);
      if (source.selected === null) position = "";
      const start = Math.max(0, Number(source.selected?.start) - offset);
      const end = Math.min(text.length, Number(source.selected?.end) - offset);
      const excerpt = source.text && start < end ? renderInline(text.slice(0, start)) + "<mark>" + esc(text.slice(start, end)) + "</mark>" + renderInline(text.slice(end)) : renderInline(text);
      const pointer = source.selected === null ? '<p class="detail-footnote">原引用位置无法核对，已从原文开头显示。</p>' : source.selected ? `<p class="detail-footnote">引用位置为第 ${source.selected.start + 1} 至 ${source.selected.end} 个字符。${end > start && source.selected.end > offset + text.length ? "下一段还有引用内容。" : ""}</p>` : "";
      const media = source.media_url && String(source.media_type || "").startsWith("image/") ? `<section class="detail-section"><h3>原始图片</h3><img class="source-media-preview" src="${esc(scopedPath(source.media_url))}" alt="${esc(source.title || "证据图片")}" /></section>` : source.media_url && source.media_type === "application/pdf" ? `<section class="detail-section"><h3>原始 PDF</h3><a class="outline-button" href="${esc(scopedPath(source.media_url))}" target="_blank" rel="noreferrer">打开原始 PDF</a></section>` : "";
      const attribution = source.attribution || {};
      const attributionText = [attribution.chat_name ? `群聊：${attribution.chat_name}` : "", attribution.sender_name ? `发送人：${attribution.sender_name}` : "", attribution.owner_name ? `所有者：${attribution.owner_name}` : "", attribution.editor_name ? `编辑者：${attribution.editor_name}` : ""].filter(Boolean).join(" · ");
      const external = sourceExternalLink(source, source.external_label);
      const locator = String(source.original_uri || "");
      const coverage = source.coverage || {};
      const coverageText = coverage.tracked ? `已审阅 ${Number(coverage.reviewed_chars || 0).toLocaleString("zh-CN")} / ${Number(coverage.extracted_chars || 0).toLocaleString("zh-CN")} 个字符${coverage.total_pdf_pages ? ` · 已提取 ${Number(coverage.processed_pdf_pages || 0)} / ${Number(coverage.total_pdf_pages)} 页` : ""} · ${coverage.complete ? "审阅覆盖已完成" : "后台继续处理"}` : "尚无分段审阅记录";
      const navigation = `${offset > 0 ? `<button class="outline-button" type="button" data-source-offset="${Number(source.previous_offset || 0)}">上一段</button>` : ""}${source.next_offset != null ? `<button class="outline-button" type="button" data-source-offset="${Number(source.next_offset)}">下一段</button>` : ""}`;
      $("#drawerContent").innerHTML = `${back}<p class="detail-summary">${esc(source.kind_label?.label || kindLabel(source.kind))} · ${esc(statusLabel(source.status))}</p><div class="detail-meta"><span class="badge">${esc(locator.startsWith("lark://") ? "飞书内部来源定位" : locator || source.id || "来源证据")}</span>${source.created_at ? `<span class="muted">记录于 ${fullTime(source.created_at)}</span>` : ""}</div>${attributionText ? `<p class="source-attribution">${esc(attributionText)}</p>` : ""}${external ? `<div class="source-primary-action">${external}</div>` : ""}${media}<p class="detail-footnote">${esc(coverageText)}。审阅覆盖不代表保留了每条事实。</p><section class="detail-section"><h3>来源内容</h3>${pointer}<pre class="source-full-text">${excerpt}</pre>${offset || source.truncated ? `<p class="detail-footnote">第 ${offset + 1} 至 ${offset + text.length} 个字符，共 ${Number(source.total_chars || 0).toLocaleString("zh-CN")} 个字符。</p>${navigation}` : ""}</section><section class="detail-section"><h3>来源定位</h3><p class="detail-footnote">来源 ID：${esc(source.id || "—")}<br />内部定位：${esc(source.original_uri || "—")}<br />${source.external_url ? `可访问来源：${sourceExternalLink(source, source.external_url)}<br />` : ""}内容哈希：${esc(source.content_hash || "—")}<br />定位方式：${esc(source.metadata?.locator_scheme || "文本")}</p><button class="text-button danger" type="button" data-prepare-delete="${esc(source.id || "")}">在管理页预览删除</button></section>`;
      document.querySelectorAll("[data-source-offset]").forEach((button) => button.addEventListener("click", () => openSource(sourceId, opener, Number(button.dataset.sourceOffset), source.content_fingerprint, position)));
      showDetail(opener);
      const parent = detailParent;
      if (data.can_list_source_pages === true) bindSourcePages($("#drawerContent"), {
        sourceId,
        generation: detailGeneration,
        search: state.activeView === "search" ? resultPages.filter : "",
        read: (path) => api(path, "source-pages"),
        cancel: () => session.cancel("source-pages"),
        open: (button, selection2) => void openDetail(selection2.slug, button, () => void openSource(sourceId, opener, offset, source.content_fingerprint, position, { ...selection2, parent }))
      }, restore);
      if (!restore) observe("source", sourceId);
    } catch (error) {
      detailError(error);
    }
  }
  function updateTitleFocus() {
    const title = $("#drawerTitle");
    const tall = $("#drawerTitleText").offsetHeight > title.clientHeight;
    title.tabIndex = tall ? 0 : -1;
    $("#drawerTitleHint").hidden = !tall;
    if (tall) title.setAttribute("aria-describedby", "drawerTitleHint");
    else title.removeAttribute("aria-describedby");
  }
  function showDetail(opener) {
    if (!$("#detailDrawer").classList.contains("open")) previousFocus = opener;
    $("#detailDrawer").classList.add("open");
    $("#drawerBackdrop").classList.add("open");
    $("#detailDrawer").setAttribute("aria-hidden", "false");
    $("#detailDrawer").inert = false;
    $(".app-shell").inert = true;
    $("#toast").classList.remove("show");
    document.body.classList.add("drawer-open");
    $("#drawerTitle").scrollTop = 0;
    updateTitleFocus();
    $("#drawerContent").scrollTop = 0;
    $("#drawerClose").focus({ preventScroll: true });
  }
  function closeDetail() {
    detailParent = "";
    detailGeneration = "";
    session.cancel("source-pages");
    session.cancel("comparison");
    $(".app-shell").inert = false;
    document.body.classList.remove("drawer-open");
    session.cancel("detail");
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    previousFocus = null;
    $("#detailDrawer").classList.remove("open");
    $("#drawerBackdrop").classList.remove("open");
    $("#detailDrawer").setAttribute("aria-hidden", "true");
    $("#detailDrawer").inert = true;
  }
  function renderMarkdown(value) {
    const lines = String(value ?? "").split(/\r?\n/);
    const output = [];
    let list = false;
    lines.forEach((line) => {
      if (/^[-*]\s+/.test(line)) {
        if (!list) {
          output.push("<ul>");
          list = true;
        }
        output.push(`<li>${renderInline(line.slice(2))}</li>`);
        return;
      }
      if (list) {
        output.push("</ul>");
        list = false;
      }
      if (/^###\s+/.test(line)) {
        output.push(`<h3>${renderInline(line.slice(4))}</h3>`);
        return;
      }
      if (/^##\s+/.test(line)) {
        output.push(`<h2>${renderInline(line.slice(3))}</h2>`);
        return;
      }
      if (/^#\s+/.test(line)) {
        output.push(`<h1>${renderInline(line.slice(2))}</h1>`);
        return;
      }
      if (line.trim()) output.push(`<p>${renderInline(line)}</p>`);
    });
    if (list) output.push("</ul>");
    return output.join("") || "<p>暂无可显示内容。</p>";
  }
  function bindEvents() {
    $$(".nav-item").forEach((item) => item.setAttribute("aria-label", $("span", item).textContent));
    $("#workspaceMenu").addEventListener("keydown", (event) => {
      const buttons = $$(".workspace-option");
      const index = buttons.indexOf(document.activeElement);
      if (!buttons.length || index < 0) return;
      if (event.key === "Escape") $("#workspaceSwitcher").focus();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        buttons[(buttons.length + index + (event.key === "ArrowUp" ? -1 : 1)) % buttons.length].focus();
      }
    });
    if (typeof ResizeObserver === "function") {
      const titleObserver = new ResizeObserver(updateTitleFocus);
      titleObserver.observe($("#drawerTitle"));
      titleObserver.observe($("#drawerTitleText"));
    } else window.addEventListener("resize", updateTitleFocus);
    $("#detailDrawer").addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const controls = $$('#drawerTitle[tabindex="0"],#detailDrawer button:not(:disabled),#detailDrawer a[href]');
      const first2 = controls[0], last = controls.at(-1);
      if (document.activeElement === (event.shiftKey ? first2 : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first2).focus();
      }
    });
    $("#workspaceSwitcher").addEventListener("click", () => {
      const button = $("#workspaceSwitcher");
      const menu = $("#workspaceMenu");
      const opening = button.getAttribute("aria-expanded") !== "true";
      button.setAttribute("aria-expanded", String(opening));
      menu.hidden = !opening;
      if (opening) $('.workspace-option[aria-selected="true"]', menu)?.focus();
    });
    $("#workspaceMenu").addEventListener("click", (event) => {
      const option = event.target.closest("[data-instance-id]");
      if (option?.dataset.instanceId) switchWorkspace(option.dataset.instanceId);
    });
    $$(".nav-item").forEach((item) => item.addEventListener("click", () => showView(item.dataset.view).catch(handleError)));
    $$("[data-view-target]").forEach((item) => item.addEventListener("click", () => showView(item.dataset.viewTarget).catch(handleError)));
    $$("[data-metric-target]").forEach((item) => {
      item.addEventListener("click", () => showView(item.dataset.metricTarget).catch(handleError));
      item.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          showView(item.dataset.metricTarget).catch(handleError);
        }
      });
    });
    $("#globalSearchForm").addEventListener("submit", (event) => {
      event.preventDefault();
      runSearch($("#globalSearchInput").value);
    });
    $("#heroSearchForm").addEventListener("submit", (event) => {
      event.preventDefault();
      runSearch($("#heroSearchInput").value);
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) observe("render");
    });
    $("#searchFilters").addEventListener("submit", (event) => {
      event.preventDefault();
      runSearch($("#searchViewInput").value);
    });
    $("#searchFilters button[type=reset]").addEventListener("click", (event) => {
      if (state.workspaceSwitching || state.activeView !== "search") return;
      event.preventDefault();
      $("#searchFilters").reset();
      const epoch = session.epoch;
      queueMicrotask(() => {
        if (epoch === session.epoch && $("#searchViewInput").value) runSearch($("#searchViewInput").value);
      });
    });
    $("[data-view-panel=search]").addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.chooseProject !== void 0 && state.activeView === "search" && state.workspaceReady && !state.workspaceSwitching) {
        const project = state.search?.task_context?.project_choices?.[Number(button.dataset.chooseProject)];
        if (!project || !$("#searchPages").contains(button)) return;
        $("#searchProject").value = project;
        $("#searchProject").focus({ preventScroll: true });
        void runSearch($("#searchViewInput").value);
        return;
      }
      if (button.hasAttribute("data-search-page")) void loadSearchPage(button);
      if (button.hasAttribute("data-search-retry")) void runSearch($("#searchViewInput").value);
    });
    $("#searchViewForm").addEventListener("submit", (event) => {
      event.preventDefault();
      runSearch($("#searchViewInput").value);
    });
    $("#searchFeedback").addEventListener("click", (event) => {
      const button = event.target.closest("[data-feedback]");
      if (button?.dataset.feedback) submitFeedback(button.dataset.feedback).catch((error) => handleError(error));
    });
    $("#valueRange").addEventListener("click", (event) => {
      const button = event.target.closest("[data-value-days]");
      if (!button || state.valueLoading) return;
      state.valueDays = Number(button.dataset.valueDays || 30);
      $$("[data-value-days]").forEach((item) => item.classList.toggle("active", item === button));
      loadValue().catch((error) => handleError(error));
    });
    $$(".search-hints [data-query]").forEach((item) => item.addEventListener("click", () => runSearch(item.dataset.query)));
    $("#refreshButton").addEventListener("click", refreshWorkspace);
    $("#retryWorkspace").addEventListener("click", refreshWorkspace);
    $("#healthRefresh").addEventListener("click", () => loadHealth().catch(handleError));
    $("#manageAgentProvider").addEventListener("change", () => {
      $("#agentPolicy").textContent = policyLine($("#manageAgentProvider").value);
    });
    $("#manageRefresh").addEventListener("click", () => loadManagement().catch((error) => handleError(error)));
    $("#saveAgentProvider").addEventListener("click", () => saveAgentProvider().catch((error) => handleError(error)));
    $$("[data-save-model]").forEach((button) => button.addEventListener("click", () => saveAgentModel(button.dataset.saveModel).catch((error) => handleError(error))));
    for (const adapter of ["traex", "codex", "claude"]) {
      $(`#${adapter}ModelMode`).addEventListener("change", () => {
        $(`#${adapter}ModelInput`).disabled = $(`#${adapter}ModelMode`).value !== "explicit";
      });
    }
    $("#agentEnvironmentScope").addEventListener("change", (event) => {
      const previous = state.agentEnvironmentScope;
      if (hasAgentEnvironmentDraftValues() && !window.confirm("切换作用域会清空尚未保存的变量，确认继续吗？")) {
        event.target.value = previous ?? "common";
        return;
      }
      state.agentEnvironmentScope = event.target.value;
      resetAgentEnvironmentDraftRows();
      renderAgentEnvironment(state.management?.environment || {}, state.management?.agent || {});
    });
    $("#addEnvironmentVariableRow").addEventListener("click", addAgentEnvironmentDraftRow);
    $("#agentEnvironmentDraftRows").addEventListener("click", (event) => {
      const button = event.target.closest("[data-remove-environment-variable-draft-row]");
      if (button) removeAgentEnvironmentDraftRow(button);
    });
    $("#agentEnvironmentDraftRows").addEventListener("change", (event) => {
      const checkbox = event.target.closest("[data-environment-variable-secret]");
      if (!checkbox) return;
      const row = checkbox.closest("[data-environment-variable-draft-row]");
      if (!row) return;
      $("[data-environment-variable-value]", row).type = "text";
    });
    $("#agentEnvironmentVariableForm").addEventListener("submit", (event) => saveAgentEnvironmentVariables(event).catch((error) => handleError(error)));
    $("#agentEnvironmentVariables").addEventListener("click", (event) => {
      const button = event.target.closest("[data-remove-environment-variable]");
      if (button?.dataset.removeEnvironmentVariable) removeAgentEnvironmentVariable(button.dataset.removeEnvironmentVariable).catch((error) => handleError(error));
    });
    $("#agentEnvironmentResolverForm").addEventListener("submit", (event) => saveAgentEnvironmentResolver(event).catch((error) => handleError(error)));
    $("#clearEnvironmentResolver").addEventListener("click", () => clearAgentEnvironmentResolver().catch((error) => handleError(error)));
    $("#clearEnvironmentScope").addEventListener("click", () => clearAgentEnvironmentScope().catch((error) => handleError(error)));
    $("#testTraexEnvironment").addEventListener("click", () => testAgentEnvironment("traex").catch((error) => handleError(error)));
    $("#testClaudeEnvironment").addEventListener("click", () => testAgentEnvironment("claude").catch((error) => handleError(error)));
    $("#testCodexEnvironment").addEventListener("click", () => testAgentEnvironment("codex").catch((error) => handleError(error)));
    $("#addKnowledgeForm").addEventListener("submit", (event) => addKnowledge(event).catch((error) => handleError(error)));
    $("#addKnowledgeFileForm").addEventListener("submit", (event) => addKnowledgeFile(event).catch((error) => handleError(error)));
    $("#addKnowledgeFile").addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      $("#addKnowledgeFileName").textContent = file ? `${file.name} · ${formatBytes(file.size)}` : "选择文档、图片或 PDF";
    });
    $("#toggleLark").addEventListener("click", () => toggleLark().catch((error) => handleError(error)));
    $("#wakeWorker").addEventListener("click", () => wakeWorker().catch((error) => handleError(error)));
    $("#deleteSourceForm").addEventListener("submit", (event) => previewSourceDelete(event).catch((error) => handleError(error)));
    $("#exportDownload").addEventListener("click", downloadExport);
    $("#exportClipboard").addEventListener("click", generateClipboardExport);
    $("#copyExportText").addEventListener("click", copyExportText);
    $("#importPreviewButton").addEventListener("click", previewImport);
    $("#importClearButton").addEventListener("click", clearImport);
    $("#importPackageFile").addEventListener("change", (event) => setImportFile(event.target.files?.[0] || null));
    $("#importPackageText").addEventListener("input", () => {
      if ($("#importPackageText").value.trim()) {
        state.importFile = null;
        $("#importPackageFile").value = "";
        $("#importFileName").textContent = "点击选择，或把文件拖到这里";
      }
      resetImportPlan();
    });
    const drop = $(".package-drop");
    ["dragenter", "dragover"].forEach((name) => drop.addEventListener(name, (event) => {
      event.preventDefault();
      drop.classList.add("dragging");
    }));
    ["dragleave", "drop"].forEach((name) => drop.addEventListener(name, (event) => {
      event.preventDefault();
      drop.classList.remove("dragging");
    }));
    drop.addEventListener("drop", (event) => setImportFile(event.dataTransfer?.files?.[0] || null));
    $("#timelineLoadMore").addEventListener("click", async () => {
      if (!state.timelineHasMore || state.timelineLoading) return;
      try {
        await loadTimeline(true);
      } catch (error) {
        handleError(error);
      }
    });
    $("#timelineFilterForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await applyTimelineFilter();
      } catch (error) {
        handleError(error);
      }
    });
    $("#timelineWaiting").addEventListener("click", () => {
      const current = state.timelineFilter;
      loadTimeline(false, { ...current, waiting: !current.waiting }).catch(handleError);
    });
    $("#timelineClear").addEventListener("click", () => selectTimelinePreset("all", true).catch(handleError));
    $$("[data-timeline-days]").forEach((button) => button.addEventListener("click", () => selectTimelinePreset(button.dataset.timelineDays).catch((error) => handleError(error))));
    $("#mapReset").addEventListener("click", () => loadGraph().catch(handleError));
    $("#mapZoomIn").addEventListener("click", () => state.graphController?.zoom(1.18));
    $("#mapZoomOut").addEventListener("click", () => state.graphController?.zoom(0.85));
    $("#drawerClose").addEventListener("click", closeDetail);
    $("#drawerBackdrop").addEventListener("click", closeDetail);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeDetail();
        closeWorkspaceMenu();
      }
      if ($("#detailDrawer").inert && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        (state.activeView === "home" ? $("#heroSearchInput") : state.activeView === "search" ? $("#searchViewInput") : $("#globalSearchInput")).focus();
      }
    });
    const openEvidence = (button) => {
      const { sourceId, evidenceStart, position } = button.dataset;
      if (sourceId) void openSource(sourceId, button, Number(evidenceStart || 0), "", position);
    };
    document.addEventListener("click", (event) => {
      const eventTarget = event.target instanceof Element ? event.target : null;
      if (eventTarget && !eventTarget.closest(".workspace-select-shell")) closeWorkspaceMenu();
      const source = eventTarget?.closest("[data-source-id]");
      if (source?.dataset.sourceId) {
        openEvidence(source);
        return;
      }
      const deletion = eventTarget?.closest("[data-prepare-delete]");
      if (deletion?.dataset.prepareDelete) {
        closeDetail();
        showView("manage").then(() => {
          $("#deleteSourceId").value = deletion.dataset.prepareDelete;
          return previewSourceDelete(null);
        }).catch((error) => handleError(error));
        return;
      }
      const target = eventTarget?.closest("[data-slug]");
      if (target?.dataset.slug) void openDetail(target.dataset.slug, target);
    });
    document.addEventListener("keydown", (event) => {
      const eventTarget = event.target instanceof Element ? event.target : null;
      const source = eventTarget?.closest("[data-source-id]");
      if (source && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        openEvidence(source);
        return;
      }
      const target = eventTarget?.closest("[data-slug]");
      if (target && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        if (target.dataset.slug) void openDetail(target.dataset.slug, target);
      }
    });
    $("#libraryFilters").addEventListener("click", async (event) => {
      const chip = event.target.closest(".filter-chip");
      if (!chip || state.pagesLoading) return;
      $$(".filter-chip").forEach((item) => item.classList.toggle("active", item === chip));
      state.pageType = chip.dataset.type || "";
      await loadPages(false);
    });
    $("#libraryLoadMore").addEventListener("click", () => loadPages(true).catch((error) => handleError(error)));
  }
  async function boot() {
    bindEvents();
    setupTimelineAutoLoad();
    setupLibraryAutoLoad();
    setTimeout(loadUpdateNotice, 3e3);
    setInterval(() => {
      if (!document.hidden) loadUpdateNotice();
    }, 6e4);
    lockInputs();
    await refreshWorkspace();
  }
  boot();
})();
