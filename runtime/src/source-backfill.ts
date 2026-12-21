import { join } from "node:path";
import { ExclusiveLease } from "./lease.js";
import { Pipeline } from "./pipeline.js";
import { pendingSourceCoverage, reconcileSourceCoverage, sourceCoverageReport } from "./source-coverage.js";
import { Store } from "./store.js";
import { throwIfUpdateRequested } from "./update-intent.js";
import { utcNow } from "./util.js";

/** Explicit maintenance only: normal reviewed pipeline, no event/connector scan. */
export async function backfillSources(store: Store, options: { sourceIds?: string[]; maxWindows?: number } = {}, pipeline = new Pipeline(store.config, store)): Promise<Record<string, unknown>> {
  const maximum = options.maxWindows ?? 8;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 64) throw new Error("max-windows must be 1..64");
  if (options.sourceIds && (options.sourceIds.length > 2000 || options.sourceIds.some(id => typeof id !== "string" || !id))) throw new Error("invalid source IDs");
  if (options.sourceIds) {
    const db = store.connect();
    try {
      const found = db.prepare("SELECT id FROM sources WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(options.sourceIds));
      if (found.length !== new Set(options.sourceIds).size) throw new Error("unknown source ID in backfill request");
    } finally { db.close(); }
  }
  const lease = new ExclusiveLease(join(store.config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
  return lease.run(async () => {
    const budget = Number((store.config.worker as Record<string, unknown> | undefined)?.max_run_seconds ?? 7200);
    const deadline = Date.now() + (Number.isFinite(budget) ? Math.max(1, Math.min(7200, budget)) : 7200) * 1000;
    throwIfUpdateRequested();
    store.recoverOrphanedProcessing("sources");
    if (options.sourceIds) {
      const db = store.connect();
      try {
        db.prepare(`UPDATE sources SET status='queued',attempts=0,available_at=?,processed_at=NULL,error=NULL
          WHERE status='done' AND id IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (SELECT 1 FROM source_compilation c WHERE c.source_id=sources.id)`).run(utcNow(), JSON.stringify(options.sourceIds));
      } finally { db.close(); }
    }
    const results: unknown[] = [], stalled = new Set<string>(), visited = new Set<string>();
    const configured = Number((store.config.worker as Record<string, unknown> | undefined)?.max_sources_per_run ?? 4);
    const visual = Number((store.config.multimedia as Record<string, unknown> | undefined)?.max_visual_assets_per_batch ?? 32);
    const visualLimit = Number.isFinite(visual) ? Math.max(1, Math.min(48, Math.floor(visual))) : 32;
    const batchLimit = Math.min(visualLimit, Number.isFinite(configured) ? Math.max(1, Math.min(4, Math.floor(configured))) : 4);
    let processedWindows = 0;
    while (processedWindows < maximum && Date.now() < deadline) {
      throwIfUpdateRequested();
      reconcileSourceCoverage(store, 20);
      const pending = pendingSourceCoverage(store, options.sourceIds).filter(item => !stalled.has(item.source_id));
      const claimLimit = Math.min(batchLimit, maximum - processedWindows);
      let rows = store.claimSourceIds(pending.filter(item => !visited.has(item.source_id)).map(item => item.source_id), claimLimit);
      if (!rows.length && visited.size) {
        visited.clear();
        rows = store.claimSourceIds(pending.map(item => item.source_id), claimLimit);
      }
      if (!rows.length) break;
      rows.forEach(row => visited.add(row.id));
      const cursor = (id: string): unknown => {
        const db = store.connect();
        try { return db.prepare("SELECT reviewed_chars,reviewed_assets FROM source_compilation WHERE source_id=?").get(id); }
        finally { db.close(); }
      };
      const before = new Map(rows.map(row => [row.id, JSON.stringify(cursor(row.id) ?? { reviewed_chars: 0, reviewed_assets: 0 })]));
      results.push(await pipeline.processItems("sources", rows));
      processedWindows += rows.length;
      for (const row of rows) {
        const after = JSON.stringify(cursor(row.id));
        if (before.get(row.id) === after && pendingSourceCoverage(store, [row.id]).some(item => item.status === "queued")) stalled.add(row.id);
      }
    }
    const remaining = pendingSourceCoverage(store, options.sourceIds), coverage = sourceCoverageReport(store);
    const count = options.sourceIds ? remaining.length : Number(coverage.pending);
    return { windows_processed: processedWindows, batches: results.length, complete: count === 0, remaining: remaining.slice(0, 100),
      remaining_count: count, remaining_list_truncated: count > 100, stalled_sources: [...stalled], timed_out: Date.now() >= deadline, coverage, results };
  });
}
