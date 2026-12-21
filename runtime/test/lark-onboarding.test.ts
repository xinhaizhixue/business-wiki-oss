import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { buildSync } from "esbuild";
import { initializeWorkspace } from "../src/bootstrap.js";
import { LARK_SHARE_KINDS, larkApplicationUsageLink, parseLarkSharingIntent, trustedLarkAuthorizationUrl } from "../src/lark-sharing-intent.js";

const selection = (kinds: string[]): Record<string, boolean> => Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, kinds.includes(kind)]));

test("shared Bot onboarding preserves explicit choices without starting auth or reading the native provider", () => {
  const directory = mkdtempSync(join(tmpdir(), "wiki-onboarding-cli-")), workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const savedMachine = process.env.BUSINESS_WIKI_OSS_MACHINE_HOME;
  process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(directory, "machine");
  try {
    initializeWorkspace(workspace, { rootsMode: "none", agentProvider: "codex" });
    const call = (args: string[], base = "https://wiki.example.test/tools/?t=owner-secret&claim=private&workspace=wrong#private", inBot = true) => spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "--brain-home", join(workspace, ".business-wiki-oss"), "lark", ...args], {
      encoding: "utf8", env: { ...process.env, BUSINESS_WIKI_OSS_SHARED_SESSION_ID: inBot ? "fixture-chat" : "", BUSINESS_WIKI_OSS_SHARED_LARK_APP_ID: "", BUSINESS_WIKI_OSS_UI_URL: base, BUSINESS_WIKI_OSS_NO_UPDATE_CHECK: "1" },
    });
    const result = call(["connect", "--share", "documents,group-chat"]);
    assert.equal(result.status, 0, result.stderr);
    const receipt = JSON.parse(result.stdout), url = new URL(receipt.management_url);
    assert.deepEqual(receipt.requested_sharing, selection(["documents", "group-chat"]));
    assert.equal(receipt.status, "verify_in_browser");
    assert.equal(receipt.schema, "business-wiki-oss.lark-invitation.v1");
    assert.equal(receipt.optional, true);
    assert.equal(receipt.required_for_mr, false);
    assert.equal(receipt.authorization_started, false);
    assert.equal(receipt.enrollment_verified, false);
    assert.equal(url.pathname, "/tools/lark-sharing.html");
    assert.deepEqual([...url.searchParams.keys()].sort(), ["action", "share", "workspace"]);
    assert.equal(url.searchParams.get("share"), "documents,group-chat");
    assert.equal(url.searchParams.get("action"), "connect");
    assert.notEqual(url.searchParams.get("workspace"), "wrong");
    assert.equal(url.hash, "");
    assert(!result.stdout.includes("owner-secret")); assert.equal(url.searchParams.has("claim"), false);

    const guidance = JSON.parse(call(["connect"]).stdout);
    assert.deepEqual(guidance.categories, LARK_SHARE_KINDS);
    assert.equal(new URL(guidance.management_url).searchParams.has("share"), false);

    const skippedResult = call(["connect", "--share", "none"], "");
    assert.equal(skippedResult.status, 0, skippedResult.stderr);
    const skipped = JSON.parse(skippedResult.stdout);
    assert.equal(skipped.status, "skipped"); assert.equal(skipped.authorization_started, false);
    assert.equal(skipped.existing_sharing_unchanged, true); assert.equal(skipped.management_url, undefined);

    const manage = JSON.parse(call(["status"]).stdout);
    assert.equal(new URL(manage.management_url).searchParams.get("action"), "manage");
    assert.equal(new URL(manage.management_url).searchParams.has("share"), false);

    for (const inBot of [true, false]) {
      const invitationResult = call(["invite", "--share", "documents"], "https://wiki.example.test/", inBot);
      assert.equal(invitationResult.status, 0, invitationResult.stderr);
      const invitation = JSON.parse(invitationResult.stdout);
      assert.equal(invitation.schema, "business-wiki-oss.lark-invitation.v1");
      assert.equal(invitation.authorization_started, false); assert.equal(invitation.required_for_mr, false);
      assert.equal(new URL(invitation.management_url).searchParams.get("share"), "documents");
      assert.deepEqual(JSON.parse(call(["invite"], "https://wiki.example.test/", inBot).stdout).categories, LARK_SHARE_KINDS);
      assert.equal(JSON.parse(call(["invite", "--share", "none"], "", inBot).stdout).status, "skipped");
      assert.notEqual(call(["invite"], "", inBot).status, 0, "an unavailable UI must not silently initiate host authorization");
      assert.notEqual(call(["invite", "--share", "unknown"], "https://wiki.example.test/", inBot).status, 0);
      const manageInvitation = JSON.parse(call(["invite", "--action", "manage"], "https://wiki.example.test/", inBot).stdout);
      assert.equal(manageInvitation.page_action, "manage");
      assert.equal(new URL(manageInvitation.management_url).searchParams.get("action"), "manage");
      assert.equal(new URL(manageInvitation.management_url).searchParams.has("share"), false);
      for (const args of [["invite", "--action", "unknown"], ["invite", "--action", "manage", "--share", "documents"], ["invite", "--action"], ["invite", "--action", "connect", "--action", "manage"]]) assert.notEqual(call(args, "https://wiki.example.test/", inBot).status, 0);
    }
    assert.equal(existsSync(join(directory, "machine", "lark-sharing")), false, "onboarding must not create requests or read/modify native credentials");

    for (const args of [["connect", "--share", "all"], ["connect", "--share", "documents,documents"], ["connect", "--share"], ["connect", "--share", "documents", "--share", "meetings"], ["connect", "--share=documents"], ["status", "--share", "documents"], ["unknown"], ["sharing", "unknown"]]) {
      assert.notEqual(call(args).status, 0, `must reject ${args.join(" ")}`);
    }
    assert.notEqual(call(["connect"], "https://owner:secret@wiki.example.test/").status, 0);
  } finally {
    if (savedMachine === undefined) delete process.env.BUSINESS_WIKI_OSS_MACHINE_HOME; else process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = savedMachine;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("browser intents reject unknown, repeated and management-side sharing values", () => {
  for (const query of ["action=delete", "action=connect&share=all", "action=connect&share=documents,", "action=connect&share=documents&share=meetings", "action=manage&action=connect", "action=manage&share=documents", "share=documents"]) {
    assert.throws(() => parseLarkSharingIntent(new URLSearchParams(query)), query);
  }
});

test("application-use links have a fixed verified official origin and no international-domain guess", () => {
  assert.equal(larkApplicationUsageLink("cli_fixture", "feishu"), "https://applink.feishu.cn/client/bot/open?appId=cli_fixture");
  assert.equal(larkApplicationUsageLink("cli_fixture", "lark"), undefined);
  assert.equal(larkApplicationUsageLink("cli_fixture", "unknown"), undefined);
  assert.throws(() => larkApplicationUsageLink("cli_fixture&redirect=https://example.invalid", "feishu"));
});

class ElementFixture {
  textContent = ""; checked = false; disabled = false; hidden = false; href = ""; src = "";
  classList = { toggle: (): void => {} };
  listeners = new Map<string, () => void>();
  addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener); }
  replaceChildren(): void {}
  append(): void {}
}

