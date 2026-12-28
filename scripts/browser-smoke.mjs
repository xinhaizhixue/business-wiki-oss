// Real loopback server and browser, always backed by disposable evidence.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { setAgentEnvironmentVariable } from "../runtime/dist/src/agent-settings.js";
import { initializeWorkspace } from "../runtime/dist/src/bootstrap.js";
import { loadConfig } from "../runtime/dist/src/config.js";
import { registerInstance } from "../runtime/dist/src/registry.js";
import { addText } from "../runtime/dist/src/ingest.js";
import { Store } from "../runtime/dist/src/store.js";
import { Publisher } from "../runtime/dist/src/publisher.js";
import { deferPage } from "../runtime/dist/src/maintenance-progress.js";

const playwright = createRequire(import.meta.url)(process.env.PW_SOURCE || "playwright");
const engine = process.env.BUSINESS_WIKI_OSS_TEST_BROWSER || "chromium";
assert.ok(["chromium", "webkit", "firefox"].includes(engine));
const out = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "wiki-browser-evidence-")));
mkdirSync(out, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(tmpdir(), "wiki-ui-"));
const resources = fileURLToPath(new URL("../src/brainwiki/resources", import.meta.url));
const reserved = createServer();
let child, browser, page;
const errors = [];
try {
  browser = await playwright[engine].launch({ headless: true,
    ...(process.env.PW_EXECUTABLE ? { executablePath: process.env.PW_EXECUTABLE } : {}),
  });
  Object.assign(process.env, {
    HOME: root,
    BUSINESS_WIKI_OSS_MACHINE_HOME: join(root, "machine"),
    BUSINESS_WIKI_OSS_REGISTRY: join(root, "registry.json"),
    BUSINESS_WIKI_OSS_UPDATE_NOTIFY: "0",
    BUSINESS_WIKI_OSS_PACKAGE_RESOURCES: resources,
  });
  const workspaces = [];
  for (const name of ["项目甲", "项目乙", "空白工作区"]) {
    const dir = join(root, name);
    mkdirSync(dir);
    const cfg = loadConfig(initializeWorkspace(dir, { name, rootsMode: "none", agentProvider: "traex" }).brain_home);
    const store = new Store(cfg, { readOnly: false });
    store.initialize();
    if (!workspaces.length) {
      setAgentEnvironmentVariable(cfg, "common", "DEMO_PAPER", "Synthetic-blue-paper", true);
      const configFile = join(cfg._brain_home, "config.json");
      const document = JSON.parse(readFileSync(configFile, "utf8"));
      document.claude = { ...document.claude, executable: join(dir,"absent-test-command") };
      writeFileSync(configFile, JSON.stringify(document));
    }
    writeFileSync(join(cfg._brain_home, "state", "install.json"), JSON.stringify({
      frontends: workspaces.length ? [] : ["claude"],
      owner: "business-wiki-oss", scheduler: { platform: "manual", loaded: false, healthy: true },
    }));
    const id = (await registerInstance(cfg)).instance_id;
    workspaces.push({ id, name, store });
    if (workspaces.length > 2) continue;
    const text = name + " 发布时先核对审批，再确认适用环境，完成后保存回执。";
    const src = await addText(cfg, store, text, name + " 上线流程", "operation-record");
    store.finishItems("sources", [src.source_id]);
    const ref = { source_id: src.source_id, locator: "chars:0-" + text.length };
    const item = {
      slug: "release-checks",
      page_type: "reference",
      title: name + " · 发布前需要检查什么",
      aliases: [],
      summary: text,
      body: "ReleaseChecklist v2.1 " + text,
      memory_scope: "workspace",
      retention: "durable",
      retention_until: "",
      validity_scope: name + " · 集成环境",
      status: "verified",
      confidence: 0.92,
      tags: ["发布"],
      links: [],
      claims: [{ text, status: "verified", confidence: 0.92, evidence: [ref] }],
      sources: [ref],
    };
    const before = name + " 试运行阶段只在测试环境登记。";
    const earlier = before + "发布材料。".repeat(5000) + "段落末尾";
    const old = await addText(cfg, store, earlier, name + " 早期登记说明", "operation-record");
    store.finishItems("sources", [old.source_id]);
    const prior = { source_id: old.source_id, locator: "original_locator=chars:0-" + (earlier.length-2) + "; section=试运行" };
    new Publisher(cfg, store).publish({
      decision: "provisional", risk: "low", reason: "Earlier UI fixture", issues: [],
      pages: [{ ...item, body: before, summary: before, status: "provisional", validity_scope: name + " · 试运行",
        claims: [{ text:before, status:"provisional", confidence:0.5, evidence:[prior] }], sources:[prior] }],
    }, "Earlier UI fixture");
    new Publisher(cfg, store).publish(
      { decision: "publish", risk: "low", reason: "UI fixture", pages: [item], issues: [] },
      "UI fixture",
    );
  }
  const [a, b, blank] = workspaces;
  const pendingCheck = b.store.connect();
  try {
    const retry = new Date(Date.now() + 300_000).toISOString();
    const schedule = pendingCheck.prepare(`INSERT INTO events(id,event_type,cwd,payload_json,status,attempts,available_at,created_at,error)
      VALUES(?,'Stop',?,'{}','queued',0,?,?,?)`);
    for (const [key, reason] of [
      ["provider", "AgentInvocationFailure: all configured Agent providers failed for role investigator: traex/default: stream disconnected before completion: llm response empty stream PRIVATE_DIAGNOSTIC"],
      ["cooldown", "all Agent providers cooling down until " + retry],
      ["budget", "Background work deferred by requests budget"],
    ]) schedule.run("evt-" + key, root, retry, new Date().toISOString(), reason);
    pendingCheck.prepare(`INSERT INTO claim_freshness(claim_id,status,reason,checked_at)
       SELECT id,'unknown','missing or ambiguous source observation',? FROM claims
       WHERE page_slug='release-checks' AND superseded_at IS NULL`).run(new Date().toISOString());
  } finally { pendingCheck.close(); }
  deferPage(b.store, "deep", b.store.wikiPage("release-checks"), "needs-evidence", {
    total: 5, passed: [{},{}], held: [{}], finding: "旧段待核实，后续段落继续检查。",
  });
  deferPage(b.store, "semantic", b.store.wikiPage("release-checks"), "isolated-single-page", {}, 120, true);
  deferPage(b.store, "applicability", b.store.wikiPage("release-checks"), "needs-evidence", {}, 21600, true);
  const due = b.store.connect();
  try {
    due.exec("UPDATE maintenance_progress SET retry_at='2000-01-01T00:00:00Z' WHERE kind='semantic'");
  } finally { due.close(); }
  reserved.listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const preferred = reserved.address().port;
  child = spawn(
    process.execPath,
    [join(resources, "runtime-ts/business-wiki-oss.mjs"), "ui", "--host", "127.0.0.1", "--port", String(preferred)],
    { cwd: root, stdio: ["ignore", "pipe", "inherit"] },
  );
  const [start] = await once(child.stdout, "data", { signal: AbortSignal.timeout(15000) });
  const ready = JSON.parse(start.toString());
  assert.equal(ready.requested_port, preferred);
  assert.equal(ready.port_fallback, true);
  assert.ok(ready.port > preferred);
  const base = "http://127.0.0.1:" + ready.port;
  const cases = [];
  for (const [device, width, height] of [
    ["desktop", 1440, 960],
    ["mobile", 390, 844],
  ]) {
    page = await browser.newPage({
      viewport: { width, height },
      locale: "zh-CN",
      isMobile: device === "mobile" && engine !== "firefox",
      hasTouch: device === "mobile",
    });
    page.setDefaultTimeout(10000);
    page.on("response", (response) => {
      if (response.request().resourceType() === "script" && response.status() >= 400) {
        const reason = new URL(response.url()).pathname + " failed to load (" + response.status() + ")";
        errors.push(reason);
        console.error(reason);
      }
    });
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    let networkFailure = true,
      failGraph = true,
      failSwitch = false,
      failTimeline = false,
      failSave = false,
      posts = [],
      comparisons = [],
      searches = [];
    await page.route("**/api/**", async (route) => {
      const req = route.request(),
        url = new URL(req.url()),
        path = url.pathname,
        id = url.searchParams.get("workspace");
      const reply = (json, status = 200) => route.fulfill({ json, status }).catch(() => {});
      if (path === "/api/timeline" && failTimeline && url.searchParams.has("from")) {
        failTimeline = false;
        return reply({ error: "时间线暂时不可读" }, 503);
      }
      if (path === "/api/graph" && failGraph) return reply({ error: "图谱暂不可读" }, 503);
      if (path === "/api/overview" && failSwitch && id === b.id) return reply({ error: "连接中断" }, 502);
      if (path === "/api/search") {
        const q = url.searchParams.get("q");
        searches.push({ q, id, params: Object.fromEntries(url.searchParams) });
        if (q === "outage" && networkFailure) {
          networkFailure = false;
          return route.abort("connectionfailed");
        }
        if (q === "older") {
          await wait(600);
          return reply({ error: "过期错误" }, 502);
        }
        if (q === "local-steps") {
          const offset = Number(url.searchParams.get("context_offset") || 0);
          const gap = Number(url.searchParams.get("gap_offset") || 0);
          return reply({
            query: q, pages: [], sources: [], total: 0, generation: "fixture-1",
            task_context: {
              id: "ctx-local", entry_count: 4, gap_count: 3, pending: [],
              entries: [{ slug: "condition-" + offset, title: "校对条件 #" + offset, summary: "只在印刷前使用" }],
              gaps: [{kind: "disputed", detail: "待核对 #" + gap, pages: ["gap-" + gap]}],
              next_offset: offset === 0 ? 3 : null, next_gap_offset: gap === 0 ? 2 : null,
            },
          });
        }
      }
      if (path.startsWith("/api/page/")) await wait(430);
      if (path.startsWith("/api/page-comparison/")) {
        comparisons.push({ id, generation:url.searchParams.get("generation") });
        await wait(180);
      }
      if (/add-text|add-file/.test(path)) {
        posts.push({ id, path });
        if (failSave) return reply({ error: "暂时无法保存" }, 500);
        await wait(160);
      }
      return route.continue().catch(() => {});
    });
    const click = (sel) => page.locator(sel).first().click();
    const nav = (view) => click('.nav-item[data-view="' + view + '"]');
    const capture = async (name) => {
      await page.waitForTimeout(160);
      await page.screenshot({ path: join(out, device + "-" + name + ".png") });
    };
    const switchTo = async (library, success = true) => {
      await click("#workspaceSwitcher");
      await click('[data-instance-id="' + library.id + '"]');
      if (success)
        await page.waitForFunction((name) => document.querySelector("#workspaceName").textContent === name, library.name);
    };
    const search = async (query) => {
      await page.fill("#searchViewInput", query);
      await page.press("#searchViewInput", "Enter");
    };
    await page.goto(base + "/?workspace=" + a.id);
    await page.waitForSelector("#workspaceIssue:not([hidden])");
    failGraph = false;
    await click("#retryWorkspace");
    await page.waitForSelector("#workspaceIssue[hidden]", { state: "attached" });
    await page.waitForFunction(() => !document.querySelector("#toast").classList.contains("show"));
    assert.equal(await page.locator('input[type="search"]:visible').count(), 1);
    await page.keyboard.press("Control+k");
    assert.equal(await page.evaluate(() => document.activeElement.id), "heroSearchInput");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator(".nav-item[aria-current=page]").count(), 1);
    assert.equal(await page.locator(".nav-item[aria-label]").count(), 10);
    assert.match(await page.textContent("#signalContent"), /手动整理/);
    assert.doesNotMatch(await page.textContent("#homeAlertTitle"), /自动整理未就绪/);
    await capture("home");
    await nav("manage");
    await page.waitForSelector("#addKnowledgeTitle:enabled");
    await page.waitForSelector("#frontendState:not([hidden])");
    assert.match(await page.textContent("#frontendState"), /找不到 Claude Code 命令.*前台接入暂不可用/);
    assert.match(await page.textContent("#manageSummary"), /TraeX/);
    const environmentPanel = page.locator("details.manage-card:has(#agentEnvironmentVariables)");
    const initiallyOpen = await environmentPanel.evaluate(section => section.open);
    if (!initiallyOpen) await environmentPanel.locator(":scope > summary").click();
    const sensitive = page.locator("#agentEnvironmentVariables details.environment-sensitive");
    await sensitive.locator("summary").waitFor();
    assert.equal(await sensitive.locator("code").isVisible(), false);
    await sensitive.locator("summary").click();
    assert.equal(await sensitive.locator("code").innerText(), "Synthetic-blue-paper");
    await sensitive.locator("summary").click();
    assert.equal(await sensitive.locator("code").isVisible(), false);
    if (!initiallyOpen) await environmentPanel.locator(":scope > summary").click();
    await page.fill("#addKnowledgeTitle", "甲的草稿");
    await page.fill("#addKnowledgeText", "只保存在甲 " + device);
    await page.setInputFiles("#addKnowledgeFile", {
      name: "fixture.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("模拟文件"),
    });
    failSwitch = true;
    await switchTo(b, false);
    await page.waitForSelector("#workspaceIssue:not([hidden])");
    assert.equal(await page.inputValue("#addKnowledgeTitle"), "甲的草稿");
    assert.ok(page.url().includes(a.id));
    failSwitch = false;
    await switchTo(b);
    assert.equal(await page.inputValue("#addKnowledgeTitle"), "");
    assert.equal(await page.inputValue("#addKnowledgeFile"), "");
    await page.waitForSelector("#frontendState[hidden]", {state:"attached"});
    assert.equal(await page.textContent("#frontendState"), "");
    await page.fill("#addKnowledgeTitle", "乙的草稿");
    await page.fill("#addKnowledgeText", "只保存在乙 " + device);
    await switchTo(a);
    await page.waitForSelector("#addKnowledgeForm button:enabled");
    assert.equal(await page.inputValue("#addKnowledgeTitle"), "甲的草稿");
    assert.equal(await page.inputValue("#addKnowledgeFile"), "");
    const submit = "#addKnowledgeForm button[type=submit]";
    failSave = true;
    await click(submit);
    await page.waitForFunction(() => document.querySelector("#addKnowledgeReceipt").textContent.includes("已保留"));
    assert.equal(await page.inputValue("#addKnowledgeTitle"), "甲的草稿");
    failSave = false;
    await page.evaluate(() => {
      const f = document.querySelector("#addKnowledgeForm");
      f.requestSubmit();
      f.requestSubmit();
    });
    await page.waitForFunction(() => document.querySelector("#addKnowledgeTitle").value === "");
    assert.equal(posts.length, 2);
    assert.ok(posts.every((x) => x.id === a.id));
    await page.setInputFiles("#addKnowledgeFile", {
      name: "fixture.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("文件记录 " + device),
    });
    await click("#addKnowledgeFileForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#addKnowledgeReceipt").textContent.includes("文件已保存"));
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
    await page.waitForTimeout(100);
    const active = await page.locator("#workspaceSwitcher").boundingBox();
    assert.ok(
      active && active.y >= 0 && active.y + active.height < height,
      "current library must stay visible during scrolling",
    );
    await page.locator("#addKnowledgeReceipt").scrollIntoViewIfNeeded();
    await capture("manage");
    await switchTo(b);
    assert.equal(await page.inputValue("#addKnowledgeTitle"), "乙的草稿");
    await click(submit);
    await page.waitForFunction(() => document.querySelector("#addKnowledgeReceipt").textContent.includes("已保存到本机"));
    assert.equal(posts.at(-1).id, b.id);
    await page.fill("#addKnowledgeTitle", "乙的草稿");
    await page.fill("#addKnowledgeText", "只保存在乙 " + device);
    await click(submit);
    await page.waitForFunction(() => document.querySelector("#addKnowledgeReceipt").textContent.includes("未重复添加"));
    assert.equal(posts.at(-1).id, b.id);
    await capture("duplicate");
    await nav("search");
    await search("older");
    await search("ReleaseChecklist");
    await page.waitForSelector("#searchPages [data-slug]");
    await wait(750);
    assert.match(await page.textContent("#searchPages"), /项目乙/);
    assert.doesNotMatch(await page.textContent("#toast"), /过期错误/);
    await capture("search");
    await click("#searchPages [data-slug]");
    await switchTo(a);
    await switchTo(b);
    await wait(600);
    assert.equal(await page.getAttribute("#detailDrawer", "aria-hidden"), "true");
    assert.equal(await page.inputValue("#searchViewInput"), "");
    assert.equal(searches.length, 2);
    await search("local-steps");
    await click("[data-search-page]");
    await page.waitForFunction(() => document.querySelector("#searchContext").innerText.includes("校对条件 #3"));
    assert.equal(searches.at(-1).params.context_id, "ctx-local");
    assert.equal(searches.at(-1).params.context_offset, "3");
    assert.equal(searches.at(-1).id, b.id);
    await page.getByRole("button", {name:"更多待核对项"}).click();
    await page.waitForFunction(() => document.querySelector("#searchContext").textContent.includes("gap-2"));
    assert.equal(searches.at(-1).params.gap_offset, "2");
    assert.equal(searches.at(-1).params.context_offset, "3");
    await capture("local-context");
    await click("[data-search-page]");
    await page.waitForFunction(() => document.querySelector("#searchContext").textContent.includes("gap-0"));
    await click("[data-search-page]");
    await page.waitForFunction(() => document.querySelector("#searchContext").innerText.includes("校对条件 #0"));
    await search("outage");
    await click("[data-search-retry]");
    await page.waitForFunction(() => document.querySelector("#resultCount").textContent.includes("本地知识"));
    await page.fill("#searchEnvironment", "生产环境");
    await page.fill("#searchLimit", "1");
    await search("ReleaseChecklist");
    await page.waitForFunction(() => document.querySelector("#resultCount").textContent.includes("本地知识 0 条"));
    await page.fill("#searchProject", "项目乙");
    await page.fill("#searchVersion", "v2.1");
    await page.fill("#searchEnvironment", "集成环境");
    await click("#searchFilters button[type=submit]");
    await page.waitForSelector("#searchPages [data-slug]");
    assert.match(await page.textContent("#searchPages"), /代码待复核/);
    const { project, version, environment, limit } = searches.at(-1).params;
    assert.deepEqual(
      { project, version, environment, limit },
      { project: "项目乙", version: "v2.1", environment: "集成环境", limit: "1" },
    );
    await capture("filtered");
    await click("#searchFilters button[type=reset]");
    await page.waitForFunction(() => document.querySelector("#searchLimit").value === "10");
    await page.waitForSelector("#searchPages [data-slug]");
    assert.equal(searches.at(-1).params.version, undefined);
    await click("#searchPages [data-slug]");
    // WebKit does not focus a clicked button. Also exercise the case where
    // focus moves elsewhere while the detail response is still in flight.
    await page.focus("#searchViewInput");
    await page.waitForSelector("#detailDrawer.open");
    assert.equal(await page.isVisible("#drawerTitleHint"), false);
    assert.equal(await page.getAttribute("#drawerTitle", "tabindex"), "-1");
    assert.equal(await page.getAttribute("#drawerTitle", "aria-describedby"), null);
    assert.match(await page.textContent("#detailDrawer .detail-scope"), /代码待复核/);
    await capture("detail");
    assert.equal(comparisons.length, 0);
    const guard = await page.evaluate(async (workspace) => {
      const path = "/api/page-comparison/release-checks?";
      const check = async params => (await fetch(path+params)).ok;
      return [await check("generation=invalid"),await check("workspace="+workspace),
        await check("workspace="+workspace+"&generation=outdated"),
        await check("workspace="+workspace+"&generation=outdated&generation=other")];
    },b.id);
    assert.deepEqual(guard,[false,false,false,false]);
    comparisons.length = 0;
    await click(".revision-toggle");
    await page.waitForSelector(".revision-side.prior");
    assert.match(await page.textContent(".revision-side.prior"), /项目乙 试运行阶段/);
    assert.doesNotMatch(await page.textContent("#revisionContent"), /项目甲/);
    assert.equal(comparisons.at(-1).id, b.id);
    assert.equal(comparisons.at(-1).generation, b.store.getState("current_generation"));
    await page.locator(".revision-toggle").evaluate((el) => el.scrollIntoView({ block:"start" }));
    await capture("comparison");
    assert.ok(await page.locator("#drawerContent").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await click(".revision-toggle");
    await click(".revision-toggle");
    assert.equal(comparisons.length, 1);
    const invalid = await page.locator(".revision-side.prior .cite-original").evaluate(async (el, args) => {
      const params = new URLSearchParams({ workspace:args.id,generation:args.generation,offset:"1",position:"1-9999999" });
      const res = await fetch("/api/source/"+encodeURIComponent(el.dataset.sourceId)+"?"+params);
      const data = await res.json();
      return { offset:data.source.offset, selected:data.source.selected };
    }, comparisons[0]);
    assert.deepEqual(invalid,{offset:0,selected:null});
    await click(".revision-side.prior .cite-original");
    await page.waitForSelector("#drawerContent mark");
    assert.match(await page.textContent("#drawerContent mark"), /项目乙 试运行阶段/);
    assert.equal((await page.textContent("#drawerContent mark")).length, 24000);
    await page.locator("button[data-source-offset]").filter({hasText:"下一段"}).click();
    await page.waitForFunction(() => document.querySelector("#drawerContent mark")?.textContent.endsWith("段落"));
    assert.ok((await page.textContent(".source-full-text")).endsWith("段落末尾"));
    await page.locator("button[data-source-offset]").filter({hasText:"上一段"}).click();
    await page.waitForFunction(() => document.querySelector("#drawerContent mark")?.textContent.startsWith("项目乙 试运行阶段"));
    await click("#drawerContent [data-slug]");
    await page.waitForSelector(".claim-row");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.closest("#detailDrawer") !== null), true);
    await click(".claim-row .cite-original");
    await page.waitForSelector("#drawerContent mark");
    assert.match(await page.textContent("#drawerContent mark"), /项目乙 发布时先核对审批/);
    await capture("source");
    await click("#drawerContent [data-slug]");
    await page.waitForSelector(".claim-row");
    const pendingComparison = page.waitForRequest(req => new URL(req.url()).pathname.startsWith("/api/page-comparison/"));
    await click(".revision-toggle");
    await pendingComparison;
    await page.keyboard.press("Escape");
    await wait(220);
    assert.equal(await page.getAttribute("#detailDrawer","aria-hidden"),"true");
    assert.equal(await page.locator(".revision-side").count(),0);
    assert.equal(await page.evaluate(() => document.activeElement.matches("#searchPages [data-slug]")), true);
    await page.keyboard.press("Enter");
    await page.waitForSelector("#detailDrawer.open .claim-row");
    await click("#drawerClose");
    assert.equal(await page.evaluate(() => document.activeElement.matches("#searchPages [data-slug]")), true);
    const tx = b.store.connect();
    try {
      const records = tx
        .prepare(
          "SELECT COUNT(DISTINCT kind) AS n FROM query_interactions WHERE query_id=(SELECT id FROM query_log WHERE frontend='ui' ORDER BY rowid DESC LIMIT 1)",
        )
        .get();
      assert.equal(records.n, 3, "one query has render, page and evidence receipts");
    } finally {
      tx.close();
    }
    await page.keyboard.press("Escape");
    await nav("health");
    await page.waitForSelector('[data-view-panel="health"]:not(.awaiting-workspace)');
    const follow = page.locator("#operationFacts .queue-details").filter({hasText: "深度巡检"});
    await follow.waitFor();
    if (!(await follow.evaluate(d => d.open))) await follow.locator("summary").click();
    assert.match(await follow.innerText(), /继续核查其余段落 · 通过 2 \/ 5 段 · 1 段待补证/);
    assert.match(await follow.innerText(), /旧段待核实/);
    const queues = page.locator("#operationFacts .queue-details");
    assert.match(await follow.locator("summary").innerText(), /1 页可处理/);
    assert.match(await queues.filter({hasText: "旧页复核"}).locator("summary").innerText(), /0 页可处理，1 页等待补充依据/);
    assert.match(await queues.filter({hasText: "语义巡检"}).textContent(), /单页独立复查 · 已到重试时间，正在排队/);
    assert.match(await queues.filter({hasText: "旧页复核"}).textContent(), /等待页面或引用依据更新/);
    assert.doesNotMatch(await follow.innerText(), /正在排队|最早可于/);
    await capture("health");
    assert.match(await page.textContent("#operationFacts"), /TraeX/);
    assert.match(await page.textContent("#operationFacts"), /2 条等待后台工具重试/);
    await nav("timeline");
    await page.waitForSelector("#timelineFull .timeline-recheck");
    const waiting = await page.innerText("#timelineFull");
    assert.match(waiting, /TraeX · 模型服务暂时不可用/);
    assert.match(waiting, /本次没有发起新调用/);
    assert.match(waiting, /本次延后不计入失败/);
    assert.match(waiting, /本次等待不扣减处理次数/);
    assert.doesNotMatch(waiting, /自动尝试 0 次|provider-transient|PRIVATE_DIAGNOSTIC/);
    assert.match(await page.innerText("#timelineRecheckSummary"), /2 条等待后台工具重试.*1 条因本轮处理时间或次数用完而延后.*最早可重试/);
    assert.equal(await page.locator("#timelineFull .timeline-recheck time").count(), 3);
    const recent = await page.textContent("#timelinePreview");
    await click("#timelineWaiting");
    await page.waitForSelector('#timelineWaiting[aria-pressed="true"]:enabled');
    assert.equal(await page.locator("#timelineFull .timeline-event").count(), 3);
    assert.equal(await page.textContent("#timelinePreview"), recent);
    assert.doesNotMatch(await page.innerText("#timelineFull"), /memory:\/\/content|\bStop\b/);
    await capture("timeline-retry");
    failTimeline = true;
    await click('[data-timeline-days="7"]');
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("时间线暂时不可读"));
    assert.ok(await page.locator('[data-timeline-days="all"]').evaluate(el => el.classList.contains("active")));
    assert.equal(await page.inputValue("#timelineFrom"), "");
    assert.equal(await page.locator("#timelineFull .timeline-event").count(), 3);
    await page.fill("#timelineTo", "2001-01-01");
    await click("#timelineFilterForm [type=submit]");
    await page.waitForFunction(() => document.querySelector("#timelineFull").textContent.includes("所选时间内没有等待记录"));
    assert.match(await page.innerText("#timelineRecheckTitle"), /全库/);
    await click("#timelineClear");
    await page.waitForSelector('#timelineWaiting[aria-pressed="false"]:enabled');
    assert.equal(await page.inputValue("#timelineTo"), "");
    assert.ok(await page.locator("#timelineFull .timeline-event").count() > 3);
    await click("#timelineWaiting");
    await page.waitForSelector('#timelineWaiting[aria-pressed="true"]:enabled');
    await nav("manage");
    await page.waitForSelector("#agentReliability .provider-circuit-grid");
    assert.equal(await page.locator(".provider-circuit-grid article").filter({hasText: "后台未启用"}).count(), 2);
    await nav("health");
    if (device === "mobile")
      for (const w of [320, 768]) {
        await page.setViewportSize({ width: w, height });
        for (const view of [
          "home",
          "search",
          "library",
          "projects",
          "value",
          "timeline",
          "map",
          "health",
          "manage",
          "exchange",
        ]) {
          await nav(view);
          await page.waitForSelector('[data-view-panel="' + view + '"].active:not(.awaiting-workspace)');
          assert.ok(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
            view + " root overflow " + w,
          );
          const exceeds = await page.evaluate(() =>
            [...document.querySelectorAll(".view-panel.active > *")]
              .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
              .map((el) => el.className),
          );
          assert.deepEqual(exceeds, [], view + " panel overflow " + w);
          if (["home", "manage", "search"].includes(view)) await capture(String(w) + "-" + view);
        }
        await page.setViewportSize({ width, height });
      }
    await switchTo(blank);
    await nav("timeline");
    await page.waitForSelector('#timelineWaiting[aria-pressed="false"]:enabled');
    assert.equal(await page.locator("#timelineFull .timeline-recheck").count(), 0);
    assert.equal(await page.inputValue("#timelineFrom"), "");
    await nav("home");
    await capture("empty");
    await switchTo(b);
    await nav("exchange");
    await page.waitForFunction(() => document.querySelector("#exportWarning").textContent.includes("项目乙"));
    await click("#exportClipboard");
    await page.waitForSelector("#exportClipboardPanel:not([hidden])");
    const contents = await page.inputValue("#exportClipboardText");
    assert.ok(contents.startsWith("BUSINESS-WIKI-PACKAGE-V1:"));
    await switchTo(blank);
    await page.waitForSelector("#importPackageText:visible");
    assert.equal(await page.inputValue("#exportClipboardText"), "");
    await page.fill("#importPackageText", contents);
    await click("#importPreviewButton");
    await page.waitForSelector("#importApplyButton:enabled");
    assert.match(await page.textContent("#importPlan"), /空白工作区/);
    await capture("preview");
    await click("#importApplyButton");
    await page.waitForSelector("#importPlan .import-result");
    await nav("search");
    await search("项目乙");
    await page.waitForSelector("#searchSources [data-source-id]");
    const sourceButton = page.locator("#searchSources [data-source-id]").first();
    await page.focus("#searchViewInput");
    await sourceButton.evaluate(button => button.click());
    await page.waitForSelector("#detailDrawer.open .source-full-text");
    await page.keyboard.press("Escape");
    assert.ok(await sourceButton.evaluate(button => button === document.activeElement));
    assert.equal(
      await page.locator("#searchPages [data-slug]").count(),
      0,
      "importing never promotes unreviewed snapshots",
    );
    await nav("manage");
    await page.waitForFunction(() => document.querySelector("#storageFootprint")?.textContent.includes("原始资料"));
    await page.goto(base + "/?workspace=removed");
    await page.waitForSelector("#workspaceIssue:not([hidden])");
    assert.ok(await page.isDisabled("#addKnowledgeTitle"));
    await switchTo(a);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    cases.push({ device, posts: posts.length, searches: searches.length, passed: true });
    await page.close();
  }
  // Publish only after testing empty-library import. All four views read the
  // same unbroken text through the real server and normal Markdown renderer.
  const token = "LayoutCheck" + "abcdef0123456789".repeat(8);
  const code = token + " cost$&total BUSINESSWIKIINLINE0TOKEN";
  const url = "https://example.invalid/docs/" + token + "?value=$&b=2";
  const body = [token, "- `" + code + "`", "## " + token, url].join("\n");
  const cfg = blank.store.config;
  const source = await addText(cfg, blank.store, body, token, "operation-record");
  blank.store.finishItems("sources", [source.source_id]);
  const ref = { source_id: source.source_id, locator: "chars:0-" + body.length };
  new Publisher(cfg, blank.store).publish({
    decision: "publish", risk: "low", reason: "Long text fixture", issues: [],
    pages: [{
      slug: "long-text", page_type: "reference", title: token, aliases: [], summary: token,
      body, memory_scope: "workspace", retention: "durable", retention_until: "",
      validity_scope: token, status: "verified", confidence: 0.92, tags: [], links: [],
      claims: [{ text: token, status: "verified", confidence: 0.92, evidence: [ref] }], sources: [ref],
    }],
  }, "Long text fixture");
  const overflow = [];
  for (const [width, height] of [[1440, 960], [768, 360], [390, 844], [320, 568]]) {
    page = await browser.newPage({ viewport: { width, height }, locale: "zh-CN", isMobile: width < 500 && engine !== "firefox" });
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    const checkWidth = async (selector) => {
      await page.waitForSelector(selector);
      const excess = await page.locator(selector).evaluateAll(nodes =>
        Math.max(...nodes.map(node => node.scrollWidth - node.clientWidth),
          document.documentElement.scrollWidth - innerWidth));
      if (excess > 1) overflow.push({ width, selector, excess });
    };
    await page.goto(base + "/?workspace=" + blank.id);
    await checkWidth('.knowledge-card[data-slug="long-text"] .knowledge-summary');
    await page.click('.nav-item[data-view="search"]');
    await page.fill("#searchViewInput", token);
    await page.press("#searchViewInput", "Enter");
    await checkWidth('#searchPages [data-slug="long-text"]');
    await page.click('.nav-item[data-view="library"]');
    const card = '#libraryGrid [data-slug="long-text"]';
    await checkWidth(card);
    await page.click(card);
    await page.waitForSelector("#detailDrawer.open .detail-body a");
    await page.locator("#detailDrawer").evaluate(async drawer => {
      await Promise.all(drawer.getAnimations().map(animation => animation.finished));
    });
    for (const selector of [".drawer-head", "#drawerTitle", "#drawerContent", ".detail-body"]) {
      await checkWidth(selector);
    }
    for (const selector of ["#drawerTitle", ".detail-summary", ".detail-body p", ".detail-body h2"]) {
      assert.equal(await page.textContent(selector), token);
    }
    const copied = await page.locator(".detail-body li code").evaluate(node => {
      const selection = window.getSelection();
      selection.selectAllChildren(node);
      const text = selection.toString();
      selection.removeAllRanges();
      return text;
    });
    assert.equal(copied, code);
    assert.equal(await page.textContent(".detail-body a"), url);
    assert.equal(await page.getAttribute(".detail-body a", "href"), url);
    const close = await page.locator("#drawerClose").boundingBox();
    if (!close || close.x + close.width > width || close.y < 0) overflow.push({ width, close });
    const content = await page.locator("#drawerContent").boundingBox();
    if (!content || content.height < height / 2) overflow.push({ width, content });
    await page.screenshot({ path: join(out, "long-text-" + width + ".png") });
    assert.equal(await page.locator(".detail-body ul + h2").count(), 1);
    const tall = await page.locator("#drawerTitle").evaluate(title => {
      title.scrollTop = title.scrollHeight;
      const moved = title.scrollTop > 0;
      title.scrollTop = 0;
      return moved;
    });
    if (width === 320) assert.ok(tall, "The narrow fixture must require scrolling");
    assert.equal(await page.isVisible("#drawerTitleHint"), tall);
    assert.equal(await page.getAttribute("#drawerTitle", "aria-describedby"), tall ? "drawerTitleHint" : null);
    if (tall) {
      await page.focus("#drawerClose");
      await page.keyboard.press("Shift+Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "drawerTitle");
      await page.keyboard.press("End");
      await page.waitForFunction(() => document.querySelector("#drawerTitle").scrollTop > 0);
    }
    if (width === 1440) {
      assert.equal(tall, false);
      await page.setViewportSize({ width: 320, height: 568 });
      await page.waitForSelector("#drawerTitleHint");
      assert.equal(await page.getAttribute("#drawerTitle", "tabindex"), "0");
      await page.setViewportSize({ width, height });
      await page.waitForSelector("#drawerTitleHint", { state: "hidden" });
      assert.equal(await page.getAttribute("#drawerTitle", "tabindex"), "-1");
      assert.equal(await page.getAttribute("#drawerTitle", "aria-describedby"), null);
    }
    await page.click("#drawerClose");
    await page.waitForSelector("#detailDrawer.open", { state: "detached" });
    assert.ok(await page.locator(card).evaluate(node => document.activeElement === node));
    cases.push({ device: "long-text-" + width, passed: true });
    await page.close();
  }
  assert.deepEqual(overflow, [], "Long text must wrap inside its own card, heading or paragraph");
  // Only one of two steps mentions the unique alias. Two different
  // repositories also have a shared, ambiguous name.
  const firstProject = "repo:example.invalid/delivery/catalog";
  const secondProject = "repo:example.invalid/another-team/very-long-service-name-for-layout-checks/catalog";
  const projectPages = [];
  for (const [slug, title, id, names] of [
    ["catalog-entry", "核对审批", firstProject, ["目录", "交付目录"]],
    ["catalog-step", "保存执行回执", firstProject, []],
    ["catalog-other", "核对另一团队的登记表", secondProject, ["目录"]],
  ]) {
    const text = "ProjectAliasCheck v2.1 集成环境 " + title;
    const sourceName = slug === "catalog-step" ? title : "灰度核验纪要";
    const doc = await addText(cfg, blank.store, text, sourceName, "operation-record");
    blank.store.finishItems("sources", [doc.source_id]);
    const evidence = [{source_id: doc.source_id, locator: "chars:0-" + text.length}];
    projectPages.push({
      slug, page_type: "reference", title, aliases: [], summary: text, body: text, memory_scope: "project",
      retention: "durable", retention_until: "", validity_scope: "集成环境", status: "verified",
      confidence: 0.95, tags: [], links: [], sources: evidence, claims: [{text, status: "verified", confidence: 0.95, evidence}],
      applicability: {
        version: 1, subjects: [{ id, aliases: names }], actions: [], excluded_subjects: [], excluded_actions: [],
        environments: ["集成环境"], conditions: [], required: true, requires: [], supersedes: [], conflicts: [], evidence,
      },
    });
  }
  // The first document sets the environment for both steps. Only the
  // first step quotes it for a claim. Another team uses the same title.
  projectPages[1].sources = [...projectPages[1].sources, ...projectPages[0].sources];
  projectPages[1].applicability.evidence = projectPages[0].sources;
  new Publisher(cfg, blank.store).publish({
    decision: "publish", risk: "low", reason: "Shared name fixture", issues: [], pages: projectPages,
  }, "Shared name fixture");
  for (const width of [1440, 390, 320]) {
    page = await browser.newPage({ viewport: { width, height: width < 500 ? 844 : 960 }, locale: "zh-CN",
      hasTouch: width < 500, isMobile: width < 500 && engine !== "firefox" });
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base + "/?workspace=" + blank.id);
    await page.waitForSelector('.knowledge-card[data-slug="catalog-entry"]');
    await page.click('.nav-item[data-view="search"]');
    await page.fill("#searchViewInput", "ProjectAliasCheck");
    await page.fill("#searchEnvironment", "集成环境");
    await page.fill("#searchVersion", "v2.1");
    await page.fill("#searchProject", "目录");
    await page.press("#searchProject", "Enter");
    const choices = page.locator("[data-choose-project]");
    await choices.nth(1).waitFor();
    assert.deepEqual((await choices.allTextContents()).sort(), [firstProject, secondProject].sort());
    assert.equal(await page.locator("#searchPages [data-slug],#searchSources [data-source-id]").count(), 0);
    assert.equal(await page.isVisible("#searchFeedback"), false);
    assert.match(await page.innerText("#searchSources"), /选定项目后/);
    assert.equal(await page.innerText("#searchContext"), "");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    assert.ok(await choices.evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth + 1)));
    const selected = choices.filter({hasText: firstProject});
    await selected.scrollIntoViewIfNeeded();
    await page.screenshot({path: join(out, "project-choice-" + width + ".png")});
    if (width < 500) await selected.tap();
    else await selected.press("Enter");
    await page.waitForSelector('#searchPages [data-slug="catalog-step"]');
    assert.equal(await page.inputValue("#searchProject"), firstProject);
    assert.equal(await page.inputValue("#searchEnvironment"), "集成环境");
    assert.equal(await page.inputValue("#searchVersion"), "v2.1");
    const verifyScope = async () => {
      assert.equal(await page.isVisible("#searchFeedback"), true);
      for (const area of ["#searchPages", "#searchContext"]) {
        const ids = await page.locator(area + " [data-slug]").evaluateAll(nodes => nodes.map(n => n.dataset.slug));
        assert.deepEqual(ids.sort(), ["catalog-entry", "catalog-step"]);
      }
      assert.equal(await page.locator("#searchSources [data-source-id]").count(), 2);
      assert.doesNotMatch(await page.innerText("#searchSources"), /另一团队/);
    };
    await verifyScope();
    await page.fill("#searchProject", "交付目录");
    const ready = page.waitForResponse(r => new URL(r.url()).searchParams.get("project") === "交付目录");
    await page.press("#searchProject", "Enter");
    await ready;
    await page.waitForSelector('#searchPages [data-slug="catalog-step"]');
    await verifyScope();
    cases.push({device:"projects-" + width, searches:3, passed:true});
    const titleQuery = width === 390 ? "灰度核验纪要" : "《灰度核验纪要》";
    await page.fill("#searchViewInput", titleQuery);
    await page.press("#searchViewInput", "Enter");
    const entry = page.locator('#searchPages [data-slug="catalog-entry"]');
    const step = page.locator('#searchPages [data-slug="catalog-step"]');
    await entry.getByText("结论引用了这份资料", { exact: true }).waitFor();
    await step.getByText("适用范围引用了这份资料", { exact: true }).waitFor();
    assert.equal(await page.locator("#searchPages [data-slug]").count(), 2);
    assert.equal(await page.locator("#searchSources [data-source-id]").first().getAttribute("data-source-id"),
      projectPages[0].sources[0].source_id);
    assert.doesNotMatch(await page.innerText("#searchPages"), /另一团队/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await step.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(out, "source-title-" + width + ".png") });
    if (width < 500) await step.tap();
    else await step.press("Enter");
    await page.waitForSelector("#detailDrawer.open .evidence-card");
    assert.match(await page.innerText("#drawerContent"), /适用范围依据/);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#detailDrawer.open", { state: "detached" });
    assert.ok(await step.evaluate(node => document.activeElement === node));
    cases.push({device:"source-title-" + width, searches:1, passed:true});
    if (width === 320) {
      // A damaged legacy observation must not create a clickable claim
      // binding. Keep readable sources and the separate scope citation.
      const copy = blank.store.connect();
      try {
        const bad = [{ ...projectPages[1].sources[0], observation_id: "obs-different" }, null];
        assert.equal(copy.prepare("UPDATE claims SET evidence_json=? WHERE page_slug='catalog-step'")
          .run(JSON.stringify(bad)).changes, 1);
      } finally { copy.close(); }
      await step.tap();
      await page.locator("#drawerContent .detail-scope").getByText("引用待核对", { exact: true }).waitFor();
      await page.locator("#drawerContent .claim-row").getByText("引用待核对", { exact: true }).waitFor();
      assert.equal(await page.innerText("#drawerContent .claim-row .claim-state"), "1. 记录状态 · 已复核");
      const detail = await page.innerText("#drawerContent");
      assert.match(detail, /与本页资料不符/);
      assert.match(detail, /适用范围依据/);
      assert.match(detail, /延伸阅读/);
      assert.equal(await page.locator("#drawerContent .claim-row button").count(), 0);
      await page.waitForFunction(() => {
        const drawer = document.querySelector("#detailDrawer.open")?.getBoundingClientRect();
        return drawer && drawer.left >= -1 && drawer.right <= innerWidth + 1;
      });
      assert.ok(await page.locator("#drawerContent").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.screenshot({ path: join(out, "source-unbound-" + width + ".png"), animations: "disabled" });
      cases.push({device:"source-unbound-" + width, searches:0, passed:true});
      await page.keyboard.press("Escape");
      await page.waitForSelector("#detailDrawer.open", { state: "detached" });
    }
    // Keep the ordinary result limit at one. The independent list must
    // reach the other page using the submitted filters, not form edits.
    const pageLinks = "/api/source-citations/";
    const reads = [];
    let failOnce = true, delay = false;
    await page.route("**/api/source-citations/**", async route => {
      const url = new URL(route.request().url());
      reads.push(url);
      if (failOnce) {
        failOnce = false;
        return route.fulfill({ status: 503, json: { error: "暂时无法核对引用" } });
      }
      if (delay) await wait(350);
      await route.continue().catch(() => {});
    });
    await page.fill("#searchLimit", "1");
    const submitted = page.waitForResponse(r => new URL(r.url()).pathname === "/api/search" &&
      new URL(r.url()).searchParams.get("limit") === "1");
    await page.press("#searchLimit", "Enter");
    await submitted;
    await page.waitForFunction(() => document.querySelectorAll("#searchSources [data-source-id]").length === 1);
    await page.fill("#searchEnvironment", "尚未提交");
    const trigger = page.locator("#searchSources [data-source-id]").first();
    const activate = item => width < 500 ? item.tap() : item.press("Enter");
    await activate(trigger);
    const toggle = page.locator(".source-citations > button");
    await toggle.waitFor();
    assert.equal(reads.length, 0);
    await activate(toggle);
    const list = page.locator("#sourceCitations");
    await list.getByText("暂时无法核对引用").waitFor();
    await activate(list.getByText("重试读取"));
    const first = list.locator('[data-citing-slug="catalog-entry"]');
    const second = list.locator('[data-citing-slug="catalog-step"]');
    await first.waitFor();
    assert.equal(await second.count(), 0);
    assert.match(await list.innerText(), /共 2 页/);
    assert.match(await first.innerText(), /结论引用/);
    await activate(list.getByText("下一批引用"));
    await second.waitFor();
    assert.match(await second.innerText(), /适用范围引用/);
    assert.equal(await first.count(), 0);
    await activate(second);
    await page.locator("#drawerContent .detail-scope").waitFor();
    await activate(page.getByText("← 返回原件引用列表", { exact: true }));
    await second.waitFor();
    assert.ok(await second.evaluate(el => document.activeElement === el));
    assert.ok(await page.locator("#drawerContent").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: join(out, "source-pages-" + width + ".png"), animations: "disabled" });
    await activate(list.getByText("上一批引用"));
    await first.waitFor();
    assert.equal(reads.length, 5);
    for (const u of reads) {
      assert.equal(u.pathname, pageLinks + projectPages[0].sources[0].source_id);
      assert.equal(u.searchParams.get("workspace"), blank.id);
      assert.ok(u.searchParams.get("generation"));
      assert.equal(u.searchParams.get("project"), "交付目录");
      assert.equal(u.searchParams.get("environment"), "集成环境");
      assert.equal(u.searchParams.get("version"), "v2.1");
      assert.equal(u.searchParams.get("limit"), "1");
    }
    const request = new URL(reads[2]);
    request.searchParams.set("generation", "obsolete");
    const obsolete = await page.request.get(request.href);
    assert.ok(!obsolete.ok());
    assert.match((await obsolete.json()).error, /更新/);
    request.searchParams.delete("workspace");
    assert.equal((await page.request.get(request.href)).status(), 400);
    delay = true;
    const pending = page.waitForRequest(r => new URL(r.url()).pathname.startsWith(pageLinks));
    await activate(list.getByText("下一批引用"));
    await pending;
    await page.keyboard.press("Escape");
    await wait(420);
    assert.equal(await page.locator("#detailDrawer.open").count(), 0);
    assert.ok(await trigger.evaluate(el => document.activeElement === el));
    assert.equal(await second.count(), 0);
    cases.push({device:"source-pages-" + width, searches:1, passed:true});
    await page.close();
  }
  for (const width of [1440, 320]) {
    page = await browser.newPage({ viewport: {width, height: 900}, locale: "zh-CN" });
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base + "/?workspace=" + a.id);
    await page.waitForSelector('#recentPages [data-slug="release-checks"]');
    const click = selector => page.locator(selector).first().click();
    const change = async library => {
      await click("#workspaceSwitcher");
      await click('[data-instance-id="' + library.id + '"]');
      await page.waitForFunction(name => document.querySelector("#workspaceName").textContent === name, library.name);
    };
    const check = async () => {
      await click('.nav-item[data-view="search"]');
      await page.fill("#searchViewInput", "对比 ReleaseChecklist");
      await page.press("#searchViewInput", "Enter");
      await page.waitForSelector("#searchComparison .evidence-comparison");
      await click('#searchPages [data-slug="release-checks"]');
      await page.waitForSelector("#detailDrawer.open .correction-editor");
      if (!await page.locator(".correction-editor").evaluate(node => node.open)) await click(".correction-editor summary");
    };
    const field = ".correction-editor textarea";
    await check();
    const text = "重新核对黄色通道生效时间 " + width;
    await page.selectOption(".correction-editor select", "1");
    await page.fill(field, text);
    await page.keyboard.press("Escape");
    await change(b);
    await check();
    assert.equal(await page.inputValue(field), "");
    await page.keyboard.press("Escape");
    await change(a);
    await check();
    assert.equal(await page.inputValue(field), text);
    assert.equal(await page.inputValue(".correction-editor select"), "1");
    const submit = ".correction-editor [type=submit]";
    let fail = true;
    await page.route("**/api/manage/correct?*", async route => {
      assert.equal(new URL(route.request().url()).searchParams.get("workspace"), a.id);
      if (fail) return route.abort("failed");
      return route.continue();
    });
    await click(submit);
    const receipt = page.locator(".correction-editor [role=status]");
    await receipt.filter({hasText:/草稿已保留/}).waitFor();
    assert.equal(await page.inputValue(field), text);
    fail = false;
    await click(submit);
    await receipt.filter({hasText:/已登记/}).waitFor();
    assert.equal(await page.inputValue(field), "");
    assert.ok(await page.locator("#drawerContent").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({path:join(out, "correction-" + width + ".png")});
    await page.keyboard.press("Escape");
    await check();
    assert.match(await page.innerText(".detail-scope"), /纠正待复核/);
    assert.match(await page.innerText(".claim-row"), /此条纠正待复核/);
    assert.match(await page.innerText(".correction-history"), /等待整理/);
    await page.keyboard.press("Escape");
    await click('[data-feedback="misled"]');
    await page.waitForSelector('[data-feedback="misled"].selected');
    await click('.nav-item[data-view="value"]');
    await page.waitForSelector("#learningList .learning-row");
    assert.match(await page.innerText("#learningList"), /产生误导/);
    assert.doesNotMatch(await page.innerText("#valueOutcomes"), /NaN|undefined/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#drawerBackdrop")).opacity === "0");
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.screenshot({path:join(out, "learning-" + width + ".png")});
    cases.push({device:"correction-" + width, passed:true});
    await page.close();
  }
  const db = b.store.connect();
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE kind='correction'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE title='甲的草稿'").get().n, 0);
  } finally {
    db.close();
  }
  assert.deepEqual(errors, []);
  const ended = once(child, "exit");
  child.kill("SIGINT");
  assert.equal((await ended)[0], 130);
  console.log(JSON.stringify({ engine, cases, wrong_target: 0, port_fallback: true, sigint: 130, errors }));
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(out, "error.png") }).catch(() => {});
    console.error((await page.locator("body").innerText()).slice(0, 1000));
  }
  throw error;
} finally {
  if (browser) await browser.close();
  if (child && child.exitCode === null) child.kill("SIGTERM");
  reserved.close();
  rmSync(root, { recursive: true, force: true });
}
