import { readerPage } from "./corrections.js";
import { proposeCorrection } from "./sources.js";
import { PAGE_FRESHNESS_SQL } from "./page-evidence.js";
import { VERSION } from "./version.js";
import { storageFootprint } from "./storage-footprint.js";
import { LOCAL_TARGET_ERROR } from "./local-instance.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { networkInterfaces, platform } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import type { SQLInputValue } from "node:sqlite";

import { packageResource, uiChunk } from "./assets.js";
import { loadConfig } from "./config.js";
import type { BusinessWikiConfig, EvidenceRecord, WikiPage } from "./contracts.js";
import { applyPackage, buildPackage, clipboardText, MAX_PACKAGE_BYTES, previewPackage, readPackage } from "./exchange.js";
import { buildSearchContext, buildDigest, knowledgeValueReport, listRunbooks, suggestRunbooks } from "./intelligence.js";
import { collectorHealth, setLarkEnabled } from "./lark.js";
import { LarkSharing, LARK_SHARING_NOTICE, sharingSelection } from "./lark-sharing.js";
import { LarkOnboardingStore } from "./lark-onboarding.js";
import { ONBOARDING_OPTIONAL } from "./lark-onboarding-client.js";
import { agentStatus, installationStatus, machineHome, setAgentModel, setAgentProvider } from "./installer.js";
import {
  agentEnvironmentStatus,
  clearAgentEnvironmentResolver,
  clearAgentEnvironmentScope,
  clearAgentEnvironmentVariables,
  removeAgentEnvironmentVariable,
  setAgentEnvironmentResolver,
  setAgentEnvironmentVariable,
  setAgentEnvironmentVariables,
  testAgentEnvironment,
  type AgentAdapter,
} from "./agent-settings.js";
import { addText, addUploadedBytes } from "./ingest.js";
import { deleteSource, previewSourceDeletion } from "./deletion.js";
import { ensureSourceMaterialized, physicalStorageStatus } from "./physical-storage.js";
import { activeInstances, instanceId, readRegistry, workspaceId, type RegistryEntry } from "./registry.js";
import { updateNotice, requestUpdateNotice } from "./update-notice.js";
import { queryOptions,queryParameters } from "./query-contract.js";
import { recordInteraction } from "./query-usage.js";
import { backgroundStatus, maintenanceStatus } from "./status.js";
import { providerFailureBreakdown, queueSchedule, scheduledReason, scheduleHintLength } from "./retry-policy.js";
import { schedulerStatus } from "./scheduler.js";
import { checkedPosition } from "./citation-range.js";
import { comparePage, revisionHint } from "./page-revisions.js";
import { Store } from "./store.js";
import { pageCitations } from "./source-roles.js";
import { sourceCoverageReport, sourceExcerpt } from "./source-coverage.js";
import { sourcePageParameters, sourcePages } from "./source-pages.js";
import { atomicWrite, redactText, refreshWakeSignal, sha256, utcNow } from "./util.js";
import { repositorySnapshots, rootSpecs } from "./workspace-observer.js";

type Row = Record<string, SQLInputValue>;

const KIND_LABELS: Record<string, [string, string]> = {
  "business-concept": ["业务概念", "✦"], component: ["系统组件", "⌘"], "api-contract": ["接口约定", "↔"], flow: ["业务流程", "⇢"], decision: ["决策", "◆"], procedure: ["操作流程", "✓"], incident: ["问题记录", "!"], "operation-record": ["操作记录", "↝"], synthesis: ["综合知识", "✦"], "source-summary": ["来源摘要", "▤"], "learning-note": ["学习笔记", "✎"], "personal-preference": ["个人偏好", "♥"], reference: ["参考资料", "▤"], checklist: ["检查清单", "✓"], "project-context": ["项目上下文", "⌘"], document: ["文档", "▤"], "chat-record": ["聊天记录", "◌"], "meeting-record": ["会议记录", "◎"], note: ["笔记", "✎"], web: ["网页", "↗"],
};

function kindLabel(value: string): { key: string; label: string; icon: string } {
  const [label, icon] = KIND_LABELS[value] ?? [value || "其他", "•"];
  return { key: value, label, icon };
}

function statusLabel(value: string): { key: string; label: string; detail: string } {
  const labels: Record<string, [string, string]> = { manual: ["手动整理", "在管理页启动一次整理。"], healthy: ["正常", ""], degraded: ["需留意", ""], disabled: ["未启用", ""], idle: ["已追平", ""], running: ["运行中", ""], error: ["异常", ""], queued: ["等待整理", ""], processing: ["整理中", ""], done: ["已纳入知识", ""], quarantined: ["等待自动复查", "原始记录仍保留，到期后会自动重新进入整理队列。"], verified: ["已验证", ""], provisional: ["待进一步确认", ""], disputed: ["存在分歧", ""], published: ["已发布", ""], partial: ["分批进行中", ""] };
  const [label, detail] = labels[value] ?? [value || "未知", ""];
  return { key: value, label, detail };
}

function queueStatus(status: unknown, attempts: unknown, availableAt: unknown, error: unknown): Record<string, unknown> {
  const value = String(status ?? "");
  const attemptCount = Number(attempts ?? 0);
  const schedule = queueSchedule(value, attemptCount, error);
  if (!schedule) return { attempts: attemptCount };
  return {
    attempts: attemptCount,
    schedule,
    automatic_recheck: schedule === "review",
    quick_retry: schedule !== "review" && schedule !== "budget",
    retry_at: String(availableAt ?? "") || null,
    reason: scheduledReason(schedule, error),
    provider_failures: schedule === "budget" || schedule === "cooldown" ? [] : providerFailureBreakdown(error),
    explanation: schedule === "review"
      ? "原始记录仍保留。到达复查时间后，后台会分批将它重新加入整理队列。"
      : schedule === "quick" ? "原始记录仍保留。后台将按原设置重试。" : "资料已保留，本次等待不扣减处理次数。",
  };
}

function pageCard(page: WikiPage): Record<string, unknown> {
  return { slug: page.slug, title: page.title, summary: page.summary, page_type: page.page_type, page_type_label: kindLabel(page.page_type), status: page.status, status_label: statusLabel(page.status), confidence: Number(page.confidence.toFixed(3)), tags: page.tags.slice(0, 8), source_count: page.sources.length, claim_count: page.claims.length, link_count: page.links.length, memory_scope: page.memory_scope, validity_scope: page.validity_scope, updated_at: page.updated_at, created_at: page.created_at };
}

function jsonArray(value: unknown): unknown[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function externalHttpUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return new Set(["http:", "https:"]).has(url.protocol) && !url.username && !url.password ? url.toString() : "";
  } catch {
    return "";
  }
}

function sourcePresentation(record: Pick<EvidenceRecord, "kind" | "original_uri" | "metadata" | "origins">): Record<string, unknown> {
  const origins = Array.isArray(record.origins) ? [...record.origins].reverse() : [];
  const metadataValues = [
    ...origins.map((origin) => jsonObject(origin.metadata)),
    jsonObject(record.metadata),
  ];
  const value = (key: string): string => {
    for (const metadata of metadataValues) {
      const candidate = String(metadata[key] ?? "").trim();
      if (candidate) return candidate;
    }
    return "";
  };
  const externalUrl = metadataValues.map((metadata) => externalHttpUrl(metadata.source_url)).find(Boolean)
    ?? externalHttpUrl(record.original_uri);
  const attribution = Object.fromEntries(
    ["sender_name", "chat_name", "owner_name", "editor_name"]
      .map((key) => [key, value(key)] as const)
      .filter(([, item]) => Boolean(item)),
  );
  return {
    ...(externalUrl ? {
      external_url: externalUrl,
      external_label: value("source_label") || (record.kind === "chat-record" ? "在飞书中打开消息" : record.kind === "meeting-record" ? "在飞书中打开会议" : "打开原始来源"),
    } : {}),
    ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
  };
}

function decodePageCursor(value?: string | null): { updated_at: string; slug: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    const updatedAt = String(parsed.updated_at ?? "");
    const slug = String(parsed.slug ?? "");
    return updatedAt && slug ? { updated_at: updatedAt, slug } : null;
  } catch {
    return null;
  }
}

function encodePageCursor(page: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ updated_at: page.updated_at, slug: page.slug })).toString("base64url");
}

function generation(store: Store, id: string | null): Record<string, unknown> | null {
  if (!id) return null;
  const row = store.generationInfo(id);
  if (!row) return null;
  let health = {};
  try { health = JSON.parse(String(row.health_json ?? "{}")); } catch { health = {}; }
  const { health_json: _healthJson, ...rest } = row;
  const summary=jsonObject(health);
  return { ...rest, health:{status:summary.status,metrics:summary.metrics}, status_label: statusLabel(String(row.status ?? "")) };
}