const browserCode = buildSync({ entryPoints: [fileURLToPath(new URL("../../../ui/src/lark-sharing.ts", import.meta.url))], bundle: true, format: "iife", platform: "browser", write: false }).outputFiles[0]!.text;
async function browser(query: string, account: Record<string, unknown> | null = null, override?: (name: string, body: Record<string, unknown>) => unknown, hash = "", httpStatus = 200): Promise<{ nodes: Map<string, ElementFixture>; calls: Array<{ name: string; method: string }>; paths: string[] }> {
  const nodes = new Map<string, ElementFixture>(), calls: Array<{ name: string; method: string }> = [], paths: string[] = [];
  const node = (id: string): ElementFixture => { if (!nodes.has(id)) nodes.set(id, new ElementFixture()); return nodes.get(id)!; };
  const document = {
    getElementById: node,
    querySelector: (selector: string): ElementFixture => node(selector.match(/name="([^"]+)"/)![1]!),
    createElement: (): ElementFixture => new ElementFixture(),
  };
  runInNewContext(browserCode, {
    document, URL, URLSearchParams,
    window: { location: { search: query, hash }, setTimeout: (): never => { throw new Error("opening an onboarding link must not start OAuth polling"); } },
    fetch: async (url: string, options: { method?: string; body?: string }): Promise<unknown> => {
      const name = new URL(url, "https://wiki.example.test").pathname.split("/").pop()!;
      calls.push({ name, method: options.method ?? "GET" });
      paths.push(new URL(url, "https://wiki.example.test").pathname);
      const payload = override?.(name, options.body ? JSON.parse(options.body) : {}) ?? (name === "meta" ? { csrf_token: "fixture-csrf", configured: true, workspace: "Formal library", notice: "Shared knowledge" }
        : name === "me" ? { signed_in: Boolean(account), account, authorization: { verified: true }, collection: { streams: [] } }
          : name === "pending" ? { request_id: null } : null);
      assert.notEqual(payload, null, `unexpected API call ${name}`);
      return { ok: httpStatus < 400, status: httpStatus, json: async (): Promise<unknown> => payload };
    },
  });
  await setImmediate();
  return { nodes, calls, paths };
}

