import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { beforeEach, afterEach } from "node:test";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { BusinessWikiConfig } from "../src/contracts.js";
import { refreshClaimFreshness } from "../src/freshness.js";
import { addText } from "../src/ingest.js";
import { Store } from "../src/store.js";

let root: string, repo: string, source: string;
let config: BusinessWikiConfig;
let store: Store;
let db: DatabaseSync;
const fingerprint = "claim-freshness.fingerprint";
const path = "test[ab].md";
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
function commit() {
  git("add", "-A");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-m", "fixture");
  return git("rev-parse", "HEAD");
}
function startRepository() {
  config.roots = [{ id: "fixture", path: "checkout" }];
  mkdirSync(repo);
  git("init", "-b", "main");
  writeFileSync(join(repo, path), "original");
  writeFileSync(join(repo, "testa.md"), "different");
  return commit();
}
function observe(id: string, head: string, dirty = false) {
  db.prepare(`INSERT INTO source_observations
    (id,source_id,origin_id,original_uri,observed_at,repository,repo_path,branch,base_commit,repo_dirty,path_state,git_blob_oid,content_hash)
    VALUES(?,?,?,?,?,'fixture',?,'main',?,?,?,?,?)`)
    .run(id, source, id, "fixture", id, path, head, Number(dirty), dirty ? "modified" : "clean", git("rev-parse", head + ":" + path), id);
}
function claim(id: string, refs: unknown) {
  db.prepare("INSERT INTO claims VALUES(?,'record','statement','verified',1,?,'g1','now',NULL)").run(id, JSON.stringify(refs));
}
function run() { return refreshClaimFreshness(config, store); }
function status(id: string) { return db.prepare("SELECT status FROM claim_freshness WHERE claim_id=?").get(id)?.status; }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bw-freshness-"));
  repo = join(root, "checkout");
  const initialized = initializeWorkspace(root, { rootsMode: "none" });
  config = loadConfig(String(initialized.brain_home));
  store = new Store(config, { readOnly: false });
  store.initialize();
  source = (await addText(config, store, "original evidence", "Original", "operation-record")).source_id;
  db = store.connect();
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

test("large active sets, large evidence lookups and no repositories never expand SQL bindings", () => {
  const ids = Array.from({ length: 33_000 }, (_, i) => "absent-" + i);
  assert.deepEqual(store.evidenceRecords([...ids, source]).map(r => r.id), [source]);
  db.prepare(`WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<33000)
    INSERT INTO claims SELECT 'claim-'||x,'record','text','verified',1,?,'g1','now',NULL FROM seq`)
    .run(JSON.stringify([{ source_id: source }]));
  db.exec("INSERT INTO claim_freshness(claim_id,status,checked_at) VALUES('obsolete','fresh','before')");
  assert.equal(run().checked_claims, 0);
  assert.equal(status("obsolete"), undefined);
  assert.equal(run().skipped, true);
  const head = startRepository();
  observe("obs", head);
  assert.deepEqual(run().counts, { fresh: 33000 });
  assert.equal(run().checked_claims, 33_000);
  db.exec("UPDATE claims SET superseded_at='later' WHERE id='claim-33000'");
  store.setState("current_generation", "g2");
  assert.equal(run().checked_claims, 32_999);
  assert.equal(status("claim-33000"), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM claims").get()?.n, 33_000);
});

test("pinned observations survive recapture and literal paths compare by blob across commits", () => {
  const initial = startRepository();
  observe("first", initial);
  claim("pinned", [{ source_id: source, observation_id: "first" }]);
  claim("legacy", [{ id: source }]);
  claim("mismatched", [{ source_id: "unrelated", observation_id: "first" }]);
  claim("missing", [{ source_id: source, observation_id: "absent" }]);
  claim("bad", [null]);
  claim("ordinary", [{ source_id: "non-code" }]);
  assert.deepEqual(run().counts, { fresh: 2, unknown: 3 });
  assert.equal(status("ordinary"), undefined);
  writeFileSync(join(repo, "other"), "unrelated");
  assert.deepEqual(run().counts, { unknown: 5 });
  commit();
  assert.deepEqual(run().counts, { fresh: 2, unknown: 3 });
  writeFileSync(join(repo, path), "now different");
  const updated = commit();
  observe("later", updated);
  observe("unclean", updated, true);
  claim("dirty", [{ source_id: source, observation_id: "unclean" }]);
  claim("mixed", ["later", "absent", "first"].map(observation_id => ({ source_id: source, observation_id })));
  assert.deepEqual(run().counts, { stale: 2, unknown: 5 });
  assert.equal(status("pinned"), "stale");
  assert.equal(status("mixed"), "stale");
  assert.equal(status("legacy"), "unknown");
  assert.equal(status("dirty"), "unknown");
  assert.equal(status("mismatched"), "unknown");
  rmSync(join(repo, path));
  commit();
  run();
  assert.match(String(db.prepare("SELECT reason FROM claim_freshness WHERE claim_id='pinned'").get()?.reason), /no longer exists/);
});

test("a failed cache commit retains both the prior checks and the prior fingerprint", () => {
  observe("obs", startRepository());
  claim("first", [{ source_id: source }]);
  run();
  const before = store.getState(fingerprint);
  writeFileSync(join(repo, path), "dirty");
  db.exec(`CREATE TRIGGER simulate_failure BEFORE INSERT ON state WHEN NEW.key='claim-freshness.fingerprint'
      BEGIN SELECT RAISE(ABORT, 'fixture error'); END;`);
  assert.throws(run, /fixture error/);
  assert.equal(status("first"), "fresh");
  assert.equal(store.getState(fingerprint), before);
  db.exec("DROP TRIGGER simulate_failure");
  run();
  assert.equal(status("first"), "unknown");
  assert.notEqual(store.getState(fingerprint), before);
});

test("a publication during Git inspection discards the obsolete snapshot and retries", () => {
  observe("obs", startRepository());
  claim("first", [{ source_id: source }]);
  const connect = store.connect.bind(store);
  store.connect = () => {
    const connection = connect();
    const exec = connection.exec.bind(connection);
    connection.exec = (sql: string) => {
      if (sql === "BEGIN IMMEDIATE") db.exec("INSERT OR REPLACE INTO state VALUES('current_generation','new','now')");
      return exec(sql);
    };
    return connection;
  };
  try {
    assert.equal(run().reason, "snapshot-changed");
    assert.equal(status("first"), undefined);
  } finally { store.connect = connect; }
  assert.deepEqual(run().counts, { fresh: 1 });
});
