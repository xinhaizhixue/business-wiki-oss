/** Browser-safe intent only: these values never grant consent or select an identity. */
export const LARK_SHARE_KINDS = ["private-chat", "documents", "group-chat", "meetings"] as const;
export type LarkShareKind = (typeof LARK_SHARE_KINDS)[number];
export type LarkSharingSelection = Record<LarkShareKind, boolean>;
export type LarkSharingPageAction = "connect" | "manage";
export interface LarkSharingIntent {
  action?: LarkSharingPageAction;
  selection?: LarkSharingSelection;
}

/** Official app entry; its native page decides whether usage can be requested. */
export function larkApplicationUsageLink(appId: string, brand: string): string | undefined {
  if (!/^cli_[A-Za-z0-9_-]+$/.test(appId)) throw new Error("invalid Lark application identifier");
  // Only the documented Feishu protocol is verified here. Do not send Lark
  // international users to a guessed domain or infer a provider from a chat app.
  if (brand !== "feishu") return undefined;
  const url = new URL("https://applink.feishu.cn/client/bot/open");
  url.searchParams.set("appId", appId);
  return url.toString();
}

/** A guide cannot confer app access. It deliberately has no tenant, token or appId parameter. */
export const LARK_APP_ACCESS_GUIDE = "https://www.larksuite.com/hc/en-US/articles/360048488051-install-and-use-apps";

/** Accept only the URL returned by the native device flow for the selected brand. */
export function trustedLarkAuthorizationUrl(raw: string, brand: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("invalid Lark authorization URL"); }
  const suffixes = brand === "lark" ? ["larksuite.com"] : ["feishu.cn", "larkoffice.com"];
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !suffixes.some(suffix => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`))) {
    throw new Error("Lark authorization URL does not match the native application brand");
  }
  return raw;
}

export function parseLarkShareList(raw: string | null | undefined): LarkSharingSelection | undefined {
  if (raw === null || raw === undefined) return undefined;
  const selected = raw === "none" ? [] : raw.split(",");
  if (selected.some(kind => !LARK_SHARE_KINDS.includes(kind as LarkShareKind)) || new Set(selected).size !== selected.length) {
    throw new Error("select each known Lark sharing category at most once, or none");
  }
  return Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, selected.includes(kind)])) as LarkSharingSelection;
}

export function parseLarkSharingIntent(params: URLSearchParams): LarkSharingIntent {
  if (params.getAll("action").length > 1 || params.getAll("share").length > 1) throw new Error("duplicate Lark sharing action or selection");
  const action = params.get("action");
  if (action !== null && action !== "connect" && action !== "manage") throw new Error("unknown Lark sharing action");
  const selection = parseLarkShareList(params.get("share"));
  if (selection && action !== "connect") throw new Error("sharing selections require the connect action");
  return { ...(action ? { action: action as LarkSharingPageAction } : {}), ...(selection ? { selection } : {}) };
}

export function larkSharingManagementLink(base: string, instance: string, action: LarkSharingPageAction, selection?: LarkSharingSelection): string {
  const link = new URL(base);
  if (!["http:", "https:"].includes(link.protocol) || link.username || link.password) throw new Error("invalid native Wiki UI address");
  link.pathname = `${link.pathname.replace(/\/?$/, "/")}lark-sharing.html`;
  // A configured owner URL may contain an administration token or other private
  // parameters. Only explicitly constructed, non-sensitive values cross to chat.
  link.search = "";
  link.hash = "";
  link.searchParams.set("workspace", instance);
  link.searchParams.set("action", action);
  if (selection) link.searchParams.set("share", LARK_SHARE_KINDS.filter(kind => selection[kind]).join(",") || "none");
  return link.toString();
}

export function larkSharingPrefill(intent: LarkSharingIntent, signedIn: boolean, pendingAuthorization: boolean): LarkSharingSelection | undefined {
  // Existing account policy and an in-flight request always outrank URL hints.
  return !signedIn && !pendingAuthorization && intent.action === "connect" ? intent.selection : undefined;
}