test("real UI module only prefills a new member's choices and never confirms or starts authorization", async () => {
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=documents,group-chat");
  assert.equal(nodes.get("documents")?.checked, true); assert.equal(nodes.get("group-chat")?.checked, true);
  assert.equal(nodes.get("private-chat")?.checked, false); assert.equal(nodes.get("meetings")?.checked, false);
  assert.equal(nodes.get("sharingConfirm")?.checked ?? false, false);
  assert.deepEqual(calls, [{ name: "meta", method: "GET" }, { name: "me", method: "GET" }, { name: "pending", method: "GET" }]);
});

test("real UI module preserves an existing member's settings over link hints", async () => {
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=private-chat,documents", { name: "Member", connected: true, paused: false, updated_at: "2026-01-01T00:00:00Z", sharing: selection(["meetings"]) });
  assert.equal(nodes.get("meetings")?.checked, true); assert.equal(nodes.get("documents")?.checked, false); assert.equal(nodes.get("private-chat")?.checked, false);
  assert.equal(nodes.get("sharingConfirm")?.checked ?? false, false);
  assert(calls.every(call => call.method === "GET"));
  assert.match(nodes.get("sharingMessage")?.textContent ?? "", /没有覆盖/);
});

test("real UI module rejects invalid link intents before contacting authorization APIs", async () => {
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=all");
  assert.equal(nodes.get("sharingConnect")?.disabled, true);
  assert.equal(nodes.get("sharingSignIn")?.disabled, true);
  assert.deepEqual(calls, []);
});

test("real UI only displays the exact official application-use entry matching provider metadata", async () => {
  const official = "https://applink.feishu.cn/client/bot/open?appId=cli_fixture";
  for (const url of [official, "https://example.invalid/collect?appId=cli_fixture"]) {
    const { nodes, calls } = await browser("?workspace=fixture", null, name => name === "meta" ? { configured: true, csrf_token: "fixture", application_id: "cli_fixture", application_brand: "feishu", application_usage_entry_status: "available", application_usage_entry_url: url } : undefined);
    assert.equal(nodes.get("sharingApplicationAccess")?.hidden, url !== official);
    if (url === official) assert.equal(nodes.get("sharingApplicationUseLink")?.href, official);
    assert(calls.every(call => call.method === "GET"));
  }
});

