import type { SearchFilters, SearchMode, SourceResult } from "./contracts.js";
import type { TaskBriefOptions } from "./intelligence.js";
import { assertLocalTarget, LOCAL_TARGET_ERROR } from "./local-instance.js";
import type { SearchOptions } from "./retrieval.js";

type Json = Record<string, unknown>;
export const filterNames = [
  "workspace",
  "project",
  "environment",
  "version",
  "since",
  "until",
  "status",
  "scope",
] as const;
export const modes = ["auto", "exact", "related", "global", "temporal", "brief", "runbook"];
export const queryContract = "wiki-query-v2";

export function queryOptions(
  args: Json,
  brief = false,
): TaskBriefOptions & Required<Pick<SearchOptions, "limit" | "mode" | "includeSources" | "includeEphemeral">> {
  assertLocalTarget(args);
  function integer(key: string, base: number, min: number, max = Number.MAX_SAFE_INTEGER) {
    const value = args[key] === undefined ? base : args[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
      throw new Error("invalid query " + key + " (expected " + min + "…" + max + ")");
    return value;
  }
  function flag(key: string, base: boolean) {
    if (args[key] === undefined) return base;
    if (typeof args[key] !== "boolean") throw new Error("invalid query " + key);
    return args[key];
  }
  function texts(key: string): string[] {
    const data = args[key] === undefined ? [] : args[key];
    if (
      !Array.isArray(data) ||
      data.length > 32 ||
      data.some((s) => typeof s !== "string" || !s.trim() || s.length > 300)
    )
      throw new Error("invalid query " + key);
    return data;
  }
  if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 10000)
    throw new Error("invalid query text");
  const raw = args.filters === undefined ? {} : args.filters;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.entries(raw).some(
      ([key, value]) =>
        !(filterNames as readonly string[]).includes(key) ||
        typeof value !== "string" ||
        !value.trim() ||
        value.length > (key === "project" ? 300 : 1000),
    )
  )
    throw new Error("invalid search filters");
  const mode = args.mode === undefined ? (brief ? "brief" : "auto") : args.mode;
  if (typeof mode !== "string" || !modes.includes(mode)) throw new Error("unsupported query mode");
  const contextOffset = integer("context_offset", 0, 0),
    gapOffset = integer("gap_offset", 0, 0);
  const contextId = args.context_id;
  if (contextId !== undefined && (typeof contextId !== "string" || !contextId.trim() || contextId.length > 200))
    throw new Error("invalid query context_id");
  if (!contextId && (contextOffset || gapOffset))
    throw new Error("Continuation requires the context ID. Restart from the first page.");
  return {
    filters: raw as SearchFilters,
    subjects: texts("subjects"),
    actions: texts("actions"),
    compact: flag("compact", false),
    limit: integer("limit", brief ? 12 : 8, 1, 30),
    mode: mode as SearchMode,
    maxChars: integer("max_chars", brief ? 18000 : 30000, 1000, 50000),
    includeSources: flag("include_sources", true),
    includeEphemeral: flag("include_ephemeral", false),
    contextOffset,
    gapOffset,
    ...(contextId ? { contextId } : {}),
  };
}

export function queryParameters(params: URLSearchParams): Json {
  if (params.has("connection") || params.has("library")) throw new Error(LOCAL_TARGET_ERROR);
  const filters: Json = {};
  for (const key of filterNames) {
    const name = key === "workspace" ? "filter_workspace" : key;
    if (params.getAll(name).length > 1) throw new Error("duplicate query filter " + name);
    if (params.has(name)) filters[key] = params.get(name);
  }
  const args: Json = {
    query: params.get("q") ?? "",
    limit: Number(params.get("limit") ?? 10),
    filters,
    subjects: params.getAll("subject"),
    actions: params.getAll("action"),
  };
  for (const key of ["max_chars", "context_offset", "gap_offset"])
    if (params.has(key)) args[key] = Number(params.get(key));
  for (const key of ["context_id", "mode"]) if (params.has(key)) args[key] = params.get(key);
  for (const key of ["include_sources", "include_ephemeral", "compact"])
    if (params.has(key)) {
      const v = params.get(key);
      if (v !== "true" && v !== "false") throw new Error("invalid query " + key);
      args[key] = v === "true";
    }
  return args;
}

/** Compact wire format is opt-in. Every entry, anchor, pending reference and
 * cursor remains addressable. Do not collapse applicability or citations. */
export function queryOutput<T extends { markdown: string }>(packet: T, compact: boolean) {
  if (!compact) return packet;
  const wire = { ...packet } as Json;
  if ("project_context" in wire) {
    const { rules: _duplicate, ...project } = wire.project_context as Json;
    wire.project_context = { ...project, rules_path: "task_context.entries" };
  }
  if (Array.isArray(wire.pages))
    wire.pages = wire.pages.map(({ body, ...page }) => ({
      ...page,
      body_chars: String(body ?? "").length,
      read_page: page.slug,
    }));
  for (const key of ["sources", "raw_sources"]) {
    if (!Array.isArray(wire[key])) continue;
    wire[key] = (wire[key] as SourceResult[]).map(source => {
      const [first, ...rest] = source.excerpts ?? [];
      if (!first || !rest.length) return source;
      return { ...source, excerpts: [first], read_source: source.source_id,
        remaining_passages: rest.map(({ id, offset, end_offset }) => ({ id, offset, end_offset })) };
    });
  }
  // Keep machine-readable receipts at the beginning even when a CLI client
  // truncates stdout. Plain text clients still receive the full Markdown.
  const context = wire.task_context as Json;
  const markdown = [
    `Trace: ${wire.trace_id ?? "not-recorded"}`,
    `Context: ${context.id} (${context.complete ? "complete" : "incomplete"}). See task_context.entries, pending, gaps and both cursors.`,
    "Check scope and review notices before use. Retrieve remaining_passages with context source or verify their passage IDs.",
  ].join("\n");
  return { trace_id: wire.trace_id, ...wire, compact: true, markdown };
}
