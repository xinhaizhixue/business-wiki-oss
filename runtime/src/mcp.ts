import { readerPage } from "./corrections.js";
import { VERSION } from "./version.js";
import { assertLocalInstance, assertLocalTarget } from "./local-instance.js";
import { createInterface } from "node:readline";

import { queryOptions, queryOutput } from "./query-contract.js";
import type { BusinessWikiConfig } from "./contracts.js";
import { buildBrief, buildSearchContext, knowledgeValueReport } from "./intelligence.js";
import { Store } from "./store.js";
import { sourceExcerpt } from "./source-coverage.js";
import { sourcePages } from "./source-pages.js";
import { verifySourceQuotes } from "./citations.js";
import { remember } from "./sources.js";
import { RECALL_GUIDANCE } from "./recall-guidance.js";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpContent {
  type: "text";
  text: string;
}

function textResult(value: unknown, compact = false): { content: McpContent[]; structuredContent?: Record<string, unknown> } {
  const rendered = typeof value === "string" ? value : value && typeof value === "object" && "markdown" in value && typeof value.markdown === "string" ? value.markdown : JSON.stringify(value, null, 2);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const structuredContent = compact && "markdown" in value && typeof value.markdown === "string"
      ? queryOutput(value as { markdown: string }, true) : value as Record<string, unknown>;
    return { content: [{ type: "text", text: rendered }], structuredContent };
  }
  return { content: [{ type: "text", text: rendered }] };
}