test("approval retry drains the old poll before a fresh native flow and preserves current explicit choices", async () => {
  let resolveOld: (value: unknown) => void = () => {}, newChoices: unknown;
  const oldResponse = new Promise(resolve => { resolveOld = resolve; });
  const expires = new Date(Date.now() + 60_000).toISOString();
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=private-chat", null, (name, body) => {
    if (name === "pending") return { request_id: "old", status: "polling", expires_at: expires };
    if (name === "poll") return body.request_id === "old" ? oldResponse : { status: "failed" };
    if (name === "begin") { newChoices = body.sharing; return { request_id: "new", authorization_url: "https://accounts.feishu.cn/fixture", expires_at: expires }; }
    return undefined;
  });
  const confirmed = new ElementFixture(); confirmed.checked = true; nodes.set("sharingConfirm", confirmed);
  for (const kind of LARK_SHARE_KINDS) { const input = new ElementFixture(); input.checked = kind === "documents"; nodes.set(kind, input); }
  nodes.get("sharingRetryAuthorization")!.listeners.get("click")!();
  await setImmediate();
  assert.equal(calls.some(call => call.name === "begin"), false, "new begin must wait until old poll's response/cookies have arrived");
  resolveOld({ status: "ready" });
  await setImmediate();
  assert.equal(calls.filter(call => call.name === "begin").length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(newChoices)), selection(["documents"]));
  assert.equal(calls.filter(call => call.name === "me").length, 1, "stale ready response must not refresh or replace the displayed member");
});

test("connection and approval retry remain single-flight while a native begin response is pending", async () => {
  for (const trigger of ["sharingConnect", "sharingRetryAuthorization"]) {
    let resolveBegin: (value: unknown) => void = () => {};
    const pendingBegin = new Promise(resolve => { resolveBegin = resolve; });
    const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=documents", null, name => name === "begin" ? pendingBegin : name === "poll" ? { status: "failed" } : undefined);
    const confirmed = new ElementFixture(); confirmed.checked = true; nodes.set("sharingConfirm", confirmed);
    const click = nodes.get(trigger)!.listeners.get("click")!;
    click(); click(); await setImmediate(); click(); await setImmediate();
    assert.equal(calls.filter(call => call.name === "begin").length, 1, trigger);
    resolveBegin({ request_id: "new", authorization_url: "https://accounts.feishu.cn/fixture", expires_at: new Date(Date.now() + 60_000).toISOString() });
    await setImmediate();
    assert.equal(calls.filter(call => call.name === "begin").length, 1);
  }
});

test("ordinary links have no receipt feedback and invitation links explain the status-only disclosure", async () => {
  const ordinary = await browser("?workspace=fixture&action=connect");
  assert.equal(ordinary.nodes.get("sharingOnboarding")?.hidden, true);
  assert.equal(ordinary.nodes.get("sharingReportOnboarding")?.disabled, true);
  const invitation = await browser("?workspace=fixture&action=connect", null, undefined, `#onboarding=${"a".repeat(64)}`);
  assert.equal(invitation.nodes.get("sharingOnboarding")?.hidden, false);
  assert.equal(invitation.nodes.get("sharingReportOnboarding")?.disabled, true);
  assert(invitation.calls.every(call => call.method === "GET"));
  const html = readFileSync(fileURLToPath(new URL("../../../ui/lark-sharing.html", import.meta.url)), "utf8");
  assert.match(html, /反馈接入状态及四类共享选择/);
  assert.match(html, /不会反馈姓名、账号、token 或文档内容/);
});

