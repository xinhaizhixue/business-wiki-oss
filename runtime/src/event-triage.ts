import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentRunner } from "./agent.js";
import { requireAgentCalls } from "./agent-budget.js";
import { agentInputPrompt } from "./agent-output.js";
import type { BusinessWikiConfig, ProposalReview } from "./contracts.js";
import { reviewReader } from "./normalization.js";
import { reviewBySlug } from "./scope-review.js";
import { queueCutoff, Store } from "./store.js";
import { estimatedTokenCount, redactText, sha256, stableJson, utcNow } from "./util.js";
import { Pipeline } from "./pipeline.js";
import { eventCompileBatchLimit } from "./event-coverage.js";
import { reviewObjection, validateWithSchema, ValidationError } from "./validation.js";

type ObjectValue = Record<string, unknown>;
export interface TriageRow { id: string; event_type: string; session_id: string | null; cwd: string; payload_json: string; created_at: string; priority: number }
interface Decision { group_id: string; decision: "compile" | "no_durable_change"; reason: string }
const VOLATILE = new Set(["turn_id", "timestamp", "created_at", "transcript_path", "session_name", "thread_name"]);

function redactReview(review: ProposalReview) {
  return { verdict: review.verdict, reason: redactText(review.reason),
    unsupported_claims: review.unsupported_claims.map(value => redactText(value)),
    conflicts: review.conflicts.map(value => redactText(value)),
    required_actions: review.required_actions.map(value => redactText(value)) };
}

async function reviewOmissions(config: BusinessWikiConfig, runner: AgentRunner, messageBase: string,
  proposed: string[], groupContract: string | null, maxChars: number) {
  // Older workspaces and large packets retain the all-or-nothing review.
  // Never split the evidence or add a call to isolate an objection.
  const limitPerReview = groupContract ? JSON.parse(groupContract).properties.reviews.maxItems : 0;
  let reviewMessage = messageBase;
  let grouped: ReturnType<typeof reviewBySlug> | undefined;
  if (proposed.length > 1 && proposed.length <= limitPerReview) {
    const reviewer = reviewBySlug(config, proposed);
    const scoped = messageBase + "\nReturn reviews for exactly these proposed omissions. Use group_id as slug: " +
      JSON.stringify(proposed) + ". Judge each independently against the whole packet. Check interactions. " +
      "Object to every affected group if a finding is shared, and to all if its scope is unclear. Keep each reason short.";
    if (agentInputPrompt(config, scoped, reviewer.schema).length <= maxChars) {
      grouped = reviewer;
      reviewMessage = scoped;
    }
  }
  const single = reviewReader(config, true);
  const schema = grouped?.schema ?? "review.schema.json";
  if (!grouped && agentInputPrompt(config, reviewMessage, schema).length > maxChars) throw new Error("complete triage review exceeds its deterministic budget; no events changed");
  const rawReview = await runner.run("skeptic", reviewMessage, schema, { sensitive: true, validate: grouped?.read ?? single, inputBudget: { maxChars } });
  const detail = grouped?.read(rawReview);
  if (!detail || detail.shared) {
    const review = detail ? detail.decisions.get(proposed[0]!)! : single(rawReview);
    return { noopGroups: new Set(reviewObjection(review) ? [] : proposed), audit: redactReview(review) };
  }
  const reviews = [...detail.decisions].map(([slug, item]) => ({ slug, ...redactReview(item) }));
  const noopGroups = new Set([...detail.decisions].filter(([, item]) => !reviewObjection(item)).map(([slug]) => slug));
  const verdict = reviews.find(item => item.verdict !== "accept")?.verdict ?? (noopGroups.size === proposed.length ? "accept" : "revise");
  const audit = { verdict, reason: `${noopGroups.size} of ${proposed.length} proposed omissions approved individually`, reviews };
  return { noopGroups, audit };
}

function exactNumbers(text: string): boolean {
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (!token[0].startsWith('"') && JSON.stringify(Number(token[0])) !== token[0]) return false;
  }
  return true;
}

function retainForFullCompilation(store: Store, row: TriageRow, apply: boolean, reason: string, protocol: string): Record<string, unknown> {
  if (apply) {
    if (store.readOnly) throw new Error("applying triage requires a writable Store");
    const db = store.connect(); const id = `triage-${randomUUID()}`; const now = utcNow();
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO event_triage_runs(id,packet_sha256,protocol_sha256,input_hashes_json,decisions_json,review_json,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, sha256(row.payload_json), protocol, stableJson([{ id: row.id, payload_sha256: sha256(row.payload_json) }]), stableJson([{ event_id: row.id, decision: "compile" }]), stableJson({ verdict: "not-reviewed", reason }), now);
      db.prepare(`INSERT INTO event_triage_decisions(event_id,payload_sha256,protocol_sha256,disposition,run_id,reviewed_at) VALUES(?,?,?,'compile',?,?)
        ON CONFLICT(event_id) DO UPDATE SET payload_sha256=excluded.payload_sha256,protocol_sha256=excluded.protocol_sha256,disposition='compile',run_id=excluded.run_id,reviewed_at=excluded.reviewed_at`)
        .run(row.id, sha256(row.payload_json), protocol, id, now);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; } finally { db.close(); }
  }
  return { reviewed: 0, noop_applied: 0, unprojected_event: row.id, compile_required: 1, compile_ids: [row.id], reason,
    remaining: store.queueCounts()["events.queued"] ?? 0 };
}

