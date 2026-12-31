import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { AgentRunner } from "./agent.js";
import { pathContains } from "./config.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { redactEvidence } from "./storage-policy.js";
import type { Store } from "./store.js";
import { sha256, stableJson } from "./util.js";
import { ValidationError, validateWithSchema } from "./validation.js";
import { isUpdatePreempted } from "./update-intent.js";

type ObjectValue = Record<string, unknown>;
export type OutcomeStatus = "helped" | "partial" | "adopted" | "not_helped" | "misled" | "unknown";
export interface OutcomeEvidence {
  kind: "adoption" | "verification" | "contradiction";
  page_slug: string;
  record_id: string;
  quote: string;
}
export interface QueryOutcome {
  query_id: string;
  event_id: string;
  status: OutcomeStatus;
  reason: string;
  page_slugs: string[];
  evidence: OutcomeEvidence[];
  method: string;
  evaluated_at: string;
}
export interface TranscriptRecord {
  id: string;
  role: "assistant" | "user" | "tool_call" | "tool_result";
  text: string;
  timestamp: string;
  truncated?: boolean;
}
export interface OutcomePacket {
  query_id: string;
  query: string;
  page_slugs: string[];
  retrieval: TranscriptRecord;
  subsequent: TranscriptRecord[];
  coverage: { total_records: number; included_records: number; omitted_records: number; truncated_records: number };
}

const EVIDENCE_GAP = "\n[... omitted transcript text ...]\n";

function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function parse(value: unknown): unknown { try { return JSON.parse(String(value)); } catch { return null; } }
function strings(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }

/** Parse structured message/tool records only. Quoted JSON and reasoning are not tool evidence. */
export function parseOutcomeTranscript(content: string, baseOffset = 0): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  let offset = baseOffset;
  for (const line of content.split("\n")) {
    const value = object(parse(line));
    const row = value.type === "response_item" ? object(value.payload) : value;
    const message = object(row.message);
    const timestamp = string(value.timestamp);
    let part = 0;
    const add = (role: TranscriptRecord["role"], text: string) => {
      if (!text.trim()) return;
      // Historical JSON responses placed trace_id after a potentially long
      // context. Keep both ends, never joining separated quotations.
      const safe = redactEvidence(text);
      const clipped = safe.length > 64_000;
      records.push({ id: `byte:${offset}:${part++}`, role, timestamp,
        text: clipped ? safe.slice(0, 48_000) + EVIDENCE_GAP + safe.slice(-16_000 + EVIDENCE_GAP.length) : safe,
        ...(clipped ? { truncated: true } : {}) });
    };
    if (row.type === "function_call" || row.type === "custom_tool_call") add("tool_call", `${string(row.name)}\n${string(row.arguments || row.input)}`);
    else if (row.type === "function_call_output" || row.type === "custom_tool_call_output") add("tool_result", typeof row.output === "string" ? row.output : JSON.stringify(row.output ?? ""));
    else if (row.type === "message" || row.type === "assistant" || row.type === "user" || ["assistant", "user", "tool"].includes(string(row.role))) {
      const role = string(row.role || message.role || row.type);
      // Never expose hidden reasoning to the value evaluator.
      if (row.channel === "analysis" || role === "system" || role === "developer") { offset += Buffer.byteLength(line) + 1; continue; }
      const content = row.content ?? message.content;
      if (typeof content === "string" && ["assistant", "user", "tool"].includes(role)) add(role === "tool" ? "tool_result" : role as "assistant" | "user", content);
      else if (Array.isArray(content)) {
        for (const raw of content) {
          const block = object(raw);
          if (block.type === "tool_use") add("tool_call", `${string(block.name)}\n${JSON.stringify(block.input)}`);
          else if (block.type === "tool_result") add("tool_result", typeof block.content === "string" ? block.content : JSON.stringify(block.content));
          else if (["text", "input_text", "output_text"].includes(string(block.type)) && ["assistant", "user"].includes(role)) add(role as "assistant" | "user", string(block.text));
        }
      }
    }
    offset += Buffer.byteLength(line) + 1;
  }
  return records;
}