test("an existing browser identity is not silently attached; only an explicit click reports this receipt", async () => {
  const receipt = "b".repeat(64), account = { account_id: "private-account-id", name: "Member", connected: true, paused: false, updated_at: "2026-01-01T00:00:00Z", sharing: selection(["documents"]) };
  let confirmation: Record<string, unknown> | undefined;
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=meetings", account, (name, body) => {
    if (name === "onboarding-confirm") { confirmation = body; return { status: "connected" }; }
    return undefined;
  }, `#onboarding=${receipt}`);
  assert.equal(nodes.get("sharingReportOnboarding")?.disabled, false);
  assert.equal(nodes.get("documents")?.checked, true);
  assert.equal(nodes.get("meetings")?.checked, false);
  nodes.get("sharingRefresh")!.listeners.get("click")!();
  await setImmediate();
  assert(calls.every(call => call.method === "GET"));
  assert.equal(confirmation, undefined);
  nodes.get("sharingReportOnboarding")!.listeners.get("click")!();
  await setImmediate();
  assert.deepEqual(confirmation, { onboarding_receipt: receipt });
  assert.equal(calls.filter(call => call.name === "onboarding-confirm").length, 1);
  assert.equal(calls.some(call => call.name === "begin" || call.name === "update"), false);
  assert.match(nodes.get("sharingOnboardingStatus")?.textContent ?? "", /共享设置保持不变/);
});

test("explicit native authorization carries the unchanged invitation receipt and the person's choices", async () => {
  const receipt = "c".repeat(64);
  let beginBody: Record<string, unknown> | undefined;
  const { nodes } = await browser("?workspace=fixture&action=connect&share=documents", null, (name, body) => {
    if (name === "begin") { beginBody = body; return { request_id: "new", authorization_url: "https://accounts.feishu.cn/fixture", expires_at: new Date(Date.now() + 60_000).toISOString() }; }
    if (name === "poll") return { status: "failed" };
    return undefined;
  }, `#onboarding=${receipt}`);
  assert.equal(beginBody, undefined);
  const confirmed = new ElementFixture(); confirmed.checked = true; nodes.set("sharingConfirm", confirmed);
  nodes.get("sharingConnect")!.listeners.get("click")!();
  await setImmediate();
  assert.deepEqual(beginBody, { purpose: "connect", sharing: selection(["documents"]), confirm_shared: true, onboarding_receipt: receipt });
});

test("malformed or duplicate invitation fragments cannot start or report an authorization", async () => {
  const receipt = "d".repeat(64);
  for (const hash of ["#onboarding=invalid", `#onboarding=${receipt}&onboarding=${receipt}`]) {
    const { nodes, calls } = await browser("?workspace=fixture&action=connect", null, undefined, hash);
    assert.deepEqual(calls, []);
    assert.equal(nodes.get("sharingConnect")?.disabled, true);
    assert.equal(nodes.get("sharingSignIn")?.disabled, true);
  }
});

test("initial-account management reads only protected endpoints and never starts personal OAuth", async () => {
  const account = { account_id: "initial-account-id", name: "Initial owner", connected: true, paused: false, updated_at: "2026-01-01T00:00:00Z", sharing: selection(["documents", "meetings"]) };
  const { nodes, calls, paths } = await browser("?workspace=fixture&mode=initial", account);
  assert.deepEqual(paths, ["/api/manage/lark-initial/meta", "/api/manage/lark-initial/me"]);
  assert.equal(nodes.get("sharingTitle")?.textContent, "管理初始采集账号");
  assert.equal(nodes.get("sharingName")?.textContent, "Initial owner");
  assert.equal(nodes.get("documents")?.checked, true); assert.equal(nodes.get("meetings")?.checked, true);
  assert.equal(nodes.get("private-chat")?.checked, false);
  assert.match(nodes.get("sharingAccountDetail")?.textContent ?? "", /沿用已有授权/);
  assert.doesNotMatch(nodes.get("sharingAccountDetail")?.textContent ?? "", /本人身份已核实/);
  for (const id of ["sharingConnect", "sharingSignIn", "sharingAuthorization", "sharingApplicationAccess", "sharingOnboarding"]) assert.equal(nodes.get(id)?.hidden, true, id);
  for (const id of ["sharingConnect", "sharingSignIn", "sharingReportOnboarding", "sharingRetryAuthorization"]) nodes.get(id)!.listeners.get("click")!();
  await setImmediate();
  assert(calls.every(call => call.method === "GET"));
});

