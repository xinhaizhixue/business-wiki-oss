import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import type { BusinessWikiConfig } from "./contracts.js";
import type { Store } from "./store.js";
import { sha256, stableJson, utcNow } from "./util.js";
import { repositorySnapshots, rootSpecs } from "./workspace-observer.js";

type Observation = Record<string, SQLOutputValue>;
type Check = {
  status: "fresh" | "stale" | "unknown";
  reason: string;
  repository: string;
  repo_path: string;
  observed_commit: string;
  current_commit: string;
};
type Reference = { source_id?: string; id?: string; observation_id?: string; invalid?: boolean };
type Claim = { id: string; page_slug: string; text: string; references: Reference[] };

const key = "claim-freshness.fingerprint";

function state(db: DatabaseSync, name: string) {
  return db.prepare("SELECT value FROM state WHERE key=?").get(name)?.value ?? null;
}

function observations(db: DatabaseSync) {
  return db.prepare(
    "SELECT id,source_id,repository,repo_path,base_commit,git_blob_oid,repo_dirty,path_state FROM source_observations ORDER BY id",
  ).all();
}

function references(raw: unknown): Reference[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (Array.isArray(parsed)) return parsed.map((ref: unknown) =>
      ref && typeof ref === "object" && !Array.isArray(ref) ? ref as Reference : { invalid: true });
  } catch { /* Quarantine the bad reference without losing checks for other pages. */ }
  return [{ invalid: true }];
}

// Stream the scan and retain only claims that may need a check, including legacy id aliases.
function candidates(db: DatabaseSync, captured: Observation[]): Claim[] {
  const sources = new Set(captured.filter(row => row.repository).map(row => String(row.source_id)));
  const selected: Claim[] = [];
  const rows = db.prepare("SELECT id,page_slug,text,evidence_json FROM claims WHERE superseded_at IS NULL");
  for (const raw of rows.iterate()) {
    const refs = references(raw.evidence_json);
    if (refs.some(ref => ref.invalid || ref.observation_id || sources.has(String(ref.source_id ?? ref.id ?? ""))))
      selected.push({ id: String(raw.id), page_slug: String(raw.page_slug), text: String(raw.text), references: refs });
  }
  return selected;
}

// A failed Git command is not evidence that a file was deleted.
function gitBlob(path: string, commit: string, repoPath: string): string | null {
  const result = spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "-C", path, "ls-tree", "-z", commit, "--", repoPath], {
    encoding: "utf8", timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0 || result.error) return null;
  if (!result.stdout) return "";
  return /^[0-7]+ (?:blob|tree|commit) ([0-9a-f]{40,64})\t/.exec(result.stdout)?.[1] ?? null;
}

function inspect(config: BusinessWikiConfig, snapshots: Map<string, Record<string, unknown>>, rows: Observation[]) {
  const paths = new Map(rootSpecs(config).map(spec => [spec.id, resolve(config._workspace_root, spec.path)]));
  const byId = new Map<string, Observation>();
  const bySource = new Map<string, Observation[]>();
  for (const row of rows) {
    byId.set(String(row.id), row);
    if (!row.repository) continue;
    const source = String(row.source_id);
    const group = bySource.get(source) ?? [];
    group.push(row);
    bySource.set(source, group);
  }
  const cache = new Map<string, string | null>();
  function check(ref: Reference): Check | undefined {
    const source = String(ref.source_id ?? ref.id ?? "");
    const candidates = bySource.get(source);
    if (ref.invalid) return { status: "unknown", reason: "invalid claim evidence",
      repository: "", repo_path: "", observed_commit: "", current_commit: "" };
    if (!ref.observation_id && !candidates?.length) return;
    const observation = ref.observation_id
      ? byId.get(ref.observation_id)
      : candidates?.length === 1 ? candidates[0] : undefined;
    if (!observation || observation.source_id !== source) {
      return { status: "unknown", reason: "missing or ambiguous source observation",
        repository: "", repo_path: "", observed_commit: "", current_commit: "" };
    }
    if (!observation.repository) return;
    const repository = String(observation.repository);
    const snapshot = snapshots.get(repository);
    const repoPath = String(observation.repo_path ?? "");
    const base = String(observation.base_commit ?? "");
    const commit = String(snapshot?.commit ?? "");
    const result = (status: Check["status"], reason: string): Check =>
      ({ status, reason, repository, repo_path: repoPath, observed_commit: base, current_commit: commit });
    if (!snapshot || !repoPath) return result("unknown", "repository snapshot is unavailable");
    if (!snapshot.ok) return result("unknown", "repository snapshot could not be verified");
    if (!snapshot.exists || !snapshot.is_git) return result("stale", "repository or Git worktree no longer exists");
    if (!commit) return result("unknown", "repository snapshot could not be verified");
    if (snapshot.dirty) return result("unknown", "repository has uncommitted changes");
    if (observation.repo_dirty || observation.path_state !== "clean") return result("unknown", "source was not clean at capture");
    if (base === commit) return result("fresh", "claim evidence matches the current commit");
    if (!observation.git_blob_oid) return result("unknown", "no recorded Git blob for comparison");
    const k = stableJson([repository, commit, repoPath]);
    if (!cache.has(k)) cache.set(k, gitBlob(paths.get(repository)!, commit, repoPath));
    const current = cache.get(k);
    if (current == null) return result("unknown", "Git object lookup failed");
    if (!current) return result("stale", "evidence path no longer exists at current HEAD");
    return current === observation.git_blob_oid
      ? result("fresh", "evidence file is unchanged at current HEAD")
      : result("stale", "evidence file changed after the recorded revision");
  }
  return { check, retry: () => [...cache.values()].includes(null) };
}

