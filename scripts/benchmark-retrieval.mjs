// Run against any packaged CLI on an isolated, reproducible corpus. Never open an
// existing user library, even when a caller passes a real working directory.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeWorkspace } from "../runtime/dist/src/bootstrap.js";
import { loadConfig } from "../runtime/dist/src/config.js";
import { Store } from "../runtime/dist/src/store.js";
import { workspaceSubject } from "../runtime/dist/src/context-identity.js";
import { addText } from "../runtime/dist/src/ingest.js";
import { ensureSemanticIndex } from "../runtime/dist/src/semantic.js";

const dir = resolve(process.argv[2] || mkdtempSync(join(tmpdir(), "wiki-benchmark-")));
const resources = realpathSync(process.argv[3] || fileURLToPath(new URL("../src/brainwiki/resources", import.meta.url)));
const cli = join(resources, "runtime-ts/business-wiki-oss.mjs");
const sha = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
if (!existsSync(cli)) throw new Error("Build the package first.");
mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(dir, "machine");
process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES = resources;
process.env.BUSINESS_WIKI_OSS_UPDATE_NOTIFY = "0";
process.env.HOME = dir;
const sizes = (process.env.WIKI_BENCH_SIZES ?? "700,3500,21000").split(",").map(Number);
const words = ["部署", "变更", "配置", "回退", "权限", "上传", "安全检查", "依赖", "审核", "告警"];
for (const size of sizes) {
  if (!Number.isInteger(size) || size < 100 || size > 100000) throw new Error("Invalid corpus size.");
  const root = join(dir, "isolated-" + size);
  const receipt = join(root, "synthetic-corpus.json");
  if (!existsSync(receipt)) {
    mkdirSync(root, { mode: 0o700 });
    const home = initializeWorkspace(root, { rootsMode: "none", name: "fixture" }).brain_home;
    const cfg = loadConfig(home),
      store = new Store(cfg, { readOnly: false });
    store.initialize();
    const source = await addText(
      cfg,
      store,
      "合成测试资料。核对审批范围，保留操作记录。",
      "fixture notes",
      "operation-record",
    );
    store.finishItems("sources", [source.source_id]);
    const ref = { source_id: source.source_id, locator: "fixture" };
    const workspace = workspaceSubject(cfg).id;
    const pages = new Map();
    for (let i = 0; i < size; i++) {
      const slug = "guide-" + String(i).padStart(6, "0");
      const subject = i % 3 === 0 ? "repo:example.invalid/project-" + (i % 9) : workspace;
      const word = words[i % words.length];
      const app = {
        version: 1,
        subjects: [{ id: subject, aliases: ["fixture", "area" + (i % 120), "module" + (i % 257)] }],
        actions: [{ id: "task" + (i % 16), aliases: [word, "step" + i] }],
        excluded_subjects: [],
        excluded_actions: [],
        environments: i % 7 === 2 ? ["staging"] : [],
        conditions: ["执行前检查授权范围"],
        required: true,
        requires: i === 1 ? ["guide-000002"] : [],
        supersedes: i === 4 ? ["guide-000005"] : [],
        conflicts: i === 7 ? ["guide-000008"] : [],
        evidence: [ref],
      };
      const summary = word + "应复核审批记录、版本和前置条件，保留来源。ticket" + i;
      const page = {
        slug,
        page_type: "reference",
        title: word + "流程 " + i,
        aliases: ["recipe-" + i],
        summary,
        body: summary + " release-" + i + " 记录正文 " + "跨项目核查".repeat(i % 151 === 0 ? 2500 : 12),
        memory_scope: "workspace",
        retention: "durable",
        retention_until: i % 97 === 0 ? "2001-01-01T00:00:00Z" : "",
        validity_scope: i % 4 === 0 ? "fixture" : "area" + (i % 120),
        status: i % 47 === 0 ? "disputed" : "verified",
        confidence: 0.92,
        tags: ["guide", "release"],
        links: [],
        sources: [ref],
        claims: [{ text: summary, status: "verified", confidence: 0.92, evidence: [ref] }],
        ...(i % 5 === 0 ? {} : { applicability: app }),
      };
      pages.set(slug, { ...page, content_hash: sha(page) });
    }
    store.recordGeneration("fixture-v1", store.getState("current_generation"), "fixture", "fixture", pages, {});
    ensureSemanticIndex(store);
    writeFileSync(receipt, JSON.stringify({ size, fixture: 1 }), { mode: 0o600 });
  }
  if (
    realpathSync(root) !== join(realpathSync(dir), "isolated-" + size) ||
    readFileSync(receipt, "utf8") !== JSON.stringify({ size, fixture: 1 })
  )
    throw new Error("Invalid fixture");
  const brain = join(root, ".business-wiki-oss");
  if (process.argv.includes("--upgrade")) new Store(loadConfig(brain), { readOnly: false }).initialize();
  const queries = Array.from({ length: 20 }, (_, i) => {
    const n = i === 12 ? 151 : i + 1;
    return i === 18
      ? ["absentnomatch"]
      : i === 19
        ? ["ticket21", "--version-filter", "release-21"]
        : [
            "ticket" + n + " " + words[n % 10],
            ...(i % 4 === 3
              ? ["--action", "task" + (n % 16)]
              : i % 4 === 2
                ? ["--subject", "repo:example.invalid/project-0"]
                : []),
          ];
  });
  queries.push(...queries.slice(0, 4));
  for (const [index, args] of queries.entries()) {
    if (process.env.WIKI_BENCH_QUERY && Number(process.env.WIKI_BENCH_QUERY) !== index) continue;
    const started = performance.now();
    const p = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        cli,
        "--brain-home",
        brain,
        index % 2 ? "brief" : "search",
        ...args,
        "--json",
        "--no-record",
        "--max-chars",
        "18000",
        ...(process.argv.includes("--compact") ? ["--compact"] : []),
      ],
      { cwd: root, timeout: 120000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
    );
    const ms = Math.round(performance.now() - started);
    if (p.status !== 0) {
      console.log(JSON.stringify({ size, index, ms, rc: p.status, error: p.stderr.slice(-400) }));
      process.exitCode = 1;
      if (!index) break;
      continue;
    }
    const d = JSON.parse(p.stdout),
      t = d.task_context;
    console.log(
      JSON.stringify({
        size,
        index,
        ms,
        rc: p.status,
        bytes: Buffer.byteLength(p.stdout),
        entries: t.entry_count,
        context: t.id,
        ranked: (d.pages ?? d.facts).map((x) => x.slug),
        delivered: t.entries.map((x) => x.slug),
        pending: t.pending,
        gaps: t.gap_count ?? t.gaps.length,
        timing: d.timings_ms ?? null,
      }),
    );
  }
}
