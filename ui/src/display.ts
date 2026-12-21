export function esc(value: unknown) {
  const substitutions: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (key) => substitutions[key] ?? "");
}
export function dateLabel(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "暂无记录";
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
export function toolLabel(value?: string | null) {
  return (
    ({ traex: "TraeX", codex: "Codex", claude: "Claude Code", auto: "自动选择" } as Record<string, string>)[value ?? ""] ??
    "暂无记录"
  );
}
export function count(value?: number | null) {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : Number(value).toLocaleString("zh-CN");
}

export function safeExternalHref(value: unknown) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

// Read the original string once. Substituting temporary markers into generated
// HTML can mistake literal text for a marker or interpret "$&" in source code.
export function renderInline(value: unknown): string {
  const text = String(value ?? "");
  const inline = /`([^`\n]+)`|\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]+)/gi;
  const pieces: string[] = [];
  let offset = 0;
  for (const match of text.matchAll(inline)) {
    const [whole, code, label, target, plain] = match;
    pieces.push(esc(text.slice(offset, match.index)));
    offset = match.index + whole.length;
    if (code !== undefined) {
      pieces.push(`<code>${esc(code)}</code>`);
      continue;
    }
    const raw = target ?? plain;
    let end = raw.length;
    if (plain) while (end && ".,;!?，。；！？".includes(raw[end - 1])) end--;
    const address = raw.slice(0, end);
    const href = safeExternalHref(address);
    const caption = label ?? address;
    pieces.push(href
      ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(caption)}</a>`
      : esc(target ? `${caption} (${address})` : address));
    pieces.push(esc(raw.slice(end)));
  }
  pieces.push(esc(text.slice(offset)));
  return pieces.join("");
}