test("initial-account edits use the protected policy endpoint without supplying an identity", async () => {
  const account = { account_id: "initial-account-id", name: "Initial owner", connected: true, paused: false, updated_at: "2026-01-01T00:00:00Z", sharing: selection(["documents", "meetings"]) };
  let updateBody: Record<string, unknown> | undefined;
  const { nodes, calls, paths } = await browser("?workspace=fixture&mode=initial", account, (name, body) => {
    if (name === "update") { updateBody = body; return { account: { ...account, sharing: body.sharing } }; }
    return undefined;
  });
  nodes.get("documents")!.checked = false;
  const submit = nodes.get("sharingForm")!.listeners.get("submit")! as (event: { preventDefault: () => void }) => void;
  submit({ preventDefault: () => {} });
  await setImmediate();
  assert.deepEqual(updateBody, { action: "sharing", sharing: selection(["meetings"]), confirm_shared: false });
  assert(paths.every(path => path.startsWith("/api/manage/lark-initial/")));
  assert.equal(calls.filter(call => call.name === "update").length, 1);
  assert.equal(calls.some(call => ["begin", "pending", "poll", "onboarding-confirm"].includes(call.name)), false);
});

test("initial-account authorization failure leaves existing policy manageable and disconnect can resume without OAuth", async () => {
  for (const connected of [true, false]) {
    const account = { name: "Initial owner", connected, paused: !connected, updated_at: "2026-01-01T00:00:00Z", sharing: selection(["documents"]) };
    let action: unknown;
    const { nodes, calls } = await browser("?workspace=fixture&mode=initial", account, (name, body) => {
      if (name === "me") return { signed_in: true, account, authorization: { verified: false, status: "authorization-unavailable" }, collection: { streams: [] } };
      if (name === "update") { action = body.action; return { account }; }
      return undefined;
    });
    assert.equal(nodes.get("sharingPause")?.disabled, false);
    assert.equal(nodes.get("sharingPause")?.textContent, connected ? "暂停采集" : "恢复接入");
    assert.match(nodes.get("sharingAccountDetail")?.textContent ?? "", /仍可关闭类别或暂停采集/);
    nodes.get("sharingPause")!.listeners.get("click")!(); await setImmediate();
    assert.equal(action, connected ? "pause" : "resume");
    assert.equal(calls.some(call => call.name === "begin"), false);
  }
});

test("initial-account management has no public-identity fallback when access or mode is invalid", async () => {
  const denied = await browser("?workspace=fixture&mode=initial", null, () => ({ error: "owner required" }), "", 401);
  assert.deepEqual(denied.paths, ["/api/manage/lark-initial/meta"]);
  assert.match(denied.nodes.get("sharingMessage")?.textContent ?? "", /已登录的 Wiki 管理页面/);
  for (const [query, hash] of [["?workspace=fixture&mode=unknown", ""], ["?workspace=fixture&mode=initial&mode=initial", ""], ["?workspace=fixture&mode=initial&share=documents", ""], ["?workspace=fixture&mode=initial", `#onboarding=${"a".repeat(64)}`]]) {
    const result = await browser(query!, null, undefined, hash!);
    assert.deepEqual(result.calls, []);
  }
});

