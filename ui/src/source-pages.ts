import { messageFor, Superseded } from "./workspace-session";

export interface CitationPosition {
  cursor: string;
  slug: string;
}

interface SourcePage {
  slug: string;
  title: string;
  role: "claim" | "applicability";
}

interface CitationPanel {
  sourceId: string;
  generation: string;
  search: string;
  read(path: string): Promise<Record<string, unknown>>;
  cancel(): void;
  open(button: HTMLButtonElement, position: CitationPosition): void;
}

function control(label: string, click: (target: HTMLButtonElement) => void, style = "outline-button") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = style;
  button.textContent = label;
  button.addEventListener("click", () => click(button));
  return button;
}

/** This is a read of the exact original, not a second keyword search. Keep
 * the submitted filters even if the search form has since been edited. */
export function bindSourcePages(root: HTMLElement, panel: CitationPanel, restore?: CitationPosition) {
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
  const initial = toggle.textContent!;
  toggle.setAttribute("aria-expanded", "false");
  const list = document.createElement("div");
  list.id = "sourceCitations";
  toggle.setAttribute("aria-controls", list.id);
  list.hidden = true;
  section.append(toggle, list);
  source.before(section);

  async function load(cursor: string, focus = "") {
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
      if (typeof total !== "number" || typeof offset !== "number" || !Array.isArray(pages) ||
          !Number.isSafeInteger(total) || !Number.isSafeInteger(offset) || offset < 0 || total < offset ||
          pages.length !== Math.min(total - offset, Number(params.get("limit"))) ||
          (offset > 0 ? !previous || typeof previous !== "string" : previous !== null) ||
          (offset + pages.length < total ? !next || typeof next !== "string" : next !== null) ||
          pages.some(p => !p || typeof p.title !== "string" || typeof p.slug !== "string" ||
            (p.role !== "claim" && p.role !== "applicability")))
        throw new Error("没有收到完整的引用列表。");
      const scope = scoped ? "当前筛选范围内" : "本库中";
      const end = offset + pages.length;
      const range = pages.length === 1 ? String(end) : (offset + 1) + " 至 " + end;
      info.textContent = total
        ? scope + "共 " + total + " 页" + (pages.length === total ? "" : "，显示第 " + range + " 页") + "。请打开详情核实适用条件。"
        : scope + "未找到引用这份资料的结论或适用条件。";
      let target: HTMLElement | undefined;
      for (const page of pages as SourcePage[]) {
        const row = control(page.title || page.slug, sender => panel.open(sender, { cursor, slug: page.slug }), "reference-link");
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