/** Only owner-controlled regular files in existing capture/workspace roots may be read. */
export function readOutcomeTranscript(config: BusinessWikiConfig, path: string, maxBytes = 4 * 1024 * 1024,
  expectedSession?: string, scan?: { before: number }): TranscriptRecord[] {
  const absolute = resolve(path);
  const real = realpathSync(absolute);
  const roots = [config._workspace_root, join(homedir(), ".codex", "sessions"), join(homedir(), ".claude", "projects"), join(homedir(), ".trae"), join(homedir(), ".traex")];
  const allowed = roots.some(root => {
    try { return pathContains(realpathSync(root), real); }
    catch { return false; }
  });
  if (!allowed) throw new Error("transcript is outside capture roots");
  const metadata = lstatSync(absolute);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (process.getuid && metadata.uid !== process.getuid())) throw new Error("unsafe transcript file");
  const descriptor = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    if (opened.ino !== metadata.ino || opened.dev !== metadata.dev) throw new Error("transcript identity changed");
    const header = Buffer.alloc(Math.min(opened.size, 8192));
    readSync(descriptor, header, 0, header.length, 0);
    for (const line of header.toString("utf8").split("\n")) {
      const row = object(parse(line));
      const session = row.type === "session_meta" ? string(object(row.payload).id) : string(row.sessionId || row.session_id);
      if (expectedSession && session && session !== expectedSession) throw new Error("transcript belongs to a different session");
    }
    const end = scan && scan.before > 0 ? Math.min(opened.size, scan.before) : opened.size;
    const size = Math.min(end, maxBytes);
    const start = end - size;
    // Resume into older records, overlapping the boundary for split JSONL
    // lines. Never splice disconnected windows into one evidence packet.
    if (scan) scan.before = start ? start + Math.floor(size / 8) : 0;
    const bytes = Buffer.alloc(size);
    const read = readSync(descriptor, bytes, 0, size, start);
    const first = start ? bytes.indexOf(10) + 1 : 0;
    const last = end < opened.size ? bytes.lastIndexOf(10) + 1 : read;
    if ((start && !first) || last <= first) return [];
    return parseOutcomeTranscript(bytes.subarray(first, last).toString("utf8"), start + first);
  } finally { closeSync(descriptor); }
}

function codexTranscript(session: string, createdAt: string): string | null {
  if (!/^[a-f0-9-]{36}$/i.test(session)) return null;
  const root = join(homedir(), ".codex", "sessions");
  const dates = new Set<number>([Date.parse(createdAt), Number.parseInt(session.replaceAll("-", "").slice(0, 12), 16)]);
  for (let day = 0; day < 45; day += 1) dates.add(Date.now() - day * 86_400_000);
  // Session folders can use the host's local date while receipts use UTC.
  for (const date of [...dates]) { dates.add(date - 86_400_000); dates.add(date + 86_400_000); }
  for (const date of dates) {
    if (!Number.isFinite(date) || date < Date.UTC(2020, 0, 1) || date > Date.now() + 86_400_000) continue;
    const day = new Date(date).toISOString().slice(0, 10).split("-");
    const directory = join(root, ...day);
    if (!existsSync(directory)) continue;
    const name = readdirSync(directory).find(name => name.endsWith(`-${session}.jsonl`));
    if (name) return join(directory, name);
  }
  return null;
}

