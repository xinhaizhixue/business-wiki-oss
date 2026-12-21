import type { Store } from "./store.js";
import { sha256, stableJson } from "./util.js";

type Report = Record<string, unknown>;
type Counts = Record<string, number>;
export const PAGE_SCOPE = "page-and-global-errors";

export interface AuditCheckpoint {
  fingerprint: string;
  pageScoped?: true;
  legacyCounts?: Counts;
}

export function auditIssues(report: Report): Report[] {
  return Array.isArray(report.issues)
    ? report.issues.map((issue) => (issue && typeof issue === "object" ? (issue as Report) : {}))
    : [];
}

export function issueCounts(issues: Report[]): Counts {
  const counts: Counts = {};
  for (const item of issues) {
    const key = String(item.kind) + ":" + String(item.severity);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The structural run still covers the whole library. Only informational
 * findings and warnings explicitly assigned elsewhere can fall out of a
 * single page's review. Hash the complete findings, independent of order. */
export function pageAudit(report: Report, slug: string) {
  const relevant = auditIssues(report).filter(
    (item) =>
      (item.severity !== "info" && item.severity !== "warning") || !item.target || item.target === slug,
  );
  return {
    status: report.status,
    scope: PAGE_SCOPE,
    counts: issueCounts(relevant),
    findings: sha256(stableJson(relevant.map(stableJson).sort())),
  };
}

/** Old packets carried full-library counts. Look up the report which
 * preceded the saved receipt, never guess it from today's totals. The
 * caller must also reproduce the original fingerprint and segment IDs. */
function priorAuditCounts(store: Store, slug: string, at: string, current: Report): Counts | undefined {
  if (current.status !== "healthy") return;
  const db = store.connect();
  try {
    const row = db
      .prepare(
        `SELECT report_json FROM health_runs WHERE kind='structural' AND julianday(finished_at)<=julianday(?)
       ORDER BY julianday(finished_at) DESC, rowid DESC LIMIT 1`,
      )
      .get(at);
    if (typeof row?.report_json !== "string") return;
    let report: Report;
    try {
      report = JSON.parse(row.report_json) as Report;
    } catch {
      return;
    }
    if (report?.kind !== "structural" || report.status !== "healthy" || !Array.isArray(report.issues)) return;
    if (
      report.issues.some(
        (issue) =>
          !issue ||
          typeof issue.kind !== "string" ||
          !["info", "warning"].includes(issue.severity) ||
          typeof issue.target !== "string" ||
          typeof issue.message !== "string",
      )
    )
      return;
    if (stableJson(pageAudit(report, slug)) !== stableJson(current)) return;
    return issueCounts(auditIssues(report));
  } finally {
    store.release(db);
  }
}

/** Allow old identities only after reproducing the historical binding.
 * Later restarts bind the same counts to the verified page-scoped checkpoint.
 * The caller recomputes each original segment ID over today's exact units. */
export function legacyAudit(
  store: Store,
  slug: string,
  at: string,
  current: Report,
  saved: Partial<AuditCheckpoint>,
  fingerprint: string,
  fingerprintFor: (structural: Report) => string,
) {
  if (current.status !== "healthy" || !saved.fingerprint) return;
  if (saved.pageScoped && saved.fingerprint !== fingerprint) return;
  const counts = saved.pageScoped ? saved.legacyCounts : priorAuditCounts(store, slug, at, current);
  if (
    !counts ||
    typeof counts !== "object" ||
    Array.isArray(counts) ||
    !Object.values(counts).every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return;
  const original = fingerprintFor({ status: "healthy", counts });
  if (!saved.pageScoped && saved.fingerprint !== original) return;
  return { fingerprint: original, counts };
}