export function refreshClaimFreshness(config: BusinessWikiConfig, store: Store): Record<string, unknown> {
  if (store.readOnly) throw new Error("freshness requires a writable store");
  const snapshots = new Map(repositorySnapshots(config).map(item => [String(item.repository), item]));
  const repositories = [...snapshots].map(([name, s]) =>
    [name, s.configured_path, s.exists, s.is_git, s.branch, s.commit, s.dirty, s.ok]);
  const db = store.connect();
  try {
    db.exec("BEGIN");
    const generation = state(db, "current_generation");
    const previous = state(db, key);
    const captured = observations(db);
    const stamp = (rows: Observation[]) => sha256(stableJson({ version: 2, generation, repositories, rows }));
    const fingerprint = stamp(captured);
    if (previous === fingerprint) {
      const counts = db.prepare("SELECT status,COUNT(*) n FROM claim_freshness GROUP BY status").all();
      db.exec("COMMIT");
      return { checked_claims: counts.reduce((sum, r) => sum + Number(r.n), 0),
        counts: Object.fromEntries(counts.map(r => [String(r.status), Number(r.n)])), attention: [],
        skipped: true, reason: "repository and generation fingerprint unchanged" };
    }
    const claims = candidates(db, captured);
    db.exec("COMMIT");

    // Git lookups must not hold a write lock or pin a WAL snapshot.
    const inspector = inspect(config, snapshots, captured);
    const results = [];
    const counts: Record<string, number> = {};
    const checkedAt = utcNow();
    for (const claim of claims) {
      const checks = claim.references.map(inspector.check).filter((x): x is Check => Boolean(x));
      const selected = checks.find(c => c.status === "stale") ?? checks.find(c => c.status === "unknown") ?? checks[0];
      if (!selected) continue;
      results.push({ claim_id: claim.id, page_slug: claim.page_slug, claim: claim.text, ...selected, checked_at: checkedAt });
      counts[selected.status] = (counts[selected.status] ?? 0) + 1;
    }

    db.exec("BEGIN IMMEDIATE");
    if (generation !== state(db, "current_generation") || previous !== state(db, key) || stamp(observations(db)) !== fingerprint) {
      db.exec("ROLLBACK");
      return { checked_claims: 0, counts: {}, attention: [], skipped: true, reason: "snapshot-changed" };
    }
    // Only this derived cache is reconciled. One binding regardless of library size.
    db.prepare("DELETE FROM claim_freshness WHERE claim_id NOT IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(results.map(item => item.claim_id)));
    const write = db.prepare(
      `INSERT INTO claim_freshness(claim_id,status,reason,repository,repo_path,observed_commit,current_commit,checked_at)
       VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(claim_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,
       repository=excluded.repository,repo_path=excluded.repo_path,observed_commit=excluded.observed_commit,
       current_commit=excluded.current_commit,checked_at=excluded.checked_at`,
    );
    for (const r of results) write.run(r.claim_id, r.status, r.reason, r.repository, r.repo_path, r.observed_commit, r.current_commit, checkedAt);
    const retry = inspector.retry() || [...snapshots.values()].some(s => !s.ok);
    db.prepare(`INSERT INTO state(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(key, retry ? "" : fingerprint, checkedAt);
    db.exec("COMMIT");
    return { checked_claims: results.length, counts, attention: results.filter(r => r.status !== "fresh").slice(0, 100), retry };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