/** A real retrieval receipt anchors the window. Stop at the next user turn. */
export function outcomePacket(query: { id: string; query: string; pages: string[]; createdAt?: string }, records: TranscriptRecord[], endedAt: string): OutcomePacket | null {
  const anchor = records.findIndex(record => {
    if (record.role !== "tool_result" || !record.text.includes(query.id) || !/Trace:|trace_id/i.test(record.text)) return false;
    const age = Date.parse(record.timestamp) - Date.parse(query.createdAt ?? "");
    return !Number.isFinite(age) || (age >= -2000 && age <= 120_000);
  });
  if (anchor < 0) return null;
  const window: TranscriptRecord[] = [];
  for (const record of records.slice(anchor + 1)) {
    if (record.timestamp && Date.parse(record.timestamp) > Date.parse(endedAt) + 1000) break;
    window.push(record);
    if (record.role === "user") break;
  }
  // Long intermediate searches/reads must not consume the budget before the
  // actual action and final validation. Keep both ends of the task window,
  // then allocate a bounded excerpt to every selected structured record.
  const selected = window.length <= 80 ? window : [...window.slice(0, 20), ...window.slice(-60)];
  // Leave short verification outputs intact. Only long records share the
  // remaining space; equal per-record slices would waste space on short rows
  // while needlessly cutting a medium-sized final result in half.
  let lower = 0;
  let upper = 40_000;
  while (lower < upper) {
    const candidate = Math.ceil((lower + upper) / 2);
    if (selected.reduce((sum, record) => sum + Math.min(record.text.length, candidate), 0) <= 40_000) lower = candidate;
    else upper = candidate - 1;
  }
  const perRecord = lower;
  const subsequent = selected.map(record => {
    if (record.text.length <= perRecord) return record;
    const available = perRecord - EVIDENCE_GAP.length;
    const head = Math.floor(available * 0.4);
    return { ...record, truncated: true, text: record.text.slice(0, head) + EVIDENCE_GAP + record.text.slice(-(available - head)) };
  });
  return { query_id: query.id, query: query.query, page_slugs: query.pages, retrieval: records[anchor]!, subsequent,
    coverage: { total_records: window.length, included_records: subsequent.length, omitted_records: window.length - subsequent.length, truncated_records: subsequent.filter(record => record.truncated).length } };
}

/** Model judgments must cite exact post-retrieval records; a self-report cannot prove success. */
export function validateOutcome(value: ObjectValue, packet: OutcomePacket): void {
  if (value.query_id !== packet.query_id) throw new Error("outcome query differs from the receipt");
  const pages = strings(value.page_slugs);
  if (new Set(pages).size !== pages.length || pages.some(slug => !packet.page_slugs.includes(slug) || !packet.retrieval.text.includes(slug))) throw new Error("outcome cites an unselected or undelivered knowledge page");
  const records = new Map(packet.subsequent.map(record => [record.id, record]));
  const evidence = Array.isArray(value.evidence) ? value.evidence as OutcomeEvidence[] : [];
  for (const [index, item] of evidence.entries()) {
    const record = records.get(item.record_id);
    if (!record || !item.quote || item.quote.includes(EVIDENCE_GAP.trim()) || !record.text.includes(item.quote) || !pages.includes(item.page_slug)) {
      const reference = record ? `r${packet.subsequent.indexOf(record) + 1}` : "an unknown record";
      throw new Error(`outcome evidence is not an exact subsequent record: evidence[${index}] must cite a selected page and a contiguous, unchanged quote from ${reference}`);
    }
    if (item.kind === "adoption" && !["assistant", "tool_call"].includes(record.role)) throw new Error(`retrieval output is not adoption evidence: evidence[${index}] has role ${record.role}; adoption requires assistant or tool_call`);
    if (["verification", "contradiction"].includes(item.kind) && !["user", "tool_result"].includes(record.role)) throw new Error("an assistant self-report cannot verify an outcome");
  }
  const adopted = pages.length > 0 && pages.every(slug => evidence.some(item => item.kind === "adoption" && item.page_slug === slug));
  const status = string(value.status);
  if (["helped", "partial", "adopted", "misled"].includes(status) && !adopted) throw new Error("positive outcome lacks adoption evidence");
  const order = new Map(packet.subsequent.map((record, i) => [record.id, i]));
  const confirmed = (slug: string, kind: OutcomeEvidence["kind"]) => evidence.some(result =>
    result.page_slug === slug && result.kind === kind && evidence.some(use =>
      use.page_slug === slug && use.kind === "adoption" && order.get(use.record_id)! < order.get(result.record_id)!));
  if (["helped", "partial"].includes(status) && (!pages.every(slug => confirmed(slug, "verification")) ||
      evidence.some(item => item.kind === "contradiction"))) throw new Error("helpful outcome lacks independent result evidence for each use or contains a contradiction");
  if (status === "misled" && !pages.every(slug => confirmed(slug, "contradiction"))) throw new Error("misleading outcome requires a contradiction after adoption");
  if (status === "not_helped" && (!pages.length || !pages.every(slug => evidence.some(item => item.kind === "contradiction" && item.page_slug === slug)))) throw new Error("negative outcome lacks a related contradiction");
  if (status === "unknown" && (pages.length || evidence.length)) throw new Error("unknown outcome cannot attribute a page");
}