function health(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  let scheduler: Record<string, unknown>;
  try { scheduler = schedulerStatus(config); } catch (error) { scheduler = { platform: "unknown", loaded: false, healthy: false, reason: error instanceof Error ? error.message : String(error) }; }
  let lark: Record<string, unknown> = { status: "disabled", enabled: false, streams: [] };
  if (Boolean((config.connectors as Record<string, unknown> | undefined)?.lark && ((config.connectors as Record<string, unknown>).lark as Record<string, unknown>).enabled)) {
    try { lark = collectorHealth(config, store, true); } catch (error) { lark = { status: "degraded", streams: [], ledger: {}, error: error instanceof Error ? error.message : String(error) }; }
  }
  lark.status_label = statusLabel(String(lark.status ?? ""));
  if (Array.isArray(lark.streams)) for (const stream of lark.streams as Array<Record<string, unknown>>) { stream.stream_label = ({ "docs.opened": "浏览过的文档", "im.group": "群聊", "im.p2p": "单聊", "vc.ended": "会议" } as Record<string, string>)[String(stream.stream)] ?? String(stream.stream); stream.status_label = statusLabel(String(stream.status ?? "")); }
  const checks: Array<Record<string, unknown>> = [];
  for (const kind of ["structural", "semantic", "deep"]) {
    const row = store.latestHealth(kind);
    if (!row) continue;
    let report: Record<string, unknown> = {};
    try { report = JSON.parse(String(row.report_json ?? "{}")) as Record<string, unknown>; } catch { report = {}; }
    const coverage = report.coverage && typeof report.coverage === "object" ? report.coverage as Record<string, unknown> : {};
    const stored = String(row.status);
    const effective = report.error ? "error" : stored;
    const display = effective === "healthy" && coverage.sweep_complete === false ? "partial" : effective;
    checks.push({ kind, status: display, segment:report.segment ?? null, retry_after_seconds:report.retry_after_seconds ?? null, phase:report.phase ?? null, input_budget:report.input_budget ?? null, stored_status: stored, status_label: statusLabel(display), finished_at: row.finished_at, report: { metrics: report.metrics ?? {}, issue_count: Array.isArray(report.issues) ? report.issues.length : 0, coverage, error_summary: effective === "error" ? String(report.error_summary ?? "后台检查未完成，系统会自动重试。") : "", issues: Array.isArray(report.issues) ? report.issues.slice(0, 8) : [] } });
  }
  const attention: string[] = [];
  if (lark.status === "degraded") attention.push("lark_sync");
  if (scheduler.healthy !== true) attention.push("scheduler");
  for (const check of checks) if (["error", "unhealthy"].includes(String(check.status))) attention.push(`health_${check.kind}`);
  const background=backgroundStatus(config);
  if (!background.selected || background.retry_at) attention.push("agent");
  const overall = attention.length ? "degraded" : checks.some(check=>check.status==="partial") ? "partial" : checks.length<3 ? "unknown" : "healthy";
  return { background, retry_summary: store.retryScheduleSummary(), overall, overall_label: statusLabel(overall), lark, scheduler: { ...scheduler, status_label: statusLabel(scheduler.platform === "manual" ? "manual" : scheduler.healthy === true ? "healthy" : "degraded") }, attention, checks };
}

function overview(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  const stats = store.stats();
  const queue = stats.queue as Record<string, number> ?? {};
  const pending = ["sources.queued", "sources.processing", "events.queued", "events.processing"].reduce((sum, key) => sum + Number(queue[key] ?? 0), 0);
  const database = store.connect();
  let typeRows: Row[] = [];
  let helped: Row | undefined;
  let attention: Row | undefined;
  try {
    typeRows = database.prepare("SELECT page_type,COUNT(*) count FROM pages GROUP BY page_type ORDER BY count DESC,page_type").all() as Row[];
    attention = database.prepare("SELECT slug,title,status FROM pages WHERE status='disputed' ORDER BY updated_at DESC LIMIT 1").get();
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE name='query_outcomes'").get()) {
      helped = database.prepare(`SELECT p.slug,p.title,o.evaluated_at FROM query_outcomes o JOIN query_log q ON q.id=o.query_id
        JOIN generation_page_map m ON m.generation_id=q.generation_id AND m.slug=json_extract(o.page_slugs_json,'$[0]')
        JOIN pages p ON p.slug=m.slug AND p.content_hash=m.content_hash
        WHERE o.status='helped' AND json_valid(o.page_slugs_json) AND o.evaluated_at>=?
        AND NOT EXISTS(SELECT 1 FROM query_feedback f WHERE f.query_id=q.id AND f.source!='hook-auto' AND f.rating!='useful')
        ORDER BY o.evaluated_at DESC LIMIT 1`).get(new Date(Date.now() - 7 * 86400000).toISOString());
    }
  } finally {
    database.close();
  }
  const recent = pagesPayload(store, null, 12, 0) as { pages: unknown[] };
  return { helped, attention, version: VERSION, version_label: VERSION, workspace: { name: config.workspace?.name ?? "我的知识空间", root: config._workspace_root }, stats, metrics: { pages: Number(stats.pages ?? 0), sources: Number(stats.sources ?? 0), pending, claims: Number(stats.claims ?? 0) }, queue, generation: generation(store, String(stats.current_generation ?? "") || null), recent_pages: recent.pages, categories: typeRows.map((row) => ({ key: String(row.page_type ?? ""), label: kindLabel(String(row.page_type ?? "")).label, count: Number(row.count ?? 0) })), health: health(config, store) };
}

function management(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  const stats = store.stats();
  const connectors = config.connectors && typeof config.connectors === "object" ? config.connectors as Record<string, unknown> : {};
  const lark = connectors.lark && typeof connectors.lark === "object" ? connectors.lark as Record<string, unknown> : {};
  const storageConfig = config.storage && typeof config.storage === "object" && !Array.isArray(config.storage) ? config.storage as Record<string, unknown> : {};
  return {
    agent: agentStatus(config),
    background:backgroundStatus(config),
    environment: agentEnvironmentStatus(config, true),
    lark: { enabled: Boolean(lark.enabled) },
    installation: installationStatus(config),
    queue: stats.queue ?? {},
    queue_failures: store.queueFailureSummary(7),
    storage: { ...physicalStorageStatus(store), policy: { generation_history_limit: Number(storageConfig.generation_history_limit ?? 50), generation_history_max_bytes: Number(storageConfig.generation_history_max_bytes ?? 2 * 1024 * 1024 * 1024), auto_history_compaction: storageConfig.auto_history_compaction !== false } },
    limits: { text_bytes: 2_000_000, upload_bytes: Math.min(Number((config.ingest as Record<string, unknown> | undefined)?.max_source_bytes ?? 100 * 1024 * 1024), 32 * 1024 * 1024) },
    deletion: { preview_required: true, preview_ttl_seconds: 900, published_sources_are_blocked: true },
  };
}

function requestWorkerRun(config: BusinessWikiConfig): Record<string, unknown> {
  refreshWakeSignal(config._brain_home, "ui-manual-wake");
  const installation = installationStatus(config) as { installed?: boolean; manifest?: { scheduler?: { platform?: string } }; scheduler?: { platform?: string; healthy?: boolean } };
  const platform = String(installation.scheduler?.platform ?? installation.manifest?.scheduler?.platform ?? "");
  if (installation.installed && (platform === "manual" || installation.scheduler?.healthy !== true)) {
    const launcher = join(config._brain_home, "bin", "brainctl");
    if (!existsSync(launcher)) throw new Error("instance launcher is missing; run business-wiki-oss upgrade before starting a manual Worker");
    spawn(launcher, ["work"], { cwd: config._workspace_root, detached: true, stdio: "ignore", env: { ...process.env, BUSINESS_WIKI_OSS_BRAIN_INTERNAL: "1" } }).unref();
    return { wake_requested: true, launch: "direct-one-shot" };
  }
  return { wake_requested: true, launch: "managed-scheduler" };
}

export function pagesPayload(store: Store, type?: string | null, requestedLimit = 60, requestedOffset = 0, requestedCursor?: string | null): Record<string, unknown> {
  const limit = Math.max(1, Math.min(Math.trunc(requestedLimit) || 60, 100));
  const offset = Math.max(0, Math.trunc(requestedOffset) || 0);
  const cursor = decodePageCursor(requestedCursor);
  const database = store.connect();
  try {
    const totalFilter = type ? "WHERE p.page_type=?" : "";
    const totalParameters = type ? [type] : [];
    const total = Number((database.prepare(`SELECT COUNT(*) count FROM pages p ${totalFilter}`).get(...totalParameters) as Row).count ?? 0);
    const clauses: string[] = [];
    const parameters: SQLInputValue[] = [];
    if (type) { clauses.push("p.page_type=?"); parameters.push(type); }
    if (cursor) {
      clauses.push("(p.updated_at < ? OR (p.updated_at = ? AND p.slug > ?))");
      parameters.push(cursor.updated_at, cursor.updated_at, cursor.slug);
    }
    const filter = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = database
      .prepare(
        `SELECT p.slug,p.title,p.summary,p.page_type,p.status,p.confidence,p.tags_json,
                p.sources_json,p.memory_scope,p.validity_scope,p.updated_at,p.created_at,
                ${PAGE_FRESHNESS_SQL} freshness,
                (SELECT COUNT(*) FROM claims c WHERE c.page_slug=p.slug AND c.superseded_at IS NULL) claim_count,
                (SELECT COUNT(*) FROM edges e WHERE e.from_slug=p.slug) link_count
         FROM pages p ${filter}
         ORDER BY p.updated_at DESC,p.slug
         LIMIT ? OFFSET ?`,
      )
      .all(...parameters, limit + 1, cursor ? 0 : offset) as Row[];
    const hasMore = rows.length > limit;
    const pages = rows.slice(0, limit).map((row) => {
      const pageType = String(row.page_type ?? "");
      return {
        slug: String(row.slug ?? ""),
        title: String(row.title ?? ""),
        summary: String(row.summary ?? ""),
        page_type: pageType,
        page_type_label: kindLabel(pageType),
        status: String(row.status ?? ""),
        status_label: statusLabel(String(row.status ?? "")),
        confidence: Number(Number(row.confidence ?? 0).toFixed(3)),
        tags: jsonArray(row.tags_json).slice(0, 8),
        source_count: jsonArray(row.sources_json).length,
        freshness: row.freshness === "review" ? "unknown" : row.freshness,
        ...(row.freshness === "review" ? { freshness_requires_review: true } : {}),
        claim_count: Number(row.claim_count ?? 0),
        link_count: Number(row.link_count ?? 0),
        memory_scope: String(row.memory_scope ?? "workspace"),
        validity_scope: String(row.validity_scope ?? "unspecified"),
        updated_at: String(row.updated_at ?? ""),
        created_at: String(row.created_at ?? ""),
      };
    });
    const nextOffset = offset + pages.length;
    const last = pages.at(-1) as Record<string, unknown> | undefined;
    return { pages, total, limit, offset, next_offset: nextOffset, next_cursor: last ? encodePageCursor(last) : null, has_more: hasMore };
  } finally {
    database.close();
  }
}