/** Lossless transport compression, not an evidence filter or a completion decision. */
export function encodeEventTriage(rows: TriageRow[]): ObjectValue {
  const strings = new Map<string, string>();
  const dictionary: Record<string, string> = {};
  const fragment = (text: string): string => {
    if (!strings.has(text)) { const id = `T${strings.size + 1}`; strings.set(text, id); dictionary[id] = text; }
    return strings.get(text)!;
  };
  const encode = (value: unknown): unknown => {
    if (typeof value === "string" && value.length > 80) {
      const pieces: string[] = [];
      for (const line of value.match(/[^\n]*\n|[^\n]+$/g) ?? []) for (let offset = 0; offset < line.length;) {
        let end = Math.min(line.length, offset + 1500);
        if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]!)) end--;
        pieces.push(fragment(line.slice(offset, end))); offset = end;
      }
      return { type: "shared_text", fragments: pieces };
    }
    if (Array.isArray(value)) return { type: "array", value: value.map(encode) };
    if (value && typeof value === "object") return { type: "object", value: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)])) };
    return value;
  };
  const grouped = new Map<string, { group_id: string; event_type: string; session_id: string | null; cwd: string; common_payload: ObjectValue; occurrences: ObjectValue[] }>();
  for (const row of rows) {
    if (!exactNumbers(row.payload_json)) throw new Error("event numeric tokens require their complete original text, not a lossy JSON projection");
    const payload = JSON.parse(row.payload_json) as ObjectValue;
    const common = Object.fromEntries(Object.entries(payload).filter(([key]) => !VOLATILE.has(key)));
    const varying = Object.fromEntries(Object.entries(payload).filter(([key]) => VOLATILE.has(key)));
    const key = stableJson([row.event_type, row.session_id, row.cwd, common]);
    if (!grouped.has(key)) grouped.set(key, { group_id: `G${grouped.size + 1}`, event_type: row.event_type, session_id: row.session_id, cwd: row.cwd, common_payload: common, occurrences: [] });
    grouped.get(key)!.occurrences.push({ id: row.id, created_at: row.created_at, priority: row.priority, varying_fields: varying });
  }
  const groups = [...grouped.values()].map(group => ({ ...group, common_payload: encode(group.common_payload), occurrences: encode(group.occurrences) }));
  return { format: "lossless-shared-text-v1", recorded_input_complete: true,
    decoding: "Objects/arrays have explicit type and value. shared_text fragments concatenate dictionary values exactly, with original newlines. Every occurrence restores common_payload plus its varying_fields; no text was truncated. Grouping never grants permission or discards occurrences.",
    text_dictionary: dictionary, groups };
}

/** Used for integrity tests and audits; never execute any decoded content. */
export function decodeTriageValue(value: unknown, dictionary: Record<string, string>): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const object = value as ObjectValue;
  if (object.type === "shared_text") return (object.fragments as string[]).map(id => {
    if (!Object.hasOwn(dictionary, id)) throw new Error("missing shared text fragment"); return dictionary[id];
  }).join("");
  if (object.type === "array") return (object.value as unknown[]).map(item => decodeTriageValue(item, dictionary));
  if (object.type === "object") return Object.fromEntries(Object.entries(object.value as ObjectValue).map(([key, item]) => [key, decodeTriageValue(item, dictionary)]));
  throw new Error("unknown triage value encoding");
}

const defaultTriageChars = 96_000;

export function eventTriageContract(store: Store, maxChars = defaultTriageChars) {
  const instructions = readFileSync(join(store.config._brain_home, "prompts", "event-triage.md"), "utf8");
  const reviewInstructions = readFileSync(join(store.config._brain_home, "prompts", "event-triage-review.md"), "utf8");
  const groupSchema = join(store.config._brain_home, "schema", "scope-review.schema.json");
  const groupContract = existsSync(groupSchema) ? readFileSync(groupSchema, "utf8") : null;
  const protocol = sha256(stableJson({ version: 3, maxChars, instructions, reviewInstructions, groupContract,
    schemas: ["event-triage.schema.json", "review.schema.json"].map(name => readFileSync(join(store.config._brain_home, "schema", name), "utf8")) }));
  return { instructions, reviewInstructions, groupContract, protocol };
}