export function queryOutcomes(store: Store, since: string): Map<string, QueryOutcome> {
  const database = store.connect();
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='query_outcomes'").get()) return new Map();
    const rows = database.prepare("SELECT o.* FROM query_outcomes o JOIN query_log q ON q.id=o.query_id WHERE q.created_at>=?").all(since) as ObjectValue[];
    return new Map(rows.map(row => [String(row.query_id), {
      query_id: String(row.query_id), event_id: String(row.event_id), status: row.status as OutcomeStatus,
      reason: String(row.reason), page_slugs: strings(parse(row.page_slugs_json)), evidence: parse(row.evidence_json) as OutcomeEvidence[],
      method: String(row.method), evaluated_at: String(row.evaluated_at),
    }]));
  } finally { database.close(); }
}

/** Short transport keys avoid asking a model to transcribe opaque UUIDs.
 * Binding is exact, never fuzzy; persistence always uses the original trace. */
export function bindOutcomeBatch(raw: ObjectValue, packets: OutcomePacket[]): ObjectValue[] {
  const keys = new Map<string, OutcomePacket>();
  packets.forEach((packet, index) => { keys.set(`case-${index + 1}`, packet); keys.set(packet.query_id, packet); });
  if (!Array.isArray(raw.outcomes) || raw.outcomes.length !== packets.length) throw new Error("outcome batch omitted or repeated a query");
  const outcomes = raw.outcomes.map(value => {
    const outcome = object(value);
    const packet = keys.get(String(outcome.query_id));
    if (!packet) throw new Error("outcome references an unknown query key");
    const references = new Map<string, string>();
    packet.subsequent.forEach((record, index) => { references.set(`r${index + 1}`, record.id); references.set(record.id, record.id); });
    const evidence = Array.isArray(outcome.evidence) ? outcome.evidence.map(raw => {
      const item = object(raw);
      const recordId = references.get(String(item.record_id));
      if (!recordId) throw new Error("outcome references an unknown record key");
      return { ...item, record_id: recordId };
    }) : [];
    const bound = { ...outcome, query_id: packet.query_id, evidence };
    validateOutcome(bound, packet);
    return bound;
  });
  if (new Set(outcomes.map(row => row.query_id)).size !== packets.length) throw new Error("outcome batch repeated a query");
  return outcomes;
}

function checkedOutcomeBatch(raw: ObjectValue, packets: OutcomePacket[], config: BusinessWikiConfig): { outcomes: ObjectValue[]; rejected: string[]; errors: string[] } {
  if (!Array.isArray(raw.outcomes) || raw.outcomes.length !== packets.length) throw new ValidationError(["outcome batch omitted or repeated a query"]);
  const keys = new Map<string, OutcomePacket>();
  packets.forEach((packet, index) => { keys.set(`case-${index + 1}`, packet); keys.set(packet.query_id, packet); });
  const routed = raw.outcomes.map(value => {
    const row = object(value), packet = keys.get(String(row.query_id));
    if (!packet) throw new ValidationError(["outcome references an unknown query key"]);
    return { row, packet };
  });
  if (new Set(routed.map(item => item.packet.query_id)).size !== packets.length) throw new ValidationError(["outcome batch repeated a query"]);
  const outcomes: ObjectValue[] = [], rejected: string[] = [], errors: string[] = [];
  for (const { row, packet } of routed) {
    try {
      validateWithSchema(config, { outcomes: [row] }, "knowledge-outcomes.schema.json");
      outcomes.push(bindOutcomeBatch({ outcomes: [{ ...row, query_id: packet.query_id }] }, [packet])[0]!);
    } catch (error) {
      rejected.push(packet.query_id);
      const key = `case-${packets.indexOf(packet) + 1}`;
      const details = error instanceof ValidationError ? error.errors : [error instanceof Error ? error.message : String(error)];
      errors.push(...details.map(detail => `${key}: ${detail}`));
    }
  }
  if (!outcomes.length) throw new ValidationError(["no outcome passed the exact evidence checks", ...errors]);
  return { outcomes, rejected, errors };
}