function searchPayload(store: Store,args:Record<string,unknown>): Record<string,unknown> {
  const metadata=new Map<string,Row>();
  const result=buildSearchContext(store,String(args.query).trim(),{
    ...queryOptions(args),compact:true,structured:true,record:!store.readOnly,frontend:"ui",cwd:store.config._workspace_root,
    onRead(view,response) {
      metadata.clear();
      const db=view.connect();
      try {
        for (const row of db.prepare(`SELECT id,kind,status,created_at,length(extracted_text)>0 has_text,metadata_json
          FROM sources WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(response.sources.map(s=>s.source_id)))) {
          metadata.set(String(row.id),row);
        }
      } finally {view.release(db);}
    },
  });
  const pages = result.pages.map(({body:_body,...page})=>({...page,page_type_label:kindLabel(page.page_type),status_label:statusLabel(page.status)}));
  const sources = result.sources.map(({excerpts:_excerpts,...source})=>{
    const row=metadata.get(source.source_id);
    const kind=String(row?.kind ?? "document");
    return {...source,kind,status:String(row?.status ?? ""),created_at:row?.created_at,kind_label:kindLabel(kind),
      status_label:statusLabel(String(row?.status ?? "")),preview:source.snippet,has_full_text:Boolean(row?.has_text),
      ...sourcePresentation({kind,original_uri:source.original_uri,metadata:jsonObject(row?.metadata_json),origins:[]})};
  });
  return {query:result.query,pages,sources,comparison:result.comparison,total:pages.length+sources.length,duration_ms:result.timings_ms.total,
    trace_id:result.trace_id,query_plan:result.query_plan,generation:result.current_generation,task_context:result.task_context,filters:result.filters};
}

function readDetail(store:Store,url:URL,read:(view:Store)=>Record<string,unknown>) {
  return store.readSnapshot(view=>{
    const expected=url.searchParams.get("generation");
    const current=view.getState("current_generation");
    if (expected && expected!==current) throw new Error("资料已经更新，请从新版重新查询。");
    return {...read(view),generation:current};
  });
}

function pagePayload(store: Store, slug: string): Record<string, unknown> {
  const page = readerPage(store, slug);
  if (!page) throw new Error("knowledge page not found");
  const citations = pageCitations(page);
  const ids = [...new Set(citations.sources.map(source => source.source_id))];
  const usage = new Map<string, Set<string>>();
  for (const [key, roles] of citations.usage) { const id = key.split("\u0000")[0]!; usage.set(id, new Set([...(usage.get(id) ?? []), ...roles])); }
  const evidence = store.evidenceRecords(ids).map((item) => { const presentation = sourcePresentation(item); const { text, observations: _observations, origins: _origins, metadata: _metadata, ...safe } = item; return { ...safe, ...presentation, usage_roles: [...(usage.get(item.id) ?? ["supplementary"])], preview: text.slice(0, 700), kind_label: kindLabel(item.kind), status_label: statusLabel("") }; });
  const related=new Map<string,string>();
  let corrections: Row[] = [];
  const { applicability, incomplete } = citations;
  const claims = citations.claims.map((item, i) => ({ ...page.claims[i], ...item }));
  for (const [field,values] of Object.entries({requires:applicability?.requires,supersedes:applicability?.supersedes,conflicts:applicability?.conflicts}))
    for(const id of values ?? []) related.set(id,field);
  const db=store.connect();
  try {
    const cited = new Set(claims.flatMap(c => c.evidence.map(r => r.source_id)));
    corrections = db.prepare(`SELECT id,status,created_at FROM sources WHERE kind='correction'
      AND original_uri LIKE 'memory://content/%' AND json_valid(metadata_json)
      AND json_extract(metadata_json,'$.correction.slug')=? ORDER BY created_at DESC LIMIT 4`)
      .all(slug).map(item => ({ ...item, cited: Number(cited.has(String(item.id))) }));
    if (db.prepare("PRAGMA table_info(pages)").all().some(row=>row.name==="applicability_json")) {
      for(const row of db.prepare(`SELECT p.slug FROM pages p WHERE p.applicability_json IS NOT NULL AND
        EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(p.applicability_json) THEN p.applicability_json ELSE '{}' END,'$.supersedes') j WHERE j.value=?)`).all(slug)) related.set(String(row.slug),"successor");
    }
  } finally {store.release(db);}
  const links=[...store.pageRecordsBySlugs(related.keys()).values()].map(other=>({slug:other.slug,title:other.title,updated_at:other.updated_at,
    status:other.status,freshness:other.freshness,freshness_requires_review:other.freshness_requires_review,validity_scope:other.validity_scope,relation:related.get(other.slug)}));
  return {page:{...pageCard(page),aliases:page.aliases,body:page.body,claims,links:page.links,
    corrections,content_hash:page.content_hash,generation_id:store.getState("current_generation"),applicability,review:page.review,
    ...(incomplete ? { incomplete_citations: true } : {}),
    freshness:page.freshness ?? "unknown",freshness_requires_review:page.freshness_requires_review,retention:page.retention,retention_until:page.retention_until,related:links,revision:revisionHint(store,page)},evidence};
}

function sourcePayload(store: Store, id: string, offset = 0, position: string | null = null): Record<string, unknown> {
  const record = store.evidenceRecords([id])[0];
  if (!record) throw new Error("evidence source not found");
  const database = store.connect();
  let row: Row | undefined;
  try { row = database.prepare("SELECT status,attempts FROM sources WHERE id=?").get(id) as Row | undefined; } finally { store.release(database); }
  const selected = position === null ? undefined : checkedPosition(record.text, position);
  return { source: { ...sourceExcerpt(store, id, selected === null ? 0 : offset, 24_000), selected, ...sourcePresentation(record), status: row?.status ?? "", attempts: Number(row?.attempts ?? 0), kind_label: kindLabel(record.kind), status_label: statusLabel(String(row?.status ?? "")), ...((record.media_type.startsWith("image/") || record.media_type === "application/pdf") ? { media_url: `/api/source-media/${encodeURIComponent(id)}` } : {}) } };
}

function freshness(store: Store): Record<string, unknown> {
  const database = store.connect();
  try {
    const rows = database.prepare("SELECT c.page_slug,c.text claim,f.* FROM claim_freshness f JOIN claims c ON c.id=f.claim_id WHERE c.superseded_at IS NULL ORDER BY CASE f.status WHEN 'stale' THEN 0 WHEN 'unknown' THEN 1 ELSE 2 END,f.checked_at DESC LIMIT 200").all() as Row[];
    const counts: Record<string, number> = {};
    for (const row of rows) counts[String(row.status)] = (counts[String(row.status)] ?? 0) + 1;
    return { counts, items: rows.map((row) => ({ ...row })) };
  } finally { database.close(); }
}

function projects(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  const snapshots = new Map(repositorySnapshots(config).map((item) => [String(item.repository), item]));
  const repositories = rootSpecs(config).filter((spec) => existsSync(resolve(config._workspace_root, spec.path))).map((spec) => { const value = snapshots.get(spec.id) ?? {}; return { id: spec.id, path: spec.path, kind: spec.kind, watch: spec.watch, exists: Boolean(value.exists), is_git: Boolean(value.is_git), branch: value.exists ? String(value.branch || "未检出") : "目录不存在", commit: String(value.commit ?? "").slice(0, 12), dirty: Boolean(value.dirty), ok: value.ok !== false, error: String(value.error ?? "") }; });
  const stats = store.stats();
  const database = store.connect();
  let categories: Array<Record<string, unknown>> = [];
  try {
    categories = (database.prepare("SELECT page_type,COUNT(*) count FROM pages GROUP BY page_type ORDER BY count DESC,page_type").all() as Row[]).map((row) => ({ key: String(row.page_type ?? ""), label: kindLabel(String(row.page_type ?? "")).label, count: Number(row.count ?? 0) }));
  } finally { database.close(); }
  return { workspace: { name: config.workspace?.name ?? "我的知识空间", root: config._workspace_root, root_management: String((config.root_management as Record<string, unknown> | undefined)?.mode ?? "manual") }, repositories, summary: { repositories: repositories.length, git_repositories: repositories.filter((item) => item.is_git).length, dirty_repositories: repositories.filter((item) => item.dirty).length, pages: Number(stats.pages ?? 0), sources: Number(stats.sources ?? 0), claims: Number(stats.claims ?? 0) }, categories };
}

function graph(store: Store, focus?: string | null, limit = 40): Record<string, unknown> {
  const pageLimit = Math.max(1, Math.min(limit, 100));
  const database = store.connect();
  try {
    let slugs: string[];
    if (focus) {
      const exists = database.prepare("SELECT 1 ok FROM pages WHERE slug=?").get(focus) as Row | undefined;
      const neighbors = exists
        ? database.prepare("SELECT to_slug slug FROM edges WHERE from_slug=? UNION SELECT from_slug slug FROM edges WHERE to_slug=? LIMIT ?").all(focus, focus, pageLimit - 1) as Row[]
        : [];
      slugs = exists ? [focus, ...neighbors.map((row) => String(row.slug ?? ""))] : [];
    } else {
      const seedLimit = Math.max(1, Math.ceil(pageLimit / 2));
      const seeds = (database.prepare("SELECT slug FROM pages ORDER BY updated_at DESC,slug LIMIT ?").all(seedLimit) as Row[]).map((row) => String(row.slug ?? ""));
      if (seeds.length === 0) slugs = [];
      else {
        const seedPlaceholders = seeds.map(() => "?").join(",");
        const neighbors = database.prepare(
          `SELECT to_slug slug FROM edges WHERE from_slug IN (${seedPlaceholders})
           UNION SELECT from_slug slug FROM edges WHERE to_slug IN (${seedPlaceholders})
           LIMIT ?`,
        ).all(...seeds, ...seeds, pageLimit - seeds.length) as Row[];
        slugs = [...seeds, ...neighbors.map((row) => String(row.slug ?? ""))];
      }
    }
    slugs = [...new Set(slugs.filter(Boolean))].slice(0, pageLimit);
    if (slugs.length === 0) return { focus: focus ?? null, nodes: [], edges: [] };
    const placeholders = slugs.map(() => "?").join(",");
    const pageRows = database.prepare(`SELECT slug,title,summary,status,page_type,tags_json FROM pages WHERE slug IN (${placeholders})`).all(...slugs) as Row[];
    const edgeRows = database.prepare(`SELECT from_slug,to_slug FROM edges WHERE from_slug IN (${placeholders}) AND to_slug IN (${placeholders})`).all(...slugs, ...slugs) as Row[];
    const nodes = pageRows.sort((left, right) => String(left.slug).localeCompare(String(right.slug))).map((page) => ({ id: String(page.slug), title: String(page.title), summary: String(page.summary), status: String(page.status), status_label: statusLabel(String(page.status)), kind: String(page.page_type), kind_label: kindLabel(String(page.page_type)), focus: String(page.slug) === focus }));
    const directories = new Set(pageRows.filter(page => jsonArray(page.tags_json).includes("system-navigation")).map(page => String(page.slug)));
    const edges = edgeRows.map((edge) => ({ from: String(edge.from_slug), to: String(edge.to_slug), kind: directories.has(String(edge.from_slug)) ? "目录导航" : "关联知识" }));
    return { focus: focus ?? null, nodes, edges };
  } finally { database.close(); }
}

function encodeCursor(item: Record<string, unknown>): string { return Buffer.from(JSON.stringify({ at: item.at, type: item.type, id: item.source_id ?? item.slug ?? "" })).toString("base64url"); }

function timeline(store: Store, limit: number, before: string | null, since: string | null, until: string | null, waiting: boolean): Record<string, unknown> {
  const pageSize = Math.max(1, Math.min(limit, 100));
  let cursor: { at: string; type: string; id: string } | null = null;
  try { cursor = before ? JSON.parse(Buffer.from(before, "base64url").toString("utf8")) : null; } catch { cursor = null; }
  const lower = since && Number.isFinite(Date.parse(since)) ? new Date(Date.parse(since)).toISOString() : null;
  const upper = until && Number.isFinite(Date.parse(until)) ? new Date(Date.parse(until)).toISOString() : null;
  if (lower && upper && lower > upper) throw new Error("timeline from must not be later than timeline to");
  const database = store.connect();
  const items: Array<Record<string, unknown>> = [];
  try {
    if (waiting) {
      database.function("business_wiki_waiting", { deterministic: true }, (status, attempts, hint) =>
        queueSchedule(String(status), Number(attempts), hint) ? 1 : 0);
    }
    const cursorOrder = cursor ? ({ event: 0, source: 1, page: 2 } as Record<string, number>)[cursor.type] ?? 0 : 0;
    const read = (table: "pages" | "sources" | "events", timeColumn: "updated_at" | "created_at", idColumn: "slug" | "id", typeOrder: number, columns: string): Row[] => {
      const clauses: string[] = [];
      const parameters: SQLInputValue[] = [];
      if (waiting) {
        if (table === "pages") return [];
        clauses.push("status IN ('queued','quarantined')",
          `business_wiki_waiting(status,attempts,substr(error,1,${scheduleHintLength}))=1`);
      }
      // Queue and page timestamps use both +00:00 and fractional Z forms.
      if (lower) { clauses.push(`julianday(${timeColumn})>=julianday(?)`); parameters.push(lower); }
      if (upper) { clauses.push(`julianday(${timeColumn})<=julianday(?)`); parameters.push(upper); }
      if (cursor) {
        if (typeOrder < cursorOrder) { clauses.push(`${timeColumn}<=?`); parameters.push(cursor.at); }
        else if (typeOrder > cursorOrder) { clauses.push(`${timeColumn}<?`); parameters.push(cursor.at); }
        else {
          clauses.push(`(${timeColumn}<? OR (${timeColumn}=? AND ${idColumn}<?))`);
          parameters.push(cursor.at, cursor.at, cursor.id);
        }
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      return database.prepare(`SELECT ${columns} FROM ${table} ${where} ORDER BY ${timeColumn} DESC,${idColumn} DESC LIMIT ?`).all(...parameters, pageSize + 1) as Row[];
    };
    for (const row of read("pages", "updated_at", "slug", 2, "slug,title,summary,status,page_type,updated_at")) items.push({ type: "page", title: row.title, detail: row.summary, slug: row.slug, status: row.status, status_label: statusLabel(String(row.status)), kind: row.page_type, kind_label: kindLabel(String(row.page_type)), at: row.updated_at });
    for (const row of read("sources", "created_at", "id", 1, "id,title,kind,status,attempts,available_at,error,created_at,original_uri")) items.push({ type: "source", title: row.title, detail: `${kindLabel(String(row.kind)).label} · ${row.original_uri}`, source_id: row.id, status: row.status, status_label: statusLabel(String(row.status)), queue: queueStatus(row.status, row.attempts, row.available_at, row.error), kind: row.kind, kind_label: kindLabel(String(row.kind)), at: row.created_at });
    for (const row of read("events", "created_at", "id", 0, "id,event_type,status,attempts,available_at,error,created_at,cwd")) items.push({ type: "event", source_id: row.id, title: row.event_type, detail: "对话或后台事件已被记录", status: row.status, status_label: statusLabel(String(row.status)), queue: queueStatus(row.status, row.attempts, row.available_at, row.error), kind: "operation-record", kind_label: kindLabel("operation-record"), at: row.created_at });
  } finally { store.release(database); }
  const order: Record<string, number> = { event: 0, source: 1, page: 2 };
  const identity = (item: Record<string, unknown>): string => String(item.source_id ?? item.slug ?? "");
  // Cursor predicates and ORDER BY use SQLite BINARY collation, including
  // punctuation and case in IDs created at the same instant.
  const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const visible = items.sort((left, right) => binary(String(right.at), String(left.at))
    || (order[String(right.type)] ?? 0) - (order[String(left.type)] ?? 0)
    || binary(identity(right), identity(left))).slice(0, pageSize + 1);
  const hasMore = visible.length > pageSize;
  const page = visible.slice(0, pageSize);
  return { items: page, has_more: hasMore, next_cursor: hasMore && page.length ? encodeCursor(page.at(-1)!) : null, newest_at: page[0]?.at ?? null, oldest_at: page.at(-1)?.at ?? null, filter: { from: lower, to: upper, waiting }, retry_summary: store.retryScheduleSummary() };
}

function writeTarget(config: BusinessWikiConfig, id: string): { write_target: string; target_name: string } {
  const name = config.workspace?.name ?? id;
  return { write_target: sha256(JSON.stringify([id, config._brain_home, name])), target_name: name };
}

type UiInstance = Pick<RegistryEntry, "instance_id" | "workspace_id" | "brain_home" | "workspace_root">;

/** An explicit, initialized home can be opened before install. The temporary
 * selection lives only in this UI process and cannot address another library. */
function uiInstances(explicitHome?: string, selectedId?: string): () => UiInstance[] {
  if (!explicitHome) return activeInstances;
  const config = loadConfig(explicitHome);
  const entry = {
    instance_id: instanceId(config), workspace_id: workspaceId(config),
    brain_home: config._brain_home, workspace_root: config._workspace_root,
  };
  if (entry.instance_id !== selectedId) throw new Error("selected instance changed before UI startup");
  let observedRegistration = false;
  const registered = () => {
    const matches = readRegistry().instances.filter(item =>
      item.instance_id === entry.instance_id || item.brain_home === entry.brain_home);
    if (!matches.length) return false;
    observedRegistration = true;
    const only = matches[0]!;
    if (matches.length !== 1 || only.instance_id !== entry.instance_id || only.brain_home !== entry.brain_home)
      throw new Error("explicit UI selection conflicts with the registered instance");
    if (only.active !== true) throw new Error("explicit UI instance is inactive");
    return true;
  };
  if (registered()) return activeInstances;
  return () => {
    if (!registered() && observedRegistration) return [];
    const current = loadConfig(entry.brain_home);
    if (current._brain_home !== entry.brain_home || instanceId(current) !== entry.instance_id)
      throw new Error("explicit UI instance changed");
    return [entry];
  };
}

function instancesPayload(entries: UiInstance[], selected?: string | null): Record<string, unknown> {
  const instances = entries.flatMap((entry) => { try { const config = loadConfig(entry.brain_home); return [{ ...writeTarget(config, entry.instance_id), instance_id: entry.instance_id, name: config.workspace?.name ?? entry.workspace_id, root: entry.workspace_root, brain_home: entry.brain_home }]; } catch { return []; } });
  const selectedId = selected ? instances.find(item => item.instance_id === selected)?.instance_id ?? "" : instances[0]?.instance_id ?? "";
  return { instances, invalid_workspace: Boolean(selected && !selectedId), selected_instance_id: selectedId, default_instance_id: instances[0]?.instance_id ?? "" };
}

function persistentToken(): string {
  const path = join(machineHome(), "ui-token");
  mkdirSync(machineHome(), { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata) {
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0) throw new Error("unsafe Business Wiki UI token path");
    // A damaged credential must never turn a LAN listener into an
    // unauthenticated session. Preserve the file for its owner.
    const token = metadata.size <= 45 ? readFileSync(path, "utf8").trim() : "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error("Invalid Business Wiki UI token file. Restore the private ui-token file or move it aside before restarting. For local access use --host 127.0.0.1.");
    }
    return token;
  }
  const token = randomBytes(32).toString("base64url");
  atomicWrite(path, `${token}\n`, 0o600);
  return token;
}

function cookie(request: IncomingMessage, name: string): string | null {
  for (const value of (request.headers.cookie ?? "").split(";")) { const [key, ...parts] = value.trim().split("="); if (key === name) return decodeURIComponent(parts.join("=")); }
  return null;
}

function equal(left: string, right: string): boolean { const a = Buffer.from(left); const b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }

function send(response: ServerResponse, status: number, data: Uint8Array | string, type: string, headers: Record<string, string> = {}): void {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  response.writeHead(status, { "content-type": type, "content-length": body.length, "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  response.end(body);
}
function sendJson(response: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}): void { send(response, status, `${JSON.stringify(value)}\n`, "application/json; charset=utf-8", headers); }

async function requestBody(request: IncomingMessage, maximum: number): Promise<Buffer> { return new Promise((resolvePromise, rejectPromise) => { const chunks: Buffer[] = []; let size = 0; request.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maximum) { request.destroy(); rejectPromise(new Error("request body exceeds the safe size limit")); } else chunks.push(chunk); }); request.on("end", () => resolvePromise(Buffer.concat(chunks))); request.on("error", rejectPromise); }); }

export async function serveUi(options: { host?: string; port?: number; strictPort?: boolean; open?: boolean; selectedInstance?: string; explicitHome?: string } = {}): Promise<number> {
  const availableInstances = uiInstances(options.explicitHome, options.selectedInstance);
  const host = options.host ?? "0.0.0.0";
  const remote = !new Set(["127.0.0.1", "::1", "localhost"]).has(host);
  const accessToken = remote ? persistentToken() : null;
  const csrf = randomBytes(32).toString("base64url");
  const sharingCsrf = randomBytes(32).toString("base64url");
  const previewed = new Map<string, number>();
  const deletionPreviews = new Map<string, number>();
  const larkManagers = new Map<string, LarkSharing>();
  const larkBeginTimes = new Map<string, number[]>();
  const initialParent = process.ppid;
  const resolveConfig = (url: URL): { id: string; config: BusinessWikiConfig } | null => {
    const requested = url.searchParams.get("workspace") ?? options.selectedInstance ?? "";
    const entries = availableInstances();
    const entry = requested || url.searchParams.has("workspace") ? entries.find(item => item.instance_id === requested) : entries[0];
    if (!entry) return null;
    return { id: entry.instance_id, config: loadConfig(entry.brain_home) };
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET") {
        const file=uiChunk(url.pathname,["lark-sharing"]);
        if (file) { send(response,200,readFileSync(file),"text/javascript; charset=utf-8"); return; }
      }
      // Self-service authorization does not require the library owner's UI token.
      // It grants no library administration and obtains member identity via native OAuth.
      if (request.method === "GET" && ["/lark-sharing.html", "/lark-sharing.js", "/lark-sharing.css"].includes(url.pathname)) {
        const name = url.pathname.slice(1), type = name.endsWith(".html") ? "text/html; charset=utf-8" : name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8";
        send(response, 200, readFileSync(packageResource("ui", name)), type); return;
      }
      if (request.method === "GET" && url.pathname === "/styles.css") {
        send(response, 200, readFileSync(packageResource("ui", "styles.css")), "text/css; charset=utf-8"); return;
      }
      if (url.pathname.startsWith("/api/lark/")) {
        const requested = url.searchParams.get("workspace") ?? options.selectedInstance;
        const entry = availableInstances().find(item => item.instance_id === requested);
        if (!entry) { sendJson(response, { error: "请从知识库的授权管理入口打开页面" }, 404); return; }
        const config = loadConfig(entry.brain_home);
        let manager = larkManagers.get(entry.instance_id);
        if (!manager) { manager = new LarkSharing(config); larkManagers.set(entry.instance_id, manager); }
        const onboarding = new LarkOnboardingStore(join(manager.root, "onboarding"));
        const resolveOnboardingAccount = (id: string) => manager!.listAccounts().find(account => account.id === id);
        const onboardingResult = (value: Record<string, unknown>) => ({ ...ONBOARDING_OPTIONAL, ...value, enrollment_verified: ["connected", "paused", "disconnected", "empty_selection"].includes(String(value.status)), collection_enabled: Boolean(jsonObject(jsonObject(config.connectors).lark).enabled) });
        if (url.pathname.startsWith("/api/lark/onboarding/")) {
          // A public, capability-only protocol for any CLI. It has no cookie or
          // host identity authority and cannot enroll, manage or collect data.
          const origin = request.headers.origin;
          if (request.method !== "POST" || request.headers["x-business-wiki-oss-onboarding"] !== "1" || request.headers["sec-fetch-site"] === "cross-site" || (origin && new URL(origin).host !== request.headers.host)) { sendJson(response, { error: "invalid onboarding request" }, 403); return; }
          const body = JSON.parse((await requestBody(request, 2048)).toString("utf8")) as Record<string, unknown>;
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "receipt") || (body.receipt !== undefined && (typeof body.receipt !== "string" || !/^[a-f0-9]{64}$/.test(body.receipt)))) { sendJson(response, { error: "invalid onboarding receipt" }, 400); return; }
          const action = url.pathname.slice("/api/lark/onboarding/".length), receipt = body.receipt as string | undefined;
          if (action === "offer" && !receipt) {
            if (!Boolean(jsonObject(jsonObject(config.connectors).lark).enabled)) { sendJson(response, onboardingResult({ status: "collection_disabled" })); return; }
            const key = `onboarding:${entry.instance_id}:${request.socket.remoteAddress ?? "local"}`;
            const recent = (larkBeginTimes.get(key) ?? []).filter(time => Date.now() - time < 60_000);
            if (recent.length >= 20) { sendJson(response, { error: "too many onboarding invitations" }, 429); return; }
            larkBeginTimes.set(key, [...recent, Date.now()]);
            const created = await onboarding.create();
            sendJson(response, onboardingResult({ ...created, status: "invited", created: true })); return;
          }
          if (!receipt || !["offer", "status", "skip"].includes(action)) { sendJson(response, { error: "invalid onboarding operation" }, 400); return; }
          const result = action === "skip" ? await onboarding.skip(receipt, resolveOnboardingAccount) : onboarding.status(receipt, resolveOnboardingAccount);
          sendJson(response, onboardingResult({ ...result })); return;
        }
        const flowCookie = `business_wiki_oss_lark_flow_${entry.instance_id}`;
        const sessionCookie = `business_wiki_oss_lark_member_${entry.instance_id}`;
        const ownToken = cookie(request, sessionCookie) ?? "";
        const cookieHeader = (name: string, value: string, age: number): string => `${name}=${encodeURIComponent(value)}; Path=/api/lark/; HttpOnly; SameSite=Strict; Max-Age=${age}`;
        if (request.method === "GET" && url.pathname === "/api/lark/meta") {
          sendJson(response, { workspace: config.workspace?.name ?? entry.workspace_id, ...manager.providerMetadata(), notice: LARK_SHARING_NOTICE, csrf_token: sharingCsrf, categories: ["private-chat", "documents", "group-chat", "meetings"] }); return;
        }
        if (request.method === "GET" && url.pathname === "/api/lark/me") {
          try {
            const account = manager.sessionAccount(ownToken);
            const memberConfig = { ...config, lark_collector: { ...jsonObject(config.lark_collector), account_namespace: account.legacy ? "" : account.id } };
            let health: Record<string, unknown> = {};
            try { health = collectorHealth(memberConfig, new Store(memberConfig, { readOnly: true }), true); } catch { /* The first collection has not created its ledger yet. */ }
            // A personal session must not disclose the host's selected chat identifiers.
            delete health.group_policy;
            sendJson(response, { signed_in: true, account: manager.publicAccount(account), authorization: manager.authorization(account.id), collection: health, collection_enabled: Boolean(jsonObject(jsonObject(config.connectors).lark).enabled) });
          } catch { sendJson(response, { signed_in: false, account: null }); }
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/lark/pending") {
          const claimValue = cookie(request, flowCookie) ?? "", separator = claimValue.indexOf(".");
          try { sendJson(response, manager.pending(claimValue.slice(0, separator), claimValue.slice(separator + 1))); }
          catch { sendJson(response, { request_id: null }); }
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/lark/qr") {
          const id = url.searchParams.get("request_id") ?? "", claimValue = cookie(request, flowCookie) ?? "";
          if (!/^[a-f0-9]{48}$/.test(id) || !claimValue.startsWith(`${id}.`)) { sendJson(response, { error: "authorization belongs to another browser" }, 401); return; }
          send(response, 200, manager.qr(id, claimValue.slice(id.length + 1)), "image/png"); return;
        }
        if (request.method !== "POST") { sendJson(response, { error: "not found" }, 404); return; }
        const origin = request.headers.origin;
        if ((origin && new URL(origin).host !== request.headers.host) || request.headers["sec-fetch-site"] === "cross-site" || !equal(String(request.headers["x-business-wiki-oss-csrf"] ?? ""), sharingCsrf)) {
          sendJson(response, { error: "invalid sharing request origin" }, 403); return;
        }
        const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>;
        if (Object.keys(body).some(key => !["sharing", "purpose", "request_id", "action", "confirm_shared", "onboarding_receipt"].includes(key))) { sendJson(response, { error: "only the signed-in member's own settings can be managed" }, 400); return; }
        if (body.onboarding_receipt !== undefined && (typeof body.onboarding_receipt !== "string" || !/^[a-f0-9]{64}$/.test(body.onboarding_receipt))) { sendJson(response, { error: "invalid onboarding receipt" }, 400); return; }
        if (url.pathname === "/api/lark/onboarding-confirm") {
          try {
            const result = await onboarding.confirm(String(body.onboarding_receipt ?? ""), manager.sessionAccount(ownToken));
            sendJson(response, onboardingResult({ ...result }));
          } catch { sendJson(response, { error: "请核实本人并使用有效邀请，只能反馈自己的接入状态" }, 401); }
          return;
        }
        if (url.pathname === "/api/lark/begin") {
          const purpose = body.purpose === "manage" ? "manage" : "connect";
          if (purpose === "connect" && body.confirm_shared !== true) { sendJson(response, { error: "请先确认共享知识说明" }, 400); return; }
          const key = `${entry.instance_id}:${request.socket.remoteAddress ?? "local"}`;
          const recent = (larkBeginTimes.get(key) ?? []).filter(time => Date.now() - time < 60_000);
          if (recent.length >= 5) { sendJson(response, { error: "授权请求过于频繁，请稍后重试" }, 429); return; }
          larkBeginTimes.set(key, [...recent, Date.now()]);
          const selection = sharingSelection(body.sharing);
          const previousClaim = cookie(request, flowCookie) ?? "", separator = previousClaim.indexOf(".");
          if (separator > 0) await manager.cancelPending(previousClaim.slice(0, separator), previousClaim.slice(separator + 1));
          const login = await manager.begin(selection, purpose, body.onboarding_receipt as string | undefined);
          sendJson(response, login.result, 200, { "set-cookie": cookieHeader(flowCookie, `${login.result.request_id}.${login.claim}`, 1800) }); return;
        }
        if (url.pathname === "/api/lark/poll") {
          const id = String(body.request_id ?? ""), claimValue = cookie(request, flowCookie) ?? "";
          if (!claimValue.startsWith(`${id}.`) || !/^[a-f0-9]{48}$/.test(id)) { sendJson(response, { error: "请在发起授权的同一浏览器完成验证" }, 401); return; }
          const claim = claimValue.slice(id.length + 1), progress = manager.poll(id, claim);
          if (progress.status === "ready") {
            const session = manager.claimSession(id, claim);
            sendJson(response, { status: "ready", account: session.account, expires_at: session.expires_at }, 200, { "set-cookie": cookieHeader(sessionCookie, session.token, 12 * 3600) });
          } else sendJson(response, progress);
          return;
        }
        if (url.pathname === "/api/lark/update") {
          const action = String(body.action ?? "sharing");
          if (!["sharing", "pause", "resume", "disconnect"].includes(action)) { sendJson(response, { error: "unsupported sharing action" }, 400); return; }
          try {
            if (action === "sharing") {
              const ownAccount = manager.sessionAccount(ownToken), patch = jsonObject(body.sharing);
              const addsSharing = Object.entries(patch).some(([kind, enabled]) => enabled === true && ownAccount.sharing[kind as keyof typeof ownAccount.sharing] !== true);
              if (addsSharing && body.confirm_shared !== true) { sendJson(response, { error: "请先确认新增类别会形成全员可搜索的共享知识" }, 400); return; }
            }
            const account = await manager.updateSession(ownToken, action as "sharing" | "pause" | "resume" | "disconnect", body.sharing ?? {});
            sendJson(response, { account, existing_knowledge_retained: true });
          } catch { sendJson(response, { error: "请先通过飞书核实本人，再修改自己的共享设置" }, 401); }
          return;
        }
        sendJson(response, { error: "not found" }, 404); return;
      }
      const queryToken = url.searchParams.get("t") ?? "";
      let authHeaders: Record<string, string> = {};
      if (accessToken) {
        const cookieToken = cookie(request, "business_wiki_oss_ui_token") ?? "";
        if (queryToken && equal(queryToken, accessToken)) authHeaders = { "set-cookie": `business_wiki_oss_ui_token=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Lax` };
        else if (!equal(cookieToken, accessToken)) { sendJson(response, { error: "Business Wiki UI token required" }, 401); return; }
      }
      if (request.method === "GET" && url.pathname === "/api/update-notice") { requestUpdateNotice(VERSION); sendJson(response, { update: updateNotice(VERSION) }, 200, authHeaders); return; }
      if (request.method === "GET" && url.pathname === "/api/instances") { sendJson(response, { ...instancesPayload(availableInstances(), url.searchParams.get("workspace") ?? options.selectedInstance), csrf_token: csrf }, 200, authHeaders); return; }
      if (request.method === "GET" && ["/", "/index.html", "/app.js", "/styles.css", "/docs.html", "/docs.js", "/docs.css", "/favicon.svg", "/favicon.ico"].includes(url.pathname)) {
        const name = url.pathname === "/" ? "index.html" : url.pathname === "/favicon.ico" ? "favicon.svg" : url.pathname.slice(1);
        const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
        send(response, 200, readFileSync(packageResource("ui", name)), types[extname(name)] ?? "application/octet-stream", authHeaders); return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/chunks/")) {
        const file=uiChunk(url.pathname,["app","docs"]);
        if (file) send(response,200,readFileSync(file),"text/javascript; charset=utf-8",authHeaders);
        else sendJson(response,{error:"静态文件不存在"},404);
        return;
      }
      if (url.searchParams.has("connection") || url.searchParams.has("library")) throw new Error(LOCAL_TARGET_ERROR);
      const ids = url.searchParams.getAll("workspace");
      if (ids.length > 1 || (request.method === "POST" && !ids[0])) {
        sendJson(response, { error: "请先选择唯一的目标知识库，内容尚未提交。" }, 409); return;
      }
      const selected = resolveConfig(url);
      if (!selected) {
        sendJson(response, { error: "原知识库已失效，请刷新并重新选择。", code: "workspace_unavailable" }, 404); return;
      }
      const config = selected.config;
      const verifyTarget = (): boolean => {
        const current = resolveConfig(url);
        if (current && current.id === selected.id && current.config._brain_home === config._brain_home &&
            equal(String(request.headers["x-business-wiki-oss-target"] ?? ""), writeTarget(current.config, current.id).write_target) &&
            writeTarget(config, selected.id).write_target === writeTarget(current.config, current.id).write_target) return true;
        sendJson(response, { error: "保存目标已变更，请保留草稿并重新选择知识库。", code: "workspace_changed" }, 409);
        return false;
      };
      if (url.pathname.startsWith("/api/manage/lark-initial/")) {
        // Host administration is separate from a browser member's OAuth proof.
        // These routes are deliberately after the private UI authentication gate.
        const requested = url.searchParams.get("workspace") ?? options.selectedInstance;
        if (!requested || requested !== selected.id) { sendJson(response, { error: "请从目标知识库管理页进入初始账号管理" }, 404); return; }
        const manager = new LarkSharing(config), operation = url.pathname.slice("/api/manage/lark-initial/".length);
        if (request.method === "GET" && operation === "meta") {
          sendJson(response, { workspace: config.workspace?.name ?? selected.id, configured: true, csrf_token: csrf, notice: LARK_SHARING_NOTICE, management_authority: "host-initial-account" }, 200, authHeaders); return;
        }
        if (request.method === "GET" && operation === "me") {
          const initial = await manager.initialAccountStatus();
          let collection: Record<string, unknown> = {};
          if (initial.account) try {
            const account = initial.account as Record<string, unknown>;
            const namespace = account.legacy === true ? "" : String(account.account_id);
            const memberConfig = { ...config, lark_collector: { ...jsonObject(config.lark_collector), account_namespace: namespace } };
            collection = collectorHealth(memberConfig, new Store(memberConfig, { readOnly: true }), true);
          } catch { /* A new collector may not have created a ledger yet. */ }
          sendJson(response, { ...initial, signed_in: Boolean(initial.account), collection }, 200, authHeaders); return;
        }
        if (request.method !== "POST" || operation !== "update") { sendJson(response, { error: "not found" }, 404); return; }
        const origin = request.headers.origin;
        if (!equal(String(request.headers["x-business-wiki-oss-csrf"] ?? ""), csrf) || request.headers["sec-fetch-site"] === "cross-site" || (origin && new URL(origin).host !== request.headers.host)) { sendJson(response, { error: "invalid initial account management origin" }, 403); return; }
        const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>;
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["action", "sharing", "confirm_shared"].includes(key))) { sendJson(response, { error: "只能管理此知识库的初始账号，不能指定其他成员" }, 400); return; }
        const action = String(body.action ?? "");
        if (!["sharing", "pause", "resume", "disconnect"].includes(action)) { sendJson(response, { error: "unsupported initial account action" }, 400); return; }
        if (action === "sharing") {
          const patch = sharingSelection(body.sharing, true);
          if (!Object.keys(patch).length) { sendJson(response, { error: "请选择要修改的共享类别" }, 400); return; }
          const initial = await manager.initialAccountStatus(), previous = jsonObject(jsonObject(initial.account).sharing);
          if (Object.entries(patch).some(([kind, enabled]) => enabled && previous[kind] !== true) && body.confirm_shared !== true) { sendJson(response, { error: "请先确认新增类别会形成全员可搜索的共享知识" }, 400); return; }
        }
        const account = await manager.updateInitialAccount(action as "sharing" | "pause" | "resume" | "disconnect", body.sharing ?? {});
        sendJson(response, { account, management_authority: "host-initial-account", existing_authorization_preserved: true, existing_knowledge_retained: true, oauth_started: false }, 200, authHeaders); return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/source-media/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/source-media/".length));
        const store = new Store(config, { readOnly: false }); store.initialize();
        const path = await ensureSourceMaterialized(config, store, id);
        if (!path) throw new Error("evidence media is missing");
        const metadata = lstatSync(path); if (metadata.size > 32 * 1024 * 1024) throw new Error("evidence media exceeds UI preview limit");
        const database = store.connect(); let type = "application/octet-stream"; try { type = String((database.prepare("SELECT media_type FROM sources WHERE id=?").get(id) as Row | undefined)?.media_type ?? type); } finally { database.close(); }
        send(response, 200, readFileSync(path), type, authHeaders); return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/api/")) {
        const writableSearch = url.pathname === "/api/search";
        const store = new Store(config, { readOnly: !writableSearch }); if (writableSearch) store.initialize();
        let payload: unknown;
        if (url.pathname === "/api/overview") payload = { ...overview(config, store), instance_id: selected.id, ...writeTarget(config, selected.id),
          serving: { pid: process.pid, port: request.socket.localPort, requested_port: requestedPort,
            port_fallback: requestedPort !== 0 && request.socket.localPort !== requestedPort, entry: process.argv[1],
            launch: process.env.INVOCATION_ID ? "systemd" : process.env.TMUX ? "tmux" : "foreground" } };
        else if (url.pathname === "/api/pages") payload = pagesPayload(store, url.searchParams.get("type"), Number(url.searchParams.get("limit") ?? 60), Number(url.searchParams.get("offset") ?? 0), url.searchParams.get("before"));
        else if (url.pathname === "/api/search") {
          const args=queryParameters(url.searchParams);
          if (!String(args.query).trim()) payload={query:"",pages:[],sources:[],total:0};
          else {
            payload = { ...searchPayload(store, args), local: true };
          }
        }
        else if (url.pathname === "/api/value") payload = knowledgeValueReport(store, Number(url.searchParams.get("days") ?? 30));
        else if (url.pathname === "/api/digest") payload = buildDigest(store, Number(url.searchParams.get("days") ?? 7));
        else if (url.pathname === "/api/runbooks") {
          const query = (url.searchParams.get("q") ?? "").trim();
          payload = query
            ? suggestRunbooks(store, query, Number(url.searchParams.get("limit") ?? 20))
            : listRunbooks(store, Number(url.searchParams.get("limit") ?? 20));
        }
        else if (url.pathname === "/api/freshness") payload = freshness(store);
        else if (url.pathname === "/api/projects") payload = projects(config, store);
        else if (url.pathname.startsWith("/api/source-citations/")) {
          if (!ids[0] || ids[0] !== selected.id) {
            sendJson(response, { error: "请先选择原知识库，再打开引用列表。" }, 400);
            return;
          }
          const id = decodeURIComponent(url.pathname.slice("/api/source-citations/".length));
          payload = sourcePages(store, sourcePageParameters(id, url.searchParams));
        }
        else if (url.pathname.startsWith("/api/source/")) {
          const id = decodeURIComponent(url.pathname.slice("/api/source/".length));
          payload = readDetail(store, url, view => ({
            ...sourcePayload(view, id, Number(url.searchParams.get("offset") ?? 0), url.searchParams.get("position")),
            can_list_source_pages: true,
          }));
        }
        else if (url.pathname === "/api/coverage") payload = sourceCoverageReport(store);
        else if (url.pathname.startsWith("/api/page-comparison/")) {
          const generations = url.searchParams.getAll("generation");
          if (!ids[0] || generations.length !== 1 || !generations[0] ||
              [...url.searchParams.keys()].some(key => !["generation","workspace"].includes(key))) {
            sendJson(response, { error: "请从原知识库的当前详情重新打开对照。" }, 400);
            return;
          }
          payload = comparePage(store, decodeURIComponent(url.pathname.slice("/api/page-comparison/".length)), generations[0]);
        }
        else if (url.pathname.startsWith("/api/page/")) payload = readDetail(store,url,view=>pagePayload(view,decodeURIComponent(url.pathname.slice("/api/page/".length))));
        else if (url.pathname === "/api/timeline") payload = store.readSnapshot(view => timeline(view, Number(url.searchParams.get("limit") ?? 40), url.searchParams.get("before"), url.searchParams.get("from"), url.searchParams.get("to"), url.searchParams.get("waiting") === "1"));
        else if (url.pathname === "/api/graph") payload = graph(store, url.searchParams.get("focus"));
        else if (url.pathname === "/api/health") { const stats = store.stats(); payload = { health: health(config, store),maintenance: maintenanceStatus(store), queue: stats.queue ?? {}, metrics: { sources: stats.sources, events: stats.events, pages: stats.pages, claims: stats.claims } }; }
        else if (url.pathname === "/api/exchange") { const stats = store.stats(); payload = { format: "Business Wiki .bwk", format_version: 1, counts: { sources: stats.sources, events: stats.events, pages_snapshot: stats.pages }, limits: { package_bytes: MAX_PACKAGE_BYTES, clipboard_package_bytes: 24 * 1024 * 1024 }, policy: ["导出包含原始证据，请只交给可信接收者。", "导入默认只预览，确认后只追加证据。", "重复证据自动去重，不可变 ID 冲突会阻止导入。"], csrf_token: csrf }; }
        else if (url.pathname === "/api/storage") payload=await storageFootprint(store);
        else if (url.pathname === "/api/manage") payload = management(config, store);
        else throw new Error("API endpoint not found");
        sendJson(response, payload, 200, authHeaders); return;
      }
      if (request.method === "POST" && url.pathname.startsWith("/api/")) {
        const origin = request.headers.origin;
        if (request.headers["sec-fetch-site"] === "cross-site" || (origin && (!URL.canParse(origin) || new URL(origin).host !== request.headers.host)) ||
            !equal(String(request.headers["x-business-wiki-oss-csrf"] ?? ""), csrf)) {
          sendJson(response, { error: "invalid Business Wiki CSRF token or origin" }, 403); return;
        }
        if (url.pathname.startsWith("/api/manage/") && !verifyTarget()) return;
        const store = new Store(config, { readOnly: false }); store.initialize();
        if (url.pathname === "/api/query-interaction") {
          const body=jsonObject((await requestBody(request,8192)).toString("utf8"));
          if (!verifyTarget()) return;
          sendJson(response,recordInteraction(store,String(body.query_id ?? ""),String(body.kind ?? ""),String(body.target ?? ""),"ui"));
          return;
        }
        if (url.pathname === "/api/feedback") {
          const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>;
          if (request.headers["x-business-wiki-oss-target"] !== undefined && !verifyTarget()) return;
          sendJson(response, store.recordFeedback(String(body.query_id ?? ""), String(body.rating ?? ""), String(body.note ?? ""), "ui"));
          return;
        }
        if (url.pathname === "/api/exchange/export") {
          const body = jsonObject((await requestBody(request,65_536)).toString("utf8"));
          if(!verifyTarget()) return;
          const raw = await buildPackage(config,store);
          const knowledgePackage = await readPackage(raw);
          if(!verifyTarget()) return;
          if (body.mode==="clipboard") {
            sendJson(response,{clipboard:clipboardText(raw),package_id:knowledgePackage.manifest.package_id,
              package_sha256:knowledgePackage.sha256,size_bytes:raw.byteLength,counts:knowledgePackage.manifest.counts});
          } else send(response,200,raw,"application/vnd.business-wiki.package+zip",{
            "content-disposition":`attachment; filename="business-wiki-oss-${String(knowledgePackage.manifest.created_at).slice(0,10)}.bwk"`});
          return;
        }
        if (url.pathname === "/api/exchange/import/preview" || url.pathname === "/api/exchange/import/apply") {
          const raw=await requestBody(request,MAX_PACKAGE_BYTES);
          if(!verifyTarget()) return;
          const knowledgePackage=await readPackage(request.headers["content-type"]?.startsWith("text/plain")?raw.toString("utf8"):raw);
          if(!verifyTarget()) return;
          for(const [key,seen] of previewed) if(Date.now()-seen>15*60_000) previewed.delete(key);
          const identity=`${selected.id}:${writeTarget(config,selected.id).write_target}:${knowledgePackage.sha256}:`;
          if(url.pathname.endsWith("/preview")) {
            const plan=previewPackage(store,knowledgePackage);
            if(plan.safe_to_apply) previewed.set(identity+plan.preview_id,Date.now());
            sendJson(response,{preview_only:true,...plan});
          } else {
            const expected=url.searchParams.get("sha256");
            const plan=url.searchParams.get("preview") ?? "";
            if(!plan || expected!==knowledgePackage.sha256 || !previewed.has(identity+plan))
              throw new Error("导入前请先在本库预览同一份知识包，预览有效期为 15 分钟。");
            const result=await applyPackage(config,store,knowledgePackage,expected,plan);
            previewed.delete(identity+plan);
            sendJson(response,result);
          }
          return;
        }
        if (url.pathname === "/api/manage/correct") {
          const body = JSON.parse((await requestBody(request, 2_100_000)).toString("utf8")) as Record<string, unknown>;
          if (!verifyTarget()) return;
          if (typeof body.text !== "string" || typeof body.content_hash !== "string" || !body.content_hash || (body.claim !== undefined && typeof body.claim !== "number")) throw new Error("请填写纠正内容并核对页面版本。");
          sendJson(response, { source: proposeCorrection(store, String(body.slug), body.text, body.content_hash,
            body.claim === undefined ? undefined : Number(body.claim)), queue: store.queueCounts() });
          return;
        }
        if (url.pathname === "/api/manage/add-text") {
          const body = JSON.parse((await requestBody(request, 2_100_000)).toString("utf8")) as Record<string, unknown>;
          if (!verifyTarget()) return;
          const title = String(body.title ?? "").trim(); const text = String(body.text ?? "");
          if (!title || !text.trim()) throw new Error("knowledge title and text are required");
          sendJson(response, { source: await addText(config, store, text, title, String(body.kind ?? "note")), queue: store.queueCounts() }); return;
        }
        if (url.pathname === "/api/manage/add-file") {
          const filename = String(url.searchParams.get("filename") ?? "").trim();
          if (!filename) throw new Error("uploaded filename is required");
          const maximum = Math.min(Number((config.ingest as Record<string, unknown> | undefined)?.max_source_bytes ?? 100 * 1024 * 1024), 32 * 1024 * 1024);
          const raw = await requestBody(request, maximum);
          if (!verifyTarget()) return;
          const source = await addUploadedBytes(config, store, raw, filename, { ...(url.searchParams.get("title") ? { title: url.searchParams.get("title")! } : {}), kind: url.searchParams.get("kind") ?? "document" });
          sendJson(response, { source, queue: store.queueCounts() }); return;
        }
        if (url.pathname === "/api/manage/source/delete/preview" || url.pathname === "/api/manage/source/delete/apply") {
          const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>;
          if (!verifyTarget()) return;
          const sourceId = String(body.source_id ?? ""); const key = `${writeTarget(config, selected.id).write_target}:${sourceId}`;
          if (url.pathname.endsWith("/preview")) { deletionPreviews.delete(key); const plan = previewSourceDeletion(store, sourceId); if (plan.safe_to_apply) deletionPreviews.set(key, Date.now()); sendJson(response, { preview_only: true, ...plan }); }
          else { const seen = deletionPreviews.get(key); if (!seen || Date.now() - seen > 15 * 60_000) throw new Error("source deletion requires a recent safe preview"); const result = deleteSource(config, store, sourceId); deletionPreviews.delete(key); sendJson(response, result); }
          return;
        }
        if (url.pathname === "/api/manage/worker/wake") { sendJson(response, { ...requestWorkerRun(config), queue: store.queueCounts() }); return; }
        if (url.pathname === "/api/manage/lark") { const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>; sendJson(response, await setLarkEnabled(config, Boolean(body.enabled))); return; }
        if (url.pathname === "/api/manage/agent/provider") { const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>; const provider = String(body.provider ?? ""); if (!new Set(["auto", "traex", "codex", "claude"]).has(provider)) throw new Error("provider must be auto, traex, codex, or claude"); sendJson(response, await setAgentProvider(config, provider as "auto" | "traex" | "codex" | "claude")); return; }
        if (url.pathname === "/api/manage/agent/model") { const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>; const adapter = String(body.adapter ?? "") as AgentAdapter; const mode = String(body.mode ?? "inherit"); const model = String(body.model ?? "").trim(); if (!new Set(["inherit", "explicit"]).has(mode)) throw new Error("model mode must be inherit or explicit"); if (mode === "explicit" && !model) throw new Error("explicit model mode requires a model identifier"); sendJson(response, await setAgentModel(config, adapter, mode === "explicit" ? model : null)); return; }
        if (url.pathname === "/api/manage/agent/environment/variable") {
          const body = JSON.parse((await requestBody(request, 4_500_000)).toString("utf8")) as Record<string, unknown>;
          const action = String(body.action ?? "set"); const scope = String(body.scope ?? ""); const name = String(body.name ?? "");
          if (action === "set") sendJson(response, setAgentEnvironmentVariable(config, scope, name, String(body.value ?? ""), body.secret !== false));
          else if (action === "set-many") sendJson(response, setAgentEnvironmentVariables(config, scope, Array.isArray(body.variables) ? body.variables : []));
          else if (action === "clear") sendJson(response, clearAgentEnvironmentVariables(config, scope));
          else if (action === "remove") sendJson(response, removeAgentEnvironmentVariable(config, scope, name));
          else throw new Error("environment variable action must be set, set-many, clear, or remove");
          return;
        }
        if (url.pathname === "/api/manage/agent/environment/resolver") {
          const body = JSON.parse((await requestBody(request, 100_000)).toString("utf8")) as Record<string, unknown>;
          const action = String(body.action ?? "set"); const scope = String(body.scope ?? "");
          if (action === "set") sendJson(response, setAgentEnvironmentResolver(config, scope, String(body.executable ?? ""), Array.isArray(body.args) ? body.args.map(String) : [], Number(body.timeout_seconds ?? 5)));
          else if (action === "clear") sendJson(response, clearAgentEnvironmentResolver(config, scope));
          else throw new Error("environment resolver action must be set or clear");
          return;
        }
        if (url.pathname === "/api/manage/agent/environment/clear") { const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>; sendJson(response, clearAgentEnvironmentScope(config, String(body.scope ?? ""))); return; }
        if (url.pathname === "/api/manage/agent/environment/test") { const body = JSON.parse((await requestBody(request, 16_384)).toString("utf8")) as Record<string, unknown>; const adapter = String(body.adapter ?? "") as AgentAdapter; if (adapter !== "traex" && adapter !== "codex" && adapter !== "claude") throw new Error("environment test adapter must be traex, codex, or claude"); sendJson(response, await testAgentEnvironment(config, adapter)); return; }
        throw new Error("API endpoint not found");
      }
      sendJson(response, { error: "not found" }, 404);
    } catch (error) { sendJson(response, { error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 2000) }, 400); }
  });
  const requestedPort = options.port ?? 8765;
  let preferred = requestedPort === 0 ? 0 : Math.max(1, Math.min(requestedPort, 65_535));
  let listening = false;
  while (!listening) {
    try { await new Promise<void>((resolvePromise, rejectPromise) => { const onError = (error: NodeJS.ErrnoException): void => { server.off("listening", onListening); rejectPromise(error); }; const onListening = (): void => { server.off("error", onError); resolvePromise(); }; server.once("error", onError); server.once("listening", onListening); server.listen(preferred, host); }); listening = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.strictPort || preferred >= 65_535) throw error; preferred += 1; }
  }
  const address = server.address() as AddressInfo;
  const displayHost = host === "0.0.0.0" ? Object.values(networkInterfaces()).flat().find((item) => item?.family === "IPv4" && !item.internal)?.address ?? "127.0.0.1" : host === "::" ? "127.0.0.1" : host;
  // Node accepts bare IPv6 addresses for listen(), while URLs require brackets.
  const launchHost = displayHost.includes(":") ? `[${displayHost}]` : displayHost;
  const launchUrl = new URL(`http://${launchHost}:${address.port}/`);
  if (accessToken) launchUrl.searchParams.set("t", accessToken);
  if (options.selectedInstance) launchUrl.searchParams.set("workspace", options.selectedInstance);
  const url = launchUrl.toString();
  process.stdout.write(`${JSON.stringify({ status: "ready", url, host, requested_port: requestedPort, port: address.port,
    port_fallback: requestedPort !== 0 && address.port !== requestedPort, pid: process.pid, entry: process.argv[1], auth: accessToken ? "token" : "loopback", selected_instance_id: options.selectedInstance ?? null })}\n`);
  if (options.open) { const opener = platform() === "darwin" ? "open" : platform() === "win32" ? "cmd" : "xdg-open"; const args = platform() === "win32" ? ["/c", "start", "", url] : [url]; spawn(opener, args, { detached: true, stdio: "ignore" }).unref(); }
  server.once("close", () => { for (const manager of larkManagers.values()) manager.close(); });
  const parentTimer = setInterval(() => { if (process.ppid === 1 || (initialParent > 1 && process.ppid !== initialParent)) server.close(); }, 5_000); parentTimer.unref();
  let code = 0;
  const close = (): void => { server.close(); };
  const interrupt = (): void => { code = 130; close(); };
  await new Promise<void>(done => {
    process.once("SIGINT", interrupt); process.once("SIGTERM", close);
    server.once("close", done);
  });
  process.off("SIGINT", interrupt); process.off("SIGTERM", close);
  clearInterval(parentTimer);
  return code;
}