test("the native authorization URL must use the selected brand and a trusted HTTPS origin", () => {
  for (const [brand, url] of [
    ["feishu", "https://accounts.feishu.cn/authorization?code=example"],
    ["feishu", "https://open.feishu.cn/page/cli?flow=test"],
    ["lark", "https://accounts.larksuite.com/oauth/device"],
    ["lark", "https://open.larksuite.com/page/cli"],
  ] as const) {
    assert.equal(trustedLarkAuthorizationUrl(url, brand), url);
    assert.throws(() => trustedLarkAuthorizationUrl(url, brand === "lark" ? "feishu" : "lark"));
  }
  for (const url of ["https://badlarksuite.com/path", "https://accounts.larksuite.com.attacker.invalid/",
    "http://accounts.larksuite.com/", "https://accounts.larksuite.com:9999/", "https://user@accounts.larksuite.com/"]) {
    assert.throws(() => trustedLarkAuthorizationUrl(url, "lark"));
  }
});

test("Lark help links are brand-bound and approvals preserve the member's explicit selection", async () => {
  const guide = "https://www.larksuite.com/hc/en-US/articles/360048488051-install-and-use-apps";
  for (const link of [guide, "https://unrelated.invalid/help", guide + "?public=1"]) {
    let confirmation: Record<string, unknown> | undefined;
    const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=group-chat", null, (name, body) => {
      if (name === "meta") return { configured: true, csrf_token: "fixture", application_id: "cli_fixture",
        application_brand: "lark", application_usage_entry_status: "guidance", application_usage_guide_url: link };
      if (name === "begin") {
        confirmation = body;
        return { request_id: "new", authorization_url: "https://accounts.larksuite.com/fixture", expires_at: new Date(Date.now() + 60_000).toISOString() };
      }
      if (name === "poll") return { status: "failed" };
      return undefined;
    });
    assert.equal(nodes.get("sharingApplicationAccess")?.hidden, link !== guide);
    assert.equal(nodes.get("sharingTitle")?.textContent, "我的 Lark 共享");
    assert(calls.every(call => call.method === "GET"));
    if (link !== guide) continue;
    assert.equal(nodes.get("sharingApplicationUseLink")?.href, guide);
    assert.match(nodes.get("sharingApplicationAccessDetail")?.textContent ?? "", /Request Access/);
    const confirmed = new ElementFixture(); confirmed.checked = true; nodes.set("sharingConfirm", confirmed);
    nodes.get("sharingRetryAuthorization")!.listeners.get("click")!();
    await setImmediate();
    assert.deepEqual(confirmation, { purpose: "connect", sharing: selection(["group-chat"]), confirm_shared: true });
    assert.equal(nodes.get("sharingAuthorizationLink")?.href, "https://accounts.larksuite.com/fixture");
  }
});

test("a resumed signed browser flow keeps its own choices and rejects unsafe native links", async () => {
  const { nodes, calls } = await browser("?workspace=fixture&action=connect&share=group-chat", null, name => {
    if (name === "meta") return { configured: true, csrf_token: "fixture", application_brand: "lark" };
    if (name === "pending") return { request_id: "old", status: "waiting", purpose: "connect", sharing: selection(["meetings"]),
      authorization_url: "https://accounts.feishu.cn/fixture", expires_at: new Date(Date.now() + 60_000).toISOString() };
    return undefined;
  });
  assert(calls.every(call => call.method === "GET"));
  assert(!nodes.get("sharingAuthorizationLink")?.href);
  assert.equal(nodes.get("sharingConfirm")?.checked ?? false, false);
  const recovered = await browser("?workspace=fixture&action=connect&share=group-chat", null, name => {
    if (name === "meta") return { configured: true, csrf_token: "fixture", application_brand: "lark" };
    if (name === "pending") return { request_id: "old", status: "waiting", purpose: "connect", sharing: selection(["meetings"]),
      authorization_url: "https://accounts.larksuite.com/fixture", expires_at: new Date(Date.now() + 60_000).toISOString() };
    if (name === "poll") return { status: "failed" };
    return undefined;
  });
  assert.equal(recovered.nodes.get("meetings")?.checked, true);
  assert.equal(recovered.nodes.get("group-chat")?.checked, false);
  assert.equal(recovered.nodes.get("sharingConfirm")?.checked ?? false, false);
});
