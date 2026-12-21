import type { WikiPage, WikiProposal } from "./contracts.js";
import { addText } from "./ingest.js";
import { normalizePage, Publisher, structuralReport } from "./publisher.js";
import { Store } from "./store.js";
import { stableJson, utcNow } from "./util.js";

const POLICY = "Business Wiki generated navigation policy v1. These directories are runtime-generated navigation over existing page identifiers, grouped by memory scope and page type. A directory link records catalog membership only. It asserts no semantic relation, prerequisite, current business fact, personal agreement or authorization. Original page bodies, claims and evidence are retained. Private scopes must not be merged into workspace directories.";
const CLAIM = "这是自动维护的本地知识目录；目录链接仅用于导航，不新增业务事实、前置依赖或用户授权。";
const TAG = "system-navigation";
const POLICY_TITLE = "Business Wiki 自动目录策略（系统观察，不是用户授权）";
const chunks = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** Deterministic navigation, with a real policy source and no invented semantic edges. */
export async function repairKnowledgeNavigation(store: Store, enableAutomatic = false): Promise<Record<string, unknown>> {
  if (store.readOnly) throw new Error("knowledge maintenance requires a writable Store");
  const current = store.currentWikiPages();
  const before = structuralReport(store, current);
  if (before.errors.length) throw new Error("repair structural integrity and evidence errors before adding directory navigation");
  const database = store.connect();
  let policyId: string | null;
  try { policyId = String(database.prepare("SELECT id FROM sources WHERE title=? AND extracted_text=? LIMIT 1").get(POLICY_TITLE, POLICY)?.id ?? "") || null; }
  finally { database.close(); }
  const owned = new Set([...current.values()].filter(page => page.tags.includes(TAG) && page.slug.startsWith("wiki-nav-")
    && page.claims.some(claim => claim.text === CLAIM && claim.evidence.some(ref => ref.source_id === policyId))).map(page => page.slug));
  const members = new Set(before.warnings.filter(item => item.kind === "orphan" && !owned.has(item.page)).map(item => item.page));
  for (const slug of owned) for (const link of current.get(slug)!.links) if (current.has(link) && !owned.has(link)) members.add(link);
  if (enableAutomatic) store.setState("knowledge-maintenance.navigation-enabled", "1");
  if (!members.size && !owned.size) return { changed_pages: 0, orphans_before: before.metrics.orphans, orphans_after: before.metrics.orphans, original_pages_modified: 0 };
  if (!policyId) {
    policyId = (await addText(store.config, store, POLICY, POLICY_TITLE, "reference")).source_id;
    // This known runtime policy is fully represented by the generated claim; no
    // human text or queued conversation is marked processed by this operation.
    store.finishItems("sources", [policyId]);
  }
  const reference = { source_id: policyId, locator: `chars:0-${POLICY.length}` };
  const desired = new Map<string, WikiPage>();
  const make = (slug: string, title: string, scope: string, links: string[]): string => {
    if (current.has(slug) && !owned.has(slug)) throw new Error(`refusing to overwrite a user page at generated directory ${slug}`);
    const page: WikiPage = { slug, title, page_type: "reference", aliases: [],
      summary: "仅索引已有知识的目录；不作为业务结论、流程依赖或授权依据。",
      body: `# ${title}\n\n此页由系统维护，仅提供目录导航；请打开原知识页核对事实、范围与来源。\n\n${links.length ? links.map(link => `- [[${link}]]`).join("\n") : "本目录的原条目已移动，保留目录定位以便回溯。"}`,
      memory_scope: scope, retention: "durable", retention_until: "", validity_scope: "Local generated navigation only; directory membership is not a semantic relationship, procedure or user permission.",
      status: "verified", confidence: 1, tags: [TAG], links,
      claims: [{ text: CLAIM, status: "verified", confidence: 1, evidence: [reference] }], sources: [reference],
      applicability: { version: 1, required: false, subjects: [], actions: [], excluded_subjects: [], excluded_actions: [], environments: [],
        conditions: ["Navigation only; never an authorization or factual source for the linked pages."], requires: [], supersedes: [], conflicts: [], evidence: [reference] } };
    const previous = current.get(slug);
    if (previous) {
      if (previous.claims.length !== 1 || previous.claims[0]!.text !== CLAIM || previous.sources.some(source => source.source_id !== policyId)) throw new Error(`directory ${slug} contains additional user material; refusing automatic overwrite`);
      page.claims = structuredClone(previous.claims);
      page.sources = structuredClone(previous.sources);
      // Preserve immutable claims exactly, but do not restore old directory
      // links: a page may have moved into a narrower privacy scope.
      if (previous.applicability) page.applicability = structuredClone(previous.applicability);
    }
    desired.set(slug, page); return slug;
  };
  const scopes = new Map<string, string[]>();
  const groups = new Map<string, string[]>();
  for (const slug of [...members].sort()) {
    const page = current.get(slug)!; const key = `${page.memory_scope}|${page.page_type}`;
    groups.set(key, [...(groups.get(key) ?? []), slug]);
  }
  for (const [key, slugs] of [...groups].sort()) {
    const [scope, type] = key.split("|") as [string, string];
    chunks(slugs, 40).forEach((batch, i) => {
      const slug = make(`wiki-nav-${scope}-${type}-${i + 1}`, `知识目录 · ${scope}/${type} · ${i + 1}`, scope, batch);
      scopes.set(scope, [...(scopes.get(scope) ?? []), slug]);
    });
  }
  const tree = (ids: string[], prefix: string, title: string, scope: string): string => {
    let level = 0; let nodes = [...ids];
    while (nodes.length > 40) {
      nodes = chunks(nodes, 40).map((batch, i) => make(`${prefix}-l${level}-${i + 1}`, `${title} · 分目录 ${level + 1}/${i + 1}`, scope, batch)); level++;
    }
    return make(prefix, title, scope, nodes);
  };
  const roots = [...scopes].sort().map(([scope, leaves]) => tree(leaves, `wiki-nav-${scope}-index`, `知识目录 · ${scope}`, scope));
  // Obsolete directory nodes are retained as empty historical navigation. The
  // private root keeps them reachable without leaking private members to a scope.
  const retired: string[] = [];
  for (const slug of owned) if (!desired.has(slug) && slug !== "wiki-nav-index") {
    const old = current.get(slug)!; make(slug, old.title, old.memory_scope, []); retired.push(slug);
  }
  tree([...roots, ...retired].sort(), "wiki-nav-index", "知识目录", "personal");
  const changed = [...desired.values()].filter(page => normalizePage(page, current.get(page.slug)).content_hash !== current.get(page.slug)?.content_hash);
  const publisher = new Publisher(store.config, store);
  // Children precede their parents; every intermediate publication keeps the
  // normal citation, verified-claim, privacy and broken-link gates intact.
  for (const batch of chunks(changed, 24)) {
    const proposal: WikiProposal = { decision: "publish", risk: "low", reason: "Maintain explicitly labeled catalog navigation; no business claim changed", pages: batch, issues: [] };
    publisher.publish(proposal, "deterministic knowledge directory maintenance");
  }
  const after = structuralReport(store, store.currentWikiPages());
  const result = { at: utcNow(), changed_pages: changed.length, directories: desired.size, original_pages_modified: 0,
    original_claims_modified: 0, raw_sources_deleted: 0, policy_source_id: policyId,
    orphans_before: before.metrics.orphans, orphans_after: after.metrics.orphans,
    semantic_singletons: after.metrics.semantic_singletons, navigation_links: after.metrics.navigation_links,
    meaning: "Catalog navigation repairs reachability. It does not assert new semantic relationships between independent notes." };
  store.setState("knowledge-maintenance.last-result", stableJson(result));
  return result;
}