export async function triageQueuedEvents(store: Store, options: { limit?: number; apply?: boolean; run?: boolean; maxChars?: number; runner?: AgentRunner; reconsider?: boolean; enable?: boolean } = {}): Promise<Record<string, unknown>> {
  const limit = options.limit ?? 256;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("triage limit must be between 1 and 1000");
  const maxChars = options.maxChars ?? defaultTriageChars;
  if (!Number.isFinite(maxChars) || maxChars < 12000 || maxChars > 180000) throw new Error("triage packet budget must be 12000..180000 characters");
  const { instructions, reviewInstructions, groupContract, protocol } = eventTriageContract(store, maxChars);
  if (options.enable) {
    if (!options.run || !options.apply || store.readOnly) throw new Error("enabling automatic triage requires a writable owner --run --apply operation");
    store.setState("event-triage.enabled", "1");
  }
  const database = store.connect();
  let candidates: TriageRow[];
  try {
    const reviewed = Boolean(database.prepare("SELECT 1 ok FROM sqlite_master WHERE type='table' AND name='event_triage_decisions'").get());
    const boundProtocol = reviewed && (database.prepare("PRAGMA table_info(event_triage_decisions)").all() as Array<{ name: string }>).some(item => item.name === "protocol_sha256");
    candidates = database.prepare(`SELECT e.id,e.event_type,e.session_id,e.cwd,e.payload_json,e.created_at,e.priority FROM events e
      ${reviewed ? "LEFT JOIN event_triage_decisions d ON d.event_id=e.id" : ""}
      WHERE e.status='queued' ${reviewed ? `AND (d.event_id IS NULL OR d.payload_sha256<>business_wiki_sha256(e.payload_json)${boundProtocol ? " OR d.protocol_sha256<>?" : " OR 1=1"}${options.reconsider ? " OR d.disposition='compile'" : ""})` : ""}
      ORDER BY e.priority DESC,e.created_at,e.id LIMIT ?`).all(...(boundProtocol ? [protocol, limit] : [limit])) as unknown as TriageRow[];
  }
  finally { database.close(); }
  if (!candidates.length) return { reviewed: 0, noop_applied: 0, remaining: store.queueCounts()["events.queued"] ?? 0 };
  const noncanonical = candidates.find(row => !exactNumbers(row.payload_json));
  if (noncanonical) return retainForFullCompilation(store, noncanonical, Boolean(options.run && options.apply), "original numeric tokens require full text compilation; no lossy projection was classified", protocol);
  let selected = candidates;
  let packet = encodeEventTriage(selected);
  while ((stableJson(packet).length > maxChars * 0.7 || estimatedTokenCount(stableJson(packet)) > 22000) && selected.length > 1) {
    selected = selected.slice(0, Math.max(1, Math.floor(selected.length * 0.75))); packet = encodeEventTriage(selected);
  }
  if (stableJson(packet).length > maxChars * 0.7 || estimatedTokenCount(stableJson(packet)) > 22000) {
    const row = selected[0]!;
    return { ...retainForFullCompilation(store, row, Boolean(options.run && options.apply), "one complete event exceeds the triage budget; it remains queued for full compilation, never classified from a prefix", protocol), oversized_event: row.id };
  }
  const groups = packet.groups as Array<{ group_id: string; occurrences: unknown }>;
  const dictionary = packet.text_dictionary as Record<string, string>;
  const groupIds = new Set(groups.map(group => group.group_id));
  const captureIncomplete = new Set((packet.groups as Array<{ group_id: string; common_payload: unknown }>).filter(group =>
    (decodeTriageValue(group.common_payload, dictionary) as ObjectValue)._truncated === true).map(group => group.group_id));
  const planned = { candidate_count: candidates.length, packet_events: selected.length, groups: groups.length,
    encoded_chars: stableJson(packet).length, original_chars: selected.reduce((sum, row) => sum + row.payload_json.length, 0), packet_sha256: sha256(stableJson(packet)), protocol_sha256: protocol };
  if (!options.run) return { plan: planned, applied: false };
  const runner = options.runner ?? new AgentRunner(store.config);
  const message = `${instructions}\n\n<event_packet>\n${stableJson(packet)}\n</event_packet>`;
  const retain = new Set<string>();
  const validate = (value: ObjectValue): void => {
    // A formatting correction cannot turn a compilation candidate into an omission.
    if (Array.isArray(value.decisions)) {
      for (const item of value.decisions) {
        if (item?.decision === "compile" && groupIds.has(item.group_id)) retain.add(item.group_id);
      }
    }
    validateWithSchema(store.config, value, "event-triage.schema.json");
    const decisions = value.decisions as Decision[];
    if (decisions.length !== groups.length || new Set(decisions.map(item => item.group_id)).size !== groups.length || decisions.some(item => !groupIds.has(item.group_id))) throw new ValidationError(["triage decisions must cover every supplied group exactly once"]);
    if (decisions.some(item => captureIncomplete.has(item.group_id) && item.decision !== "compile")) throw new ValidationError(["an incomplete original capture must remain a compilation candidate; a recorded prefix cannot justify noop"]);
    if (decisions.some(item => retain.has(item.group_id) && item.decision !== "compile"))
      throw new ValidationError(["a corrected classification must retain earlier compilation candidates"]);
  };
  const result = await runner.run("extractor", message, "event-triage.schema.json", {
    validate, sensitive: true, inputBudget: { maxChars }, beforeAttempt: () => requireAgentCalls(2),
  });
  validate(result);
  const decisions = result.decisions as Decision[];
  const proposed = decisions.filter(item => item.decision === "no_durable_change").map(item => item.group_id);
  const messageBase = `${reviewInstructions}\n\n<event_packet>\n${stableJson(packet)}\n</event_packet>\n<proposed_classification>\n${stableJson(result)}\n</proposed_classification>`;
  const { noopGroups, audit } = await reviewOmissions(store.config, runner, messageBase, proposed, groupContract, maxChars);
  const noops = new Set(groups.filter(group => noopGroups.has(group.group_id)).flatMap(group =>
    (decodeTriageValue(group.occurrences, dictionary) as Array<{ id: string }>).map(row => row.id)));
  const id = `triage-${randomUUID()}`; const now = utcNow();
  let applied = 0;
  if (options.apply) {
    if (store.readOnly) throw new Error("applying triage requires a writable Store");
    const db = store.connect();
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO event_triage_runs(id,packet_sha256,protocol_sha256,input_hashes_json,decisions_json,review_json,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, planned.packet_sha256, protocol, stableJson(selected.map(row => ({ id: row.id, payload_sha256: sha256(row.payload_json) }))),
          stableJson(decisions.map(item => ({ ...item, reason: redactText(item.reason) }))),
          stableJson(audit), now);
      for (const row of selected) db.prepare(`INSERT INTO event_triage_decisions(event_id,payload_sha256,protocol_sha256,disposition,run_id,reviewed_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(event_id) DO UPDATE SET payload_sha256=excluded.payload_sha256,protocol_sha256=excluded.protocol_sha256,disposition=excluded.disposition,run_id=excluded.run_id,reviewed_at=excluded.reviewed_at`)
        .run(row.id, sha256(row.payload_json), protocol, noops.has(row.id) ? "no_durable_change" : "compile", id, now);
      for (const row of selected) if (noops.has(row.id)) applied += Number(db.prepare("UPDATE events SET status='done',processed_at=?,error=NULL WHERE id=? AND status='queued' AND payload_json=?")
        .run(now, row.id, row.payload_json).changes);
      db.prepare("UPDATE event_triage_runs SET noop_applied=? WHERE id=?").run(applied, id);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    finally { db.close(); }
  }
  const output = { id, plan: planned, reviewed: selected.length, review_verdict: audit.verdict,
    noop_classified: noops.size, noop_applied: applied, compile_required: selected.length - noops.size,
    compile_ids: selected.filter(row => !noops.has(row.id)).map(row => row.id),
    raw_events_deleted: 0, remaining: store.queueCounts()["events.queued"] ?? 0 };
  if (options.apply) store.setState("event-triage.last-result", stableJson(output));
  return output;
}