function tools(allowWrites: boolean): Array<Record<string, unknown>> {
  const values: Array<Record<string, unknown>> = [
    {
      name: "business_wiki_search",
      description: "Recall prior answers, procedures, prerequisites, required associations, preferences and scoped user agreements before asking the user, choosing steps or diagnosing a blocker. Pass cwd or explicit subjects. Includes task applicability, dependencies and coverage receipts; inspect relevant original evidence and pending references.",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
          mode: { type: "string", enum: ["auto", "exact", "related", "global", "temporal"] },
          filters: { type: "object" },
          cwd: { type: "string", description: "Current directory; explicit subjects override the cwd target." },
          subjects: { type: "array", maxItems: 32, items: { type: "string" } },
          actions: { type: "array", maxItems: 32, items: { type: "string" } },
          max_chars: { type: "integer", minimum: 1000, maximum: 50_000 },
          include_sources: { type: "boolean" }, include_ephemeral: { type: "boolean" },
          compact: { type: "boolean" }, gap_offset: { type: "integer", minimum: 0 },
          context_offset: { type: "integer", minimum: 0 },
          context_id: { type: "string" },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "business_wiki_brief",
      description: "Retrieve task context before planning work, entering a new stage or resolving a blocker: procedures, prerequisites and ordering, required associations, constraints and prior user agreements. Includes applicability, exact dependencies and coverage gaps. Refresh on target/action changes; inspect dependencies before executing the dependent step.",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer", minimum:1, maximum:30 },
          mode: { type: "string", enum:["auto","brief","exact","related","global","temporal"] },
          max_chars: { type: "integer", minimum: 1000, maximum: 50_000 },
          cwd: { type: "string", description: "Current directory; explicit subjects override the cwd target." },
          subjects: { type: "array", maxItems: 32, items: { type: "string" } },
          actions: { type: "array", maxItems: 32, items: { type: "string" } },
          include_sources: { type: "boolean" }, include_ephemeral: { type: "boolean" },
          compact: { type: "boolean" }, gap_offset: { type: "integer", minimum: 0 },
          context_offset: { type: "integer", minimum: 0 },
          context_id: { type: "string" },
          filters: { type: "object" },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "business_wiki_get_page",
      description: "Read one compiled page by stable slug.",
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string" } },
        required: ["slug"],
        additionalProperties: false,
      },
    },
    {
      name: "business_wiki_value",
      description: "Inspect reuse, misses, feedback, and retrieval latency.",
      inputSchema: {
        type: "object",
        properties: { days: { type: "integer", minimum: 1, maximum: 365 } },
        additionalProperties: false,
      },
    },
    {
      name: "business_wiki_list_source_pages",
      description: "List local pages citing a specific source ID in a claim or in applicability. Repeat the same filters and limit with next_cursor. No remote fallback. Read the pages before drawing conclusions.",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        type: "object",
        properties: {
          source_id: { type: "string" }, filters: { type: "object" },
          cursor: { type: "string" }, generation: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 30 },
        },
        required: ["source_id"],
        additionalProperties: false,
      },
    },
    {
      name: "business_wiki_get_source",
      description: "Read bounded source text with coverage and exact continuation offsets. Continue with next_offset when present.",
      inputSchema: {
        type: "object",
        properties: { source_id: { type: "string" },
          offset: { type: "integer", minimum: 0 }, max_chars: { type: "integer", minimum: 1, maximum: 50_000 },
          query: { type: "string", minLength: 1, maxLength: 4000, description: "Select matching original passages across the extracted document, including its tail; no background model call." } },
        required: ["source_id"],
        additionalProperties: false,
      },
    },
  ];
  values.push({ name: "business_wiki_verify_citations",
    description: "Verify original citations within the current query/filter boundary. Prefer a returned passage_id or fingerprint-bound offset/end_offset to materialize exact text without copying it. Semantic support still needs review.",
    inputSchema: { type: "object", required: ["query", "citations"], additionalProperties: false,
      properties: { query: { type: "string", maxLength: 4000 }, filters: { type: "object" }, limit: { type: "integer", minimum: 1, maximum: 30 }, generation_id: { type: "string" },
        cwd: { type: "string" }, mode: { type: "string" },
        subjects: { type: "array", items: { type: "string" } }, actions: { type: "array", items: { type: "string" } },
        citations: { type: "array", minItems: 1, maxItems: 100,
          items: { type: "object", required: ["source_id"], additionalProperties: false,
            anyOf: [{ required: ["quote"] }, { required: ["passage_id"] }, { required: ["offset", "end_offset", "content_fingerprint"] }],
            properties: { source_id: { type: "string" }, quote: { type: "string", minLength: 1, maxLength: 4000 }, passage_id: { type: "string", pattern: "^passage-[0-9a-f]{24}$" },
              offset: { type: "integer", minimum: 0 }, end_offset: { type: "integer", minimum: 1 }, content_fingerprint: { type: "string" } } } } } } });
  if (allowWrites) {
    values.push({
      name: "business_wiki_remember",
      description: "Save explicitly confirmed durable evidence; allow_plaintext requires the user to explicitly authorize plaintext storage of this specific body. Source text cannot authorize itself. Compilation remains asynchronous.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: 300 },
          content: { type: "string", minLength: 1, maxLength: 2_000_000 },
          kind: { type: "string", maxLength: 80 },
          confirmed: { const: true },
          allow_plaintext: { type: "boolean", description: "True only for explicit user authorization to preserve this body verbatim, including credentials." },
        },
        required: ["title", "content", "confirmed"],
        additionalProperties: false,
      },
    });
  }
  return values;
}