/** Runs only under the Worker lease, with the existing configured model adapter. */
export async function assessKnowledgeUse(store: Store, options: { runner?: AgentRunner; limit?: number; force?: boolean } = {}): Promise<Record<string, unknown>> {
  const settings = object(store.config.knowledge_value);
  if (settings.automatic_assessment === false) return { assessed: 0, reason: "disabled" };
  const last = Date.parse(store.getState("knowledge-value.last-run") ?? "");
  if (!options.force && Number.isFinite(last) && Date.now() - last < 300_000) return { assessed: 0, reason: "interval-not-due" };
  const limit = Math.max(1, Math.min(6, options.limit ?? Number(settings.batch_size ?? 2)));
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const candidates = new Map<string, { packet: OutcomePacket; eventId: string; hash: string }>();
  const rotation = object(parse(store.getState("knowledge-value.scan")));
  const windows = object(rotation.windows);
  let unavailable = 0;
  let nextScan: string;
  const database = store.connect();
  try {
    // Narrow to sessions which can have a receipt before bounding the work.
    // Fetch payloads only for the selected stops, not every captured event.
    const events = database.prepare(`WITH eligible AS (
        SELECT rowid seq, row_number() OVER (PARTITION BY session_id,cwd ORDER BY created_at DESC,rowid DESC) position
        FROM events WHERE event_type IN ('Stop','SessionEnd') AND created_at>=? AND (
          session_id IN (SELECT session_id FROM query_log WHERE created_at>=? AND session_id!='' AND frontend!='ui')
          OR cwd IN (SELECT cwd FROM query_log WHERE created_at>=? AND cwd!='' AND session_id='' AND frontend!='ui'))
      )
      SELECT seq,id,session_id,cwd,payload_json,created_at FROM eligible JOIN events ON events.rowid=seq
      WHERE position=1 ORDER BY (seq>=?),seq DESC LIMIT 10`)
      .all(since, since, since, Number(rotation.before) || 0) as ObjectValue[];
    if (!events.length) return { assessed: 0, reason: "awaiting-session-evidence" };
    const lookup = database.prepare(`SELECT q.id,q.session_id,q.agent,q.cwd,q.created_at,q.query,q.context_json,q.result_slugs_json,o.input_hash,o.event_id
      FROM query_log q LEFT JOIN query_outcomes o ON o.query_id=q.id
      WHERE q.id IN (SELECT value FROM json_each(?)) AND q.created_at>=? AND q.created_at<=?
        AND q.cwd!='' AND q.frontend!='ui'`);
    for (const event of events) {
      const payload = object(parse(event.payload_json));
      const session = String(event.session_id ?? "");
      const path = string(payload.transcript_path) || (payload._business_wiki_agent === "codex" ? codexTranscript(session, String(event.created_at)) : null);
      if (!path) continue;
      const key = sha256(stableJson([session, path, event.cwd])).slice(0, 24);
      const scan = { before: Number(windows[key]) || 0 };
      const olderWindow = scan.before > 0;
      let records: TranscriptRecord[];
      try { records = readOutcomeTranscript(store.config, path, 4 * 1024 * 1024, session, scan); }
      catch { unavailable++; continue; }
      delete windows[key];
      if (scan.before) windows[key] = scan.before;
      const ids = new Set(records.filter(record => record.role === "tool_result" && /Trace:|trace_id/i.test(record.text))
        .flatMap(record => record.text.match(/query-[a-f0-9]{20,40}/g) ?? []));
      if (!ids.size) continue;
      for (const query of lookup.iterate(JSON.stringify([...ids]), since, String(event.created_at))) {
        const id = String(query.id);
        if (candidates.has(id) || query.event_id === event.id) continue;
        if (query.session_id ? query.session_id !== session : query.cwd !== event.cwd) continue;
        if (query.agent && query.agent !== payload._business_wiki_agent) continue;
        const context = object(parse(query.context_json));
        // A rank or reference alone does not establish delivery.
        const selected = [...new Set([...(context.receipt_version === 2 ? strings(context.shown_pages) :
          strings(parse(query.result_slugs_json))), ...strings(context.delivered)])];
        const packet = outcomePacket({ id, query: String(query.query), pages: selected, createdAt: String(query.created_at) }, records, String(event.created_at));
        if (!packet) continue;
        // A cut through a task cannot disprove earlier, more complete evidence.
        if (olderWindow && packet.subsequent.at(-1)?.role !== "user") continue;
        const hash = sha256(stableJson(packet));
        if (query.input_hash !== hash) candidates.set(id, { packet, eventId: String(event.id), hash });
      }
    }
    nextScan = JSON.stringify({ before: events.at(-1)!.seq, windows: Object.fromEntries(Object.entries(windows).slice(-128)) });
  } finally { database.close(); }
  const started = new Date().toISOString();
  // Rotate bounded scans so older receipts also get a turn under continuous use.
  const cursor = store.getState("knowledge-value.cursor") ?? "";
  const ids = [...candidates.keys()].sort();
  const rotating = [...ids.filter(id => id > cursor), ...ids.filter(id => id <= cursor)];
  const selected = rotating.slice(0, limit).map(id => candidates.get(id)!);
  // Keep the window available if the Worker yields to a package update.
  // Ordinary model failures still rotate so one bad case cannot block others.
  const advance = () => {
    store.setState("knowledge-value.scan", nextScan);
    store.setState("knowledge-value.last-run", started);
    if (selected.length) store.setState("knowledge-value.cursor", selected.at(-1)!.packet.query_id);
  };
  if (!selected.length) {
    advance();
    return { assessed: 0, reason: "no-new-linked-evidence", unavailable_transcripts: unavailable };
  }
  const runner = options.runner ?? new AgentRunner(store.config);
  const instructions = readFileSync(join(runner.config._brain_home, "prompts", "knowledge-outcomes.md"), "utf8");
  const packets = selected.map(item => item.packet);
  const modelPackets = packets.map((packet, index) => ({ ...packet, query_id: `case-${index + 1}`,
    page_slugs: packet.page_slugs.filter(slug => packet.retrieval.text.includes(slug)),
    retrieval: { ...packet.retrieval, id: "retrieval" }, subsequent: packet.subsequent.map((record, index) => ({ ...record, id: `r${index + 1}` })) }));
  let partial: { raw: ObjectValue; valid: number } | null = null;
  const validate = (raw: ObjectValue) => {
    const checked = checkedOutcomeBatch(raw, packets, runner.config);
    if (checked.rejected.length) {
      if (!partial || checked.outcomes.length > partial.valid) partial = { raw: structuredClone(raw), valid: checked.outcomes.length };
      throw new ValidationError(checked.errors);
    }
  };
  let raw: ObjectValue;
  try {
    raw = await runner.run("extractor", `${instructions}\n\n<evidence_packet>\n${JSON.stringify(modelPackets)}\n</evidence_packet>`, "knowledge-outcomes.schema.json", { sensitive: true, validate });
    validate(raw);
  } catch (error) {
    if (isUpdatePreempted(error)) throw error;
    // Bounded provider correction may still leave one case invalid. Independently
    // checked cases remain useful; never persist the rejected case as a success.
    const retained = partial as { raw: ObjectValue; valid: number } | null;
    if (!retained) {
      advance();
      throw error;
    }
    raw = retained.raw;
  }
  advance();
  const { outcomes, rejected, errors } = checkedOutcomeBatch(raw, packets, runner.config);
  const db = store.connect();
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const outcome of outcomes) {
      const input = selected.find(item => item.packet.query_id === outcome.query_id)!;
      db.prepare(`INSERT INTO query_outcomes(query_id,event_id,status,reason,page_slugs_json,evidence_json,method,input_hash,evaluated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(query_id) DO UPDATE SET event_id=excluded.event_id,status=excluded.status,reason=excluded.reason,
        page_slugs_json=excluded.page_slugs_json,evidence_json=excluded.evidence_json,method=excluded.method,input_hash=excluded.input_hash,evaluated_at=excluded.evaluated_at`)
        .run(String(outcome.query_id), input.eventId, String(outcome.status), redactEvidence(String(outcome.reason)), JSON.stringify(outcome.page_slugs), JSON.stringify(outcome.evidence), "session-evidence-v2", input.hash, new Date().toISOString());
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
  store.setState("knowledge-value.last-success", new Date().toISOString());
  store.setState("knowledge-value.last-error", rejected.length ? redactEvidence(`${rejected.length} 条自动评估未通过精确引用校验，已保留原状态，等待后台重试。 ${errors.join("; ")}`).slice(0, 2000) : "");
  return { assessed: outcomes.length, rejected: rejected.length, rejection_errors: errors, unavailable_transcripts: unavailable };
}