export async function compileReviewedEvents(store: Store, options: { limit?: number; runner?: AgentRunner } = {}): Promise<Record<string, unknown>> {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("compile limit must be between 1 and 1000");
  const db = store.connect();
  let ids: string[];
  try { ids = (db.prepare(`SELECT e.id FROM events e JOIN event_triage_decisions d ON d.event_id=e.id
    WHERE e.status='queued' AND e.available_at<=? AND d.disposition='compile' AND d.payload_sha256=business_wiki_sha256(e.payload_json)
    ORDER BY e.priority DESC,e.created_at,e.id LIMIT ?`).all(queueCutoff(), limit) as Array<{ id: string }>).map(row => row.id); }
  finally { db.close(); }
  const pipeline = new Pipeline(store.config, store, options.runner);
  const batches: Record<string, unknown>[] = [];
  let remaining = [...ids];
  while (remaining.length) {
    const selected = remaining.slice(0, eventCompileBatchLimit(store.config));
    const rows = store.claimEventIds(selected, eventCompileBatchLimit(store.config));
    const consumed = new Set(rows.length ? rows.map(row => row.id) : selected);
    remaining = remaining.filter(id => !consumed.has(id));
    if (rows.length) batches.push(await pipeline.processItems("events", rows));
  }
  return { selected: ids.length, batches, remaining: store.queueCounts()["events.queued"] ?? 0 };
}
