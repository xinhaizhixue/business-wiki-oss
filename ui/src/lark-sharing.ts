import { deliveryText, type Delivery } from "./lark-progress";
import { LARK_APP_ACCESS_GUIDE, LARK_SHARE_KINDS, larkApplicationUsageLink, trustedLarkAuthorizationUrl, larkSharingPrefill, parseLarkSharingIntent, type LarkSharingIntent } from "../../runtime/src/lark-sharing-intent.js";

interface SharingMember {
  account_id: string;
  name: string;
  sharing: Record<string, boolean>;
  connected: boolean;
  paused: boolean;
  updated_at: string;
  changes?: Array<{ action: string; revision: number; at: string; sharing: Record<string,boolean> }>;
}

const categories = LARK_SHARE_KINDS;
const labels: Record<string, string> = { "im.p2p": "私聊", "docs.opened": "文档", "im.group": "群聊", "vc.ended": "会议" };
const params = new URLSearchParams(window.location.search);
const workspace = params.get("workspace") ?? "";
const initialAccountMode = params.get("mode") === "initial";
const receiptParams = new URLSearchParams(window.location.hash.slice(1));
const onboardingReceipt = receiptParams.get("onboarding") ?? "";
let applicationBrand = "", brandLabel = "飞书 / Lark", inlineBrand = "飞书 / Lark ";
let csrf = "", member: SharingMember | null = null, polling = false;
let onboardingIntent: LarkSharingIntent = {}, onboardingApplied = false, invalidIntent = false;
let pollingGeneration = 0, lastAuthorizationPurpose: "connect" | "manage" = "connect";
let activePollRequest: Promise<Record<string, unknown>> | null = null, restartingAuthorization = false, beginningAuthorization = false;
const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const message = (text: string, error = false): void => { const node = element("sharingMessage"); node.textContent = text; node.classList.toggle("error", error); };
function path(name: string): string { return `${initialAccountMode ? "/api/manage/lark-initial" : "/api/lark"}/${name}?workspace=${encodeURIComponent(workspace)}`; }
async function request(name: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await fetch(path(name), body ? { method: "POST", headers: { "Content-Type": "application/json", "X-Business-Wiki-OSS-CSRF": csrf }, body: JSON.stringify(body), credentials: "same-origin", cache: "no-store" } : { credentials: "same-origin", cache: "no-store" });
  const payload = await result.json() as Record<string, unknown>;
  if (!result.ok) throw new Error(initialAccountMode && result.status === 401 ? "请从已登录的 Wiki 管理页面打开初始账号管理。此入口不会使用其他聊天用户的身份。" : String(payload.error ?? "请求未完成，请重试"));
  return payload;
}
function selection(): Record<string, boolean> {
  return Object.fromEntries(categories.map(kind => [kind, (document.querySelector(`input[name="${kind}"]`) as HTMLInputElement).checked]));
}
function render(account: SharingMember | null): void {
  member = account;
  element<HTMLButtonElement>("sharingReportOnboarding").disabled = initialAccountMode || !account || !onboardingReceipt;
  element("sharingName").textContent = account?.name ?? (initialAccountMode ? "未找到初始授权账号" : `请用自己的${inlineBrand}账号核实身份`);
  element("sharingConnection").textContent = !account ? initialAccountMode ? "尚未读取" : "尚未验证" : !account.connected ? "已解除接入" : account.paused ? "已暂停" : "已接入";
  element("sharingUpdated").textContent = account?.updated_at ? `设置更新于 ${new Date(account.updated_at).toLocaleString("zh-CN")}` : initialAccountMode && account ? "沿用现有采集设置" : "暂无记录";
  element<HTMLButtonElement>("sharingSave").disabled = !account?.connected;
  element<HTMLButtonElement>("sharingPause").disabled = initialAccountMode ? !account : !account?.connected;
  element<HTMLButtonElement>("sharingDisconnect").disabled = !account?.connected;
  element("sharingPause").textContent = initialAccountMode && account && !account.connected ? "恢复接入" : account?.paused ? "恢复采集" : "暂停采集";
  element("sharingConnect").textContent = account?.connected ? "重新核验授权" : "连接并授权";
  if (account) for (const kind of categories) (document.querySelector(`input[name="${kind}"]`) as HTMLInputElement).checked = Boolean(account.sharing[kind]);
}
async function refresh(): Promise<void> {
  if (restartingAuthorization) return;
  const meta = await request("meta"); csrf = String(meta.csrf_token ?? "");
  element("sharingWorkspace").textContent = `共享到：${String(meta.workspace ?? "当前知识库")}`;
  element("sharingNotice").textContent = String(meta.notice ?? "");
  const usagePanel = element("sharingApplicationAccess"), usageLink = element<HTMLAnchorElement>("sharingApplicationUseLink");
  usagePanel.hidden = true;
  applicationBrand = String(meta.application_brand ?? "");
  brandLabel = applicationBrand === "lark" ? "Lark" : applicationBrand === "feishu" ? "飞书" : "飞书 / Lark";
  inlineBrand = applicationBrand === "lark" ? " Lark " : applicationBrand === "feishu" ? "飞书" : "飞书 / Lark ";
  if (!initialAccountMode) {
    element("sharingTitle").textContent = `我的${inlineBrand}共享`;
    document.title = `我的${inlineBrand}共享 · Business Wiki`;
    element("sharingAuthorizationTitle").textContent = `完成${inlineBrand}本人授权`;
    element("sharingAuthorizationLink").textContent = `打开${inlineBrand}授权页 ↗`;
    element("sharingApplicationAccessTitle").textContent = `${brandLabel} 提示没有应用使用权限时`;
    const appId = String(meta.application_id ?? "");
    if (meta.application_usage_entry_status === "available") {
      const expected = larkApplicationUsageLink(appId, applicationBrand);
      if (expected && meta.application_usage_entry_url === expected) {
        usageLink.href = expected;
        usageLink.textContent = "打开应用／申请使用 ↗";
        element("sharingApplicationAccessDetail").textContent = "按官方应用入口中的提示申请使用。没有申请按钮时，请联系管理员核对应用可用范围。";
        usagePanel.hidden = false;
      }
    } else if (applicationBrand === "lark" && meta.application_usage_entry_status === "guidance"
      && meta.application_usage_guide_url === LARK_APP_ACCESS_GUIDE && /^cli_[A-Za-z0-9_-]+$/.test(appId)) {
      usageLink.href = LARK_APP_ACCESS_GUIDE;
      usageLink.textContent = "查看 Lark 官方申请步骤 ↗";
      element("sharingApplicationAccessDetail").textContent =
        `在 Lark App Directory 找到对应应用，选择 Request Access。没有申请按钮或使用自建应用时，请联系管理员核对应用 ${appId} 的可用范围。`;
      usagePanel.hidden = false;
    }
  }
  element<HTMLButtonElement>("sharingConnect").disabled = initialAccountMode || !meta.configured;
  element<HTMLButtonElement>("sharingSignIn").disabled = initialAccountMode || !meta.configured;
  if (!initialAccountMode && !meta.configured) {
    const reasons: Record<string, string> = {
      "native-cli-unavailable": "找不到 lark-cli，请让知识库管理员检查服务进程的 PATH 和 CLI 安装。",
      "shared-agent": "请让管理员在可信终端启动 Wiki 管理页。共享会话无法读取宿主账号。",
      "invalid-native-config": "原生应用配置或权限已变化，请让管理员核对当前 profile、品牌、应用和配置文件权限。",
    };
    message(reasons[String(meta.provider_error)] ?? "宿主机的原生 Lark CLI 尚未配置，请让管理员运行 lark-cli config show 核对当前应用。无需在 Wiki 重复绑定应用。", true);
  }
  const value = await request("me"); render(value.signed_in ? value.account as unknown as SharingMember : null);
  if (initialAccountMode && member && value.registered === false) {
    element("sharingUpdated").textContent = "沿用现有采集设置";
    element("sharingConnection").textContent = "沿用已有授权";
  }
  const authorization = value.authorization as { verified?: boolean; status?: string; needs_additional_authorization?: boolean; missing_scopes?: string[]; missing_scopes_by_category?: Record<string, string[]> } | undefined;
  if (initialAccountMode) {
    element("sharingAccountDetail").textContent = !member ? "没有可管理的初始账号记录。本页只使用宿主机已有授权，不会发起新的个人登录。" : authorization?.verified ? (authorization.needs_additional_authorization ? "沿用已有授权。部分所选类别的原生权限可能不足；修改共享范围不会自动申请新权限。" : "沿用已有授权，可在此管理初始采集账号的四类共享范围，无需重新授权。") : "初始账号和共享设置已保留。现有原生授权暂不可用，仍可关闭类别或暂停采集；本页不会发起重新授权。";
  } else if (member) element("sharingAccountDetail").textContent = authorization?.verified ? (authorization.needs_additional_authorization ? "本人身份已核实。所选范围可能需要补充原生权限，可点击重新核验授权。" : "本人身份与原生授权已核实。你可以管理自己的共享设置。") : "Wiki 接入记录已保留，原生授权暂不可用；可暂停采集或重新核验授权。";
  const missing = authorization?.missing_scopes ?? [];
  element("sharingScopeDetails").hidden = !member || !missing.length;
  element("sharingMissingScopes").textContent = missing.length
    ? `请先向管理员确认应用已获批这些权限，再由本人按需授权。待核对的权限包括 ${missing.join("、")}。` : "";
  if (member && value.collection_enabled === false) message("此知识库的总采集开关已关闭。个人设置已保留，管理员启用后按你的选择采集。");
  let pendingAuthorization = polling;
  if (!initialAccountMode && !member && !polling) {
    const pending = await request("pending");
    if (pending.request_id && pending.status !== "failed") {
      pendingAuthorization = true;
      if (pending.authorization_url) element<HTMLAnchorElement>("sharingAuthorizationLink").href = trustedLarkAuthorizationUrl(String(pending.authorization_url), applicationBrand);
      if (pending.purpose === "manage" || pending.purpose === "connect") lastAuthorizationPurpose = pending.purpose;
      if (pending.purpose === "connect" && pending.sharing && !onboardingApplied) {
        for (const kind of categories) (document.querySelector(`input[name="${kind}"]`) as HTMLInputElement).checked = (pending.sharing as Record<string, unknown>)[kind] === true;
      }
      const qr = element<HTMLImageElement>("sharingAuthorizationQr"); qr.hidden = pending.qr_available !== true;
      if (pending.qr_available === true) qr.src = `${path("qr")}&request_id=${encodeURIComponent(String(pending.request_id))}`;
      startPolling(String(pending.request_id), String(pending.expires_at));
    }
  }
  if (!initialAccountMode && !onboardingApplied && meta.configured) {
    const prefill = larkSharingPrefill(onboardingIntent, Boolean(member), pendingAuthorization);
    if (prefill) {
      for (const kind of categories) (document.querySelector(`input[name="${kind}"]`) as HTMLInputElement).checked = prefill[kind];
      message("已带入你在聊天中选择的类别。请核对后自行确认并授权；也可以关闭页面跳过，不影响原任务。");
    } else if (member && onboardingIntent.selection) {
      message("已显示你现有的共享设置，聊天链接中的选择没有覆盖这些设置。需要变更时请在本页确认保存。");
    } else if (onboardingIntent.action === "manage" && !member && !pendingAuthorization) {
      message("请点击“管理已有授权”核实本人，再查看或修改自己的设置。原任务不受影响。");
    }
    onboardingApplied = true;
  }
  const health = value.collection as { streams?: Array<Record<string, unknown>> } | undefined;
  const root = element("sharingCollection"); root.replaceChildren();
  if (!member) { root.textContent = initialAccountMode ? "读取到初始账号后可查看原有采集状态。" : "验证本人后可查看自己的采集状态。"; return; }
  if (!health?.streams?.length) root.textContent = "还没有可核对的采集记录。";
  for (const stream of health?.streams ?? []) {
    const row = document.createElement("article"), name = document.createElement("span"), status = document.createElement("span");
    name.textContent = labels[String(stream.stream)] ?? String(stream.stream);
    const kind = ({ "im.p2p": "private-chat", "docs.opened": "documents", "im.group": "group-chat", "vc.ended": "meetings" } as Record<string, string>)[String(stream.stream)];
    status.textContent = !member.connected ? "已断开" : value.collection_enabled === false ? "总开关已关" :
      member.paused ? "已暂停" : !member.sharing[kind] ? "未选择" : !authorization?.verified ? "待核对授权" :
      authorization.missing_scopes_by_category?.[kind]?.length ? "待补充此类别的原生权限" :
      stream.error === "permission" ? "请核对应用权限和原文访问范围" : stream.error === "policy-changed" ? "范围已变更，等待按新设置继续" : stream.error ? "上次采集失败，已保留进度" :
      stream.last_success_at ? `上次采集成功 ${new Date(String(stream.last_success_at)).toLocaleString("zh-CN")}` : "等待首次采集";
    const summary = document.createElement("small");
    summary.textContent = deliveryText(stream.delivery as Delivery | null);
    row.append(name, status, summary); root.append(row);
  }
  const info = document.createElement("p");
  info.className = "muted";
  info.textContent = "按每类的不同资料计数。原文入库后可以先搜到，整理并通过复核后才可能成为正式知识。暂停不删除历史资料。";
  root.append(info);
  if (member.changes?.length) {
    const history = document.createElement("details"), header = document.createElement("summary");
    header.textContent = "最近的共享设置记录";
    history.append(header);
    const actions: Record<string,string> = { adopt:"沿用初始账号", connect:"接入", reconnect:"重新接入", sharing:"调整范围", pause:"暂停", resume:"恢复", disconnect:"断开" };
    const names: Record<string,string> = { documents:"文档", meetings:"会议", "group-chat":"群聊", "private-chat":"私聊" };
    for (const change of member.changes.slice().reverse()) {
      const item = document.createElement("p");
      const kinds = categories.filter(kind => change.sharing[kind]).map(kind => names[kind]).join("、");
      item.textContent = `${new Date(change.at).toLocaleString("zh-CN")} · ${actions[change.action] || "设置有变"} · 所选范围 ${kinds || "无"}`;
      history.append(item);
    }
    root.append(history);
  }
}
async function begin(purpose: "connect" | "manage"): Promise<void> {
  if (initialAccountMode) throw new Error("初始账号管理沿用已有授权，不在此发起 OAuth。");
  if (invalidIntent) throw new Error("入口参数无效，请使用机器人重新提供的 Wiki 共享链接。");
  if (polling || restartingAuthorization || beginningAuthorization) return;
  if (purpose === "connect" && !element<HTMLInputElement>("sharingConfirm").checked) throw new Error("请先确认选中类别会形成全员可搜索的共享知识。");
  beginningAuthorization = true;
  try {
    lastAuthorizationPurpose = purpose;
    const shares = purpose === "connect" ? selection() : Object.fromEntries(categories.map(kind => [kind, false]));
    const value = await request("begin", { purpose, sharing: shares, confirm_shared: purpose === "connect", ...(onboardingReceipt ? { onboarding_receipt: onboardingReceipt } : {}) });
    const authorizationUrl = trustedLarkAuthorizationUrl(String(value.authorization_url ?? ""), applicationBrand);
    element<HTMLAnchorElement>("sharingAuthorizationLink").href = authorizationUrl;
    const qr = element<HTMLImageElement>("sharingAuthorizationQr"); qr.hidden = value.qr_available !== true;
    if (value.qr_available === true) qr.src = `${path("qr")}&request_id=${encodeURIComponent(String(value.request_id))}`;
    element("sharingAuthorization").hidden = false;
    element("sharingAuthorizationStatus").textContent = `等待你在${inlineBrand}页面完成授权…`;
    message("授权完成后，本页会自动核对身份。不会把 token 返回给其他成员或 Agent。");
    startPolling(String(value.request_id), String(value.expires_at));
  } finally { beginningAuthorization = false; }
}
function startPolling(requestId: string, expiresAt: string): void {
  polling = true;
  const generation = ++pollingGeneration;
  element("sharingAuthorization").hidden = false;
  const poll = async (): Promise<void> => {
    if (generation !== pollingGeneration) return;
    try {
      const inFlight = request("poll", { request_id: requestId });
      activePollRequest = inFlight;
      let progress: Record<string, unknown>;
      try { progress = await inFlight; }
      finally { if (activePollRequest === inFlight) activePollRequest = null; }
      if (generation !== pollingGeneration) return;
      if (progress.status === "ready") { polling = false; element("sharingAuthorization").hidden = true; await refresh(); message("本人身份已核实，可以管理自己的共享设置。"); return; }
      if (progress.status === "failed") throw new Error("授权未完成或账号不匹配，请重新发起；已有知识保留。");
      if (Date.parse(expiresAt) < Date.now()) throw new Error("授权链接已过期，请重新发起。");
      window.setTimeout(() => { void poll(); }, 1500);
    } catch (error) { if (generation !== pollingGeneration) return; polling = false; message(error instanceof Error ? error.message : "授权未完成", true); }
  };
  void poll();
}
async function update(action: string): Promise<void> {
  const desired = selection(), confirmed = element<HTMLInputElement>("sharingConfirm").checked;
  if (action === "sharing" && categories.some(kind => desired[kind] && !member?.sharing[kind]) && !confirmed) throw new Error("请先确认新增类别会形成全员可搜索的共享知识。");
  const value = await request("update", { action, ...(action === "sharing" ? { sharing: desired, confirm_shared: confirmed } : {}) });
  render(value.account as unknown as SharingMember); await refresh();
  message(action === "disconnect" ? "已解除 Wiki 接入，停止后续采集；已共享知识保留。" : "设置已保存，已有共享知识不变。");
}
function run(operation: () => Promise<void>): void { void operation().catch(error => message(error instanceof Error ? error.message : "操作未完成", true)); }
element("sharingConnect").addEventListener("click", () => run(() => begin("connect")));
element("sharingSignIn").addEventListener("click", () => run(() => begin("manage")));
element("sharingRefresh").addEventListener("click", () => run(refresh));
element("sharingReportOnboarding").addEventListener("click", () => run(async () => {
  if (initialAccountMode) throw new Error("初始账号管理不能作为聊天用户的本人授权回执。");
  await request("onboarding-confirm", { onboarding_receipt: onboardingReceipt });
  element("sharingOnboardingStatus").textContent = "已确认。Agent 可以查询本次邀请的接入状态；你的共享设置保持不变。";
}));
element("sharingForm").addEventListener("submit", event => { event.preventDefault(); run(() => update("sharing")); });
element("sharingPause").addEventListener("click", () => run(() => update(member?.paused || (initialAccountMode && member && !member.connected) ? "resume" : "pause")));
element("sharingDisconnect").addEventListener("click", () => run(() => update("disconnect")));
element("sharingRetryAuthorization").addEventListener("click", () => run(async () => {
  if (initialAccountMode) return;
  if (restartingAuthorization || beginningAuthorization) return;
  if (lastAuthorizationPurpose === "connect" && !element<HTMLInputElement>("sharingConfirm").checked) throw new Error("请先确认选中类别会形成全员可搜索的共享知识。");
  // The old device flow may have expired while application use was reviewed.
  // Drain its in-flight response before begin replaces the flow cookie, so an
  // older poll cannot later overwrite the new browser's management session.
  restartingAuthorization = true; pollingGeneration += 1; polling = false;
  try { await activePollRequest; } catch { /* A failed old poll does not block explicit retry. */ }
  finally { restartingAuthorization = false; }
  await begin(lastAuthorizationPurpose);
}));
try {
  if (params.getAll("mode").length > 1 || (params.has("mode") && !initialAccountMode)) throw new Error("invalid sharing mode");
  if (initialAccountMode && (onboardingReceipt || params.has("action") || params.has("share"))) throw new Error("initial-account management does not accept invitation intent");
  if (receiptParams.getAll("onboarding").length > 1 || (onboardingReceipt && !/^[a-f0-9]{64}$/.test(onboardingReceipt))) throw new Error("invalid onboarding receipt");
  element("sharingOnboarding").hidden = initialAccountMode || !onboardingReceipt;
  if (initialAccountMode) {
    document.title = "初始采集账号 · Business Wiki";
    element("sharingTitle").textContent = "管理初始采集账号";
    element("sharingIdentityTitle").textContent = "初始授权账号";
    element("sharingName").textContent = "正在读取初始账号…";
    element("sharingConnection").textContent = "等待读取";
    element("sharingAccountDetail").textContent = "使用 Wiki 宿主管理权限读取原有采集账号，不会发起新的个人登录。";
    element("sharingIntroduction").textContent = "沿用现有授权，管理后续共享范围";
    element("sharingIntroDetail").textContent = "本页由 Wiki 宿主管理权限保护，管理已经配置的初始采集账号。它不代表当前聊天用户的身份，也不会要求重新扫码或授权。修改仅影响后续采集，原有采集进度和知识保留。";
    for (const id of ["sharingSignIn", "sharingConnect", "sharingAuthorization", "sharingApplicationAccess", "sharingOnboarding"]) element(id).hidden = true;
  }
  onboardingIntent = parseLarkSharingIntent(params); lastAuthorizationPurpose = onboardingIntent.action === "manage" ? "manage" : "connect";
}
catch {
  invalidIntent = true;
  element<HTMLButtonElement>("sharingConnect").disabled = true;
  element<HTMLButtonElement>("sharingSignIn").disabled = true;
  element<HTMLButtonElement>("sharingRefresh").disabled = true;
  message(initialAccountMode ? "初始账号管理入口参数无效，请从 Wiki 管理页面重新打开。" : "入口中的操作或共享类别无效，请使用机器人重新提供的 Wiki 共享链接；原任务不受影响。", true);
}
if (!invalidIntent) run(refresh);

export {};
