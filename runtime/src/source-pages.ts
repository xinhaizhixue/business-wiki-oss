import { createHash } from "node:crypto";

import { filterNames, queryOptions, queryParameters } from "./query-contract.js";
import { pageFilterSql } from "./retrieval-filter.js";
import { citationRows } from "./source-title.js";
import type { Store } from "./store.js";
import { assertLocalInstance } from "./local-instance.js";
import { stableJson } from "./util.js";

type Args = Record<string, unknown>;
const changed = "资料或筛选条件已更新，请从新版重新查询。";
const localOnly = "引用列表仅支持当前本地知识库，不能用本地资料代替远端结果。";

/** Only walk the selected original, never all originals with the same title.
 * A cursor describes this particular ordered list, not an authorization.
 * Reapply visibility on every read, including expiry between two pages. */
export function sourcePages(store: Store, args: Args, cwd = store.config._workspace_root) {
  assertLocalInstance(store.config._brain_home);
  if (args.connection !== undefined || args.library !== undefined)
    throw new Error(localOnly);
  if (Object.keys(args).some(k => !["source_id", "filters", "limit", "cursor", "generation"].includes(k)))
    throw new Error("unsupported source citation option");
  const id = args.source_id;
  if (typeof id !== "string" || !id.trim() || id.length > 300 || id.includes("\0"))
    throw new Error("invalid source_id");
  const { filters = {}, limit } = queryOptions({ query: id, filters: args.filters, limit: args.limit === undefined ? 10 : args.limit });
  const cursor = typeof args.cursor === "string" && /^(0|[1-9]\d{0,15})\.([0-9a-f]{64})$/.exec(args.cursor);
  if (args.cursor !== undefined && !cursor) throw new Error("invalid citation cursor");
  const offset = cursor ? Number(cursor[1]) : 0;
  if (!Number.isSafeInteger(offset) || offset % limit) throw new Error("invalid citation offset");

  return store.readSnapshot(view => {
    const generation = view.getState("current_generation");
    if (args.generation !== undefined && (typeof args.generation !== "string" || !args.generation || args.generation !== generation))
      throw new Error(changed);
    const project = view.projectFilter(filters.project, cwd);
    if (project && project.choices.length > 1) throw new Error("项目名称不唯一，请指定完整的项目标识后再查引用。");
    const db = view.connect();
    try {
      // Bind navigation to the original even after a restore with an
      // unchanged generation. Events have no stored content digest.
      const records = db.prepare(`SELECT 'source' AS kind, content_hash AS revision FROM sources WHERE id=?
        UNION ALL SELECT 'event', payload_json FROM events WHERE id=?`).all(id, id);
      if (!records.length) throw new Error("未在当前知识库找到这份原始资料。");
      if (records.length !== 1) throw new Error("原件编号与事件编号重复，无法确认引用来源。");
      const record = records[0]!;
      const revision = record.kind === "event" ? createHash("sha256").update(String(record.revision)).digest("hex") : record.revision;
      const filter = pageFilterSql(db, view.config, filters, project, false, view.asOf);
      const digest = createHash("sha256").update(stableJson([
        view.config._brain_home, view.config.workspace?.id, generation, id, record.kind, revision, filters, project, limit,
      ]));
      const pages: Array<{ slug: string; title: string; role: "claim" | "applicability" }> = [];
      let total = 0;
      for (const row of citationRows(db, generation, id, filter, true)) {
        const slug = String(row.slug), title = String(row.title);
        const role = row.role === "claim" ? "claim" : "applicability";
        digest.update(JSON.stringify([slug, role, title]));
        if (total >= offset && pages.length < limit) pages.push({ slug, title, role });
        total++;
      }
      const key = digest.digest("hex");
      if (cursor && (cursor[2] !== key || offset >= total)) throw new Error(changed);
      return {
        source_id: id, generation, filters, total, offset, limit, pages,
        previous_cursor: offset > 0 ? (offset - limit) + "." + key : null,
        next_cursor: offset + limit < total ? (offset + limit) + "." + key : null,
      };
    } finally {
      view.release(db);
    }
  });
}

export function sourcePageParameters(id: string, params: URLSearchParams): Args {
  const allowed = new Set(["workspace", "filter_workspace", ...filterNames, "limit", "cursor", "generation"]);
  for (const name of params.keys()) {
    if (name === "connection" || name === "library") throw new Error(localOnly);
    if (!allowed.has(name) || params.getAll(name).length > 1) throw new Error("invalid source citation parameters");
  }
  const { filters, limit } = queryParameters(params);
  return { source_id: id, filters, limit, cursor: params.get("cursor") ?? undefined, generation: params.get("generation") ?? undefined };
}

/** Reject ignored, duplicated or missing option values instead of broadening
 * a request that was meant for another project, version or library. */
export function sourcePageArguments(args: string[]): Args {
  const params = new URLSearchParams();
  const flags: Record<string, string> = { workspace: "filter_workspace", "version-filter": "version", "status-filter": "status" };
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--no-record" || flag === "--json") continue;
    const value = args[++i];
    if (!flag.startsWith("--") || !value || value.startsWith("--")) throw new Error("invalid source citation option");
    const key = flag.slice(2);
    params.append(Object.hasOwn(flags, key) ? flags[key]! : key, value);
  }
  return sourcePageParameters(args[0] ?? "", params);
}