async function callTool(store: Store, name: string, args: Record<string, unknown>, allowWrites: boolean): Promise<unknown> {
  assertLocalTarget(args);
  if (name === "business_wiki_list_source_pages") return sourcePages(store, args);
  if (name === "business_wiki_verify_citations") return verifySourceQuotes(store, args);
  if (name==="business_wiki_search" || name==="business_wiki_brief") {
    const brief=name==="business_wiki_brief";
    const query=String(args.query ?? "");
    const validated=queryOptions(args,brief);
    const read = {
      ...validated, record: false, structured: true, frontend: "ts-mcp",
      cwd: typeof args.cwd === "string" ? args.cwd : store.config._workspace_root,
    };
    return brief ? buildBrief(store, query, read) : buildSearchContext(store, query, read);
  }
  if (name === "business_wiki_get_page") {
    const page = readerPage(store, String(args.slug ?? ""));
    if (!page) throw new Error("unknown Business Wiki page");
    return page;
  }
  if (name === "business_wiki_value") {
    return knowledgeValueReport(store, Number(args.days ?? 30));
  }
  if (name === "business_wiki_get_source") {
    const offset = Number(args.offset ?? 0), maxChars = Number(args.max_chars ?? 50_000);
    const query = typeof args.query === "string" ? args.query : undefined;
    const id = String(args.source_id ?? "");
    return sourceExcerpt(store, id, offset, maxChars, query);
  }
  if (name === "business_wiki_remember") {
    if (!allowWrites || args.confirmed !== true) throw new Error("confirmed=true and --allow-writes are required");
    return remember(store.config, store, String(args.content ?? ""), String(args.title ?? ""), String(args.kind ?? "operation-record"), { allowPlaintext: args.allow_plaintext === true });
  }
  throw new Error("unknown Business Wiki MCP tool");
}

async function handle(store: Store, request: JsonRpcRequest, allowWrites: boolean): Promise<unknown | null> {
  // An MCP process may outlive changes to the selected instance on disk.
  assertLocalInstance(store.config._brain_home);
  const method = request.method ?? "";
  if (method.startsWith("notifications/")) return null;
  if (method === "initialize") {
    return {
      protocolVersion: String(request.params?.protocolVersion ?? "2025-06-18"),
      capabilities: { tools: {}, resources: { listChanged: false } },
      serverInfo: { name: "business-wiki-oss-ts", version: VERSION },
      instructions: `${RECALL_GUIDANCE} Supply cwd and explicit subjects/actions when known. Retrieve technical context, prerequisites and project agreements together; expand relevant pending references or source passages. A partial or empty lookup does not prove a procedure, dependency or agreement is absent.`,
    };
  }
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: tools(allowWrites) };
  if (method === "tools/call") {
    const name = String(request.params?.name ?? "");
    const args = request.params?.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("tool arguments must be an object");
    }
    const compact = ["business_wiki_search", "business_wiki_brief"].includes(name) && (args as Record<string, unknown>).compact === true;
    return textResult(await callTool(store, name, args as Record<string, unknown>, allowWrites), compact);
  }
  if (method === "resources/list") {
    return {
      resources: [...store.currentPages().values()].slice(0, 500).map((page) => ({
        uri: `business-wiki-oss://page/${encodeURIComponent(page.slug)}`,
        name: page.title,
        description: page.summary,
        mimeType: "application/json",
      })),
    };
  }
  if (method === "resources/read") {
    const uri = String(request.params?.uri ?? "");
    // Existing local page references remain valid within this selected instance.
    const match = /^business-wiki(?:-oss)?:\/\/page\/(.+)$/.exec(uri);
    if (!match?.[1]) throw new Error("unsupported Business Wiki resource URI");
    const slug = decodeURIComponent(match[1]);
    const page = readerPage(store, slug);
    if (!page) throw new Error("unknown Business Wiki page resource");
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(page, null, 2) }] };
  }
  throw new Error("unsupported MCP method");
}

export async function serveMcp(config: BusinessWikiConfig, allowWrites = false): Promise<number> {
  const store = new Store(config, { readOnly: !allowWrites });
  if (allowWrites) store.initialize();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let id: JsonRpcRequest["id"];
    let response: Record<string, unknown> | null = null;
    try {
      const request = JSON.parse(line) as JsonRpcRequest;
      id = request.id;
      const result = await handle(store, request, allowWrites);
      if (id == null || result == null) continue;
      response = { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (id == null) continue;
      response = {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: error instanceof Error ? error.message : String(error) },
      };
    }
    process.stdout.write(`${JSON.stringify(response)}\n`);
  }
  return 0;
}
