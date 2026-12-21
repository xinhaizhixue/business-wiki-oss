import { larkSharingManagementLink, type LarkSharingSelection } from "./lark-sharing-intent.js";

export const ONBOARDING_SCHEMA = "business-wiki-oss.lark-onboarding.v1";
export const ONBOARDING_OPTIONAL = {
  schema: ONBOARDING_SCHEMA, optional: true, required_for_mr: false,
  chat_identity_verified: false, credentials_returned: false,
};

/** Any CLI-capable Agent can use this protocol. No host credentials or Agent SDK. */
export async function requestLarkOnboarding(options: {
  base?: string | undefined; instance: string; action: "offer" | "status" | "skip";
  receipt?: string | undefined; selection?: LarkSharingSelection | undefined; explicit?: boolean;
}): Promise<Record<string, unknown>> {
  if (options.receipt !== undefined && !/^[a-f0-9]{64}$/.test(options.receipt)) throw new Error("invalid onboarding receipt");
  if (options.action !== "offer" && !options.receipt) throw new Error("onboarding status and skip require --receipt from offer");
  const unavailable = (reason: string): Record<string, unknown> => ({ ...ONBOARDING_OPTIONAL, status: "unavailable", reason, should_notify: false, enrollment_verified: false, next_step: "Wiki 接入暂不可用；继续原任务，不反复重试或改用宿主机身份。" });
  if (!options.base) return unavailable("ui_address_missing");
  let managementUrl: URL;
  try { managementUrl = new URL(larkSharingManagementLink(options.base, options.instance, "connect", options.selection)); }
  catch { return unavailable("ui_address_invalid"); }
  const endpoint = new URL(managementUrl);
  endpoint.pathname = endpoint.pathname.replace(/lark-sharing\.html$/, `api/lark/onboarding/${options.action}`);
  endpoint.searchParams.delete("action"); endpoint.searchParams.delete("share");
  try {
    const response = await fetch(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
      headers: { "Content-Type": "application/json", "X-Business-Wiki-OSS-Onboarding": "1" },
      body: JSON.stringify(options.receipt ? { receipt: options.receipt } : {}),
    });
    if (!response.ok) return unavailable(response.status === 429 ? "rate_limited" : "service_unavailable");
    const reader = response.body?.getReader();
    if (!reader) return unavailable("invalid_response");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.byteLength;
        if (size > 16_384) { await reader.cancel(); return unavailable("invalid_response"); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)) return unavailable("invalid_response");
    if (value.schema !== ONBOARDING_SCHEMA || typeof value.status !== "string" || !["invited", "skipped", "connected", "paused", "disconnected", "empty_selection", "expired", "unavailable", "collection_disabled"].includes(value.status)) return unavailable("invalid_response");
    const enrolled = ["connected", "paused", "disconnected", "empty_selection"].includes(value.status);
    if (value.enrollment_verified !== enrolled || typeof value.collection_enabled !== "boolean") return unavailable("invalid_response");
    if (value.expires_at !== undefined && (typeof value.expires_at !== "string" || !Number.isFinite(Date.parse(value.expires_at)))) return unavailable("invalid_response");
    if (value.receipt !== undefined && (typeof value.receipt !== "string" || !/^[a-f0-9]{64}$/.test(value.receipt) || (options.receipt && value.receipt !== options.receipt))) return unavailable("invalid_response");
    if (value.created === true && (!value.receipt || options.receipt || value.status !== "invited")) return unavailable("invalid_response");
    const kinds = ["private-chat", "documents", "group-chat", "meetings"];
    if (value.sharing !== undefined && (!value.sharing || typeof value.sharing !== "object" || Array.isArray(value.sharing) || kinds.some(kind => typeof (value.sharing as Record<string, unknown>)[kind] !== "boolean") || Object.keys(value.sharing).some(kind => !kinds.includes(kind)))) return unavailable("invalid_response");
    if (["connected", "paused", "empty_selection"].includes(value.status) && value.sharing === undefined) return unavailable("invalid_response");
    // Project only this public protocol. Never forward arbitrary server/native output.
    const result: Record<string, unknown> = { ...ONBOARDING_OPTIONAL, status: value.status, should_notify: false, enrollment_verified: value.enrollment_verified === true, collection_enabled: value.collection_enabled === true };
    if (typeof value.expires_at === "string") result.expires_at = value.expires_at;
    if (value.sharing && typeof value.sharing === "object") {
      const shares = value.sharing as Record<string, unknown>;
      result.sharing = Object.fromEntries(["private-chat", "documents", "group-chat", "meetings"].map(kind => [kind, shares[kind] === true]));
    }
    const receipt = typeof value.receipt === "string" && /^[a-f0-9]{64}$/.test(value.receipt) ? value.receipt : options.receipt;
    if (receipt) result.receipt = receipt;
    if (options.action === "offer" && receipt && !["expired", "unavailable", "collection_disabled"].includes(value.status)) {
      result.should_notify = value.created === true || options.explicit === true;
      managementUrl.hash = new URLSearchParams({ onboarding: receipt }).toString();
      if (["connected", "paused", "disconnected", "empty_selection"].includes(value.status)) {
        managementUrl.searchParams.set("action", "manage"); managementUrl.searchParams.delete("share");
      }
      result.management_url = managementUrl.toString();
    }
    result.next_step = result.should_notify ? "提供可选的四类共享入口；由本人在页面确认。保留本次请求人的回执，后续查询状态，不将邀请当作已授权。" : "继续原任务。复用本次请求人的回执；等待、已接入、暂停、解除或跳过时不要重复邀请。";
    return result;
  } catch { return unavailable("service_unreachable"); }
}
