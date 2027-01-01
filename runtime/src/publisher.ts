import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

import type { BusinessWikiConfig, WikiPage, WikiProposal } from "./contracts.js";
import { Store } from "./store.js";
import { atomicWrite, sha256, stableJson, utcNow } from "./util.js";
import { ValidationError, pageTitleKey, referenceKey, validateProposal } from "./validation.js";
import { sourceRoles } from "./source-roles.js";

const WIKI_LINK = /\[\[([a-z0-9][a-z0-9-]{0,79})(?:\|[^\]]+)?\]\]/g;
const MEMORY_SCOPES = new Set(["workspace", "personal", "learning", "experience", "reference", "project"]);

export interface StructuralIssue {
  kind: string;
  page: string;
  message: string;
}

export interface StructuralReport {
  status: "healthy" | "unhealthy";
  errors: StructuralIssue[];
  warnings: StructuralIssue[];
  observations: StructuralIssue[];
  metrics: { pages: number; claims: number; links: number; orphans: number; supplementary_references: number; navigation_links: number; semantic_singletons: number };
}

function symlinkExists(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function realPathExists(path: string): boolean {
  try {
    return !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export function wikiLinkTargets(body: string, links: string[] = []): Set<string> {
  const targets = new Set(links);
  for (const match of body.matchAll(WIKI_LINK)) targets.add(match[1]!);
  return targets;
}

export function structuralReport(store: Store, pages: Map<string, WikiPage>): StructuralReport {
  const errors: StructuralIssue[] = [];
  const warnings: StructuralIssue[] = [];
  const observations: StructuralIssue[] = [];
  let supplementary = 0;
  let navigationLinks = 0;
  const semanticLinked = new Set<string>();
  const titles = new Map<string, string[]>();
  const inbound = new Map<string, number>();
  const outbound = new Map<string, number>();
  const evidenceIds = (page:WikiPage) => new Set([...page.sources,...page.claims.flatMap(claim=>claim.evidence),...(page.applicability?.evidence ?? [])].map(ref=>ref.source_id));
  const ids = new Set<string>();
  for (const page of pages.values()) for (const id of evidenceIds(page)) ids.add(id);
  const found = store.knownEvidence(ids);
  for (const [slug, page] of pages) {
    const normalizedTitle = pageTitleKey(page.title);
    titles.set(normalizedTitle, [...(titles.get(normalizedTitle) ?? []), slug]);
    const links = wikiLinkTargets(page.body, page.links);
    outbound.set(slug, links.size);
    for (const target of links) {
      if (!pages.has(target)) errors.push({ kind: "broken-link", page: slug, message: `missing target ${target}` });
      else inbound.set(target, (inbound.get(target) ?? 0) + 1);
      if (page.tags.includes("system-navigation")) navigationLinks += 1;
      else { semanticLinked.add(slug); semanticLinked.add(target); }
    }
    for (const id of evidenceIds(page)) {
      if (!found.has(id)) errors.push({kind:"missing-evidence",page:slug,message:id});
    }
    const roles = sourceRoles(page);
    const unused = page.sources.filter(source => roles.get(referenceKey(source))?.includes("supplementary")).map(source => source.source_id).sort();
    if (unused.length > 0) {
      supplementary += unused.length;
      observations.push({ kind: "supplementary-page-source", page: slug, message: `Further reading, not evidence assigned to a structured claim: ${unused.join(", ")}` });
    }
    if (page.claims.length === 0) errors.push({ kind: "no-claims", page: slug, message: "page has no structured claims" });
  }
  for (const [title, slugs] of titles) {
    if (slugs.length > 1) errors.push({ kind: "duplicate-title", page: slugs.join(","), message: title });
  }
  if (pages.size > 1) {
    for (const slug of [...pages.keys()].sort()) {
      if ((inbound.get(slug) ?? 0) === 0 && (outbound.get(slug) ?? 0) === 0) {
        warnings.push({ kind: "orphan", page: slug, message: "no inbound wiki links" });
      }
    }
  }
  return {
    status: errors.length === 0 ? "healthy" : "unhealthy",
    errors,
    warnings,
    observations,
    metrics: {
      pages: pages.size,
      claims: [...pages.values()].reduce((total, page) => total + page.claims.length, 0),
      links: [...pages.values()].reduce((total, page) => total + page.links.length, 0),
      orphans: warnings.filter((warning) => warning.kind === "orphan").length,
      supplementary_references: supplementary,
      navigation_links: navigationLinks,
      semantic_singletons: [...pages.values()].filter(page => !page.tags.includes("system-navigation") && !semanticLinked.has(page.slug)).length,
    },
  };
}

export function pageHash(page: WikiPage): string {
  const material = Object.fromEntries(
    Object.entries(page).filter(([key]) => !new Set(["created_at", "updated_at", "content_hash"]).has(key)),
  );
  return sha256(stableJson(material));
}

export function normalizePage(candidate: WikiPage, previous?: WikiPage): WikiPage {
  const now = utcNow();
  const sources = new Map<string, WikiPage["sources"][number]>();
  for (const source of candidate.sources) if (!sources.has(referenceKey(source))) sources.set(referenceKey(source), source);
  let retention = candidate.retention === "ephemeral" ? "ephemeral" : "durable";
  let retentionUntil = String(candidate.retention_until ?? "").trim().slice(0, 64);
  if (retention === "ephemeral" && !Number.isFinite(Date.parse(retentionUntil))) {
    retention = "durable";
    retentionUntil = "";
  } else if (retention !== "ephemeral") retentionUntil = "";
  const page: WikiPage = {
    slug: candidate.slug,
    page_type: candidate.page_type,
    title: candidate.title.trim(),
    aliases: [...new Set(candidate.aliases.map((alias) => alias.trim()).filter(Boolean))],
    summary: candidate.summary.trim(),
    body: candidate.body.trim(),
    memory_scope: MEMORY_SCOPES.has(candidate.memory_scope) ? candidate.memory_scope : "workspace",
    retention,
    retention_until: retentionUntil,
    validity_scope: candidate.validity_scope.trim(),
    status: candidate.status,
    confidence: Math.round(Number(candidate.confidence) * 10_000) / 10_000,
    tags: [...new Set(candidate.tags.map((tag) => tag.trim()).filter(Boolean))],
    links: [...new Set(candidate.links)],
    claims: candidate.claims,
    sources: [...sources.values()],
    ...((candidate.applicability ?? previous?.applicability) ? { applicability: candidate.applicability ?? previous!.applicability! } : {}),
    created_at: previous?.created_at ?? now,
    updated_at: now,
  };
  page.content_hash = pageHash(page);
  if (previous?.content_hash === page.content_hash) return previous;
  return page;
}

function renderPage(page: WikiPage): string {
  const sourceIds = [...new Set(page.sources.map((source) => source.source_id))];
  const lines = [
    "---",
    `id: ${JSON.stringify(page.slug)}`,
    `type: ${JSON.stringify(page.page_type)}`,
    `title: ${JSON.stringify(page.title)}`,
    `aliases: ${JSON.stringify(page.aliases)}`,
    `tags: ${JSON.stringify(page.tags)}`,
    `memory_scope: ${JSON.stringify(page.memory_scope)}`,
    `retention: ${JSON.stringify(page.retention)}`,
    `retention_until: ${JSON.stringify(page.retention_until)}`,
    `status: ${JSON.stringify(page.status)}`,
    `confidence: ${String(page.confidence)}`,
    `validity_scope: ${JSON.stringify(page.validity_scope)}`,
    ...(page.applicability ? [`applicability: ${JSON.stringify(page.applicability)}`] : []),
    `source_ids: ${JSON.stringify(sourceIds)}`,
    `created_at: ${JSON.stringify(page.created_at)}`,
    `updated_at: ${JSON.stringify(page.updated_at)}`,
    "---",
    "",
  ];
  if (!page.body.trimStart().startsWith("#")) lines.push(`# ${page.title}`, "");
  lines.push(page.body, "", "## Structured claims", "");
  for (const claim of page.claims) {
    const citations = claim.evidence.map((item) => `${item.source_id} @ ${item.locator}`).join("; ");
    lines.push(`- **${claim.status} (${claim.confidence.toFixed(2)})** ${claim.text}  \n  Evidence: ${citations}`);
  }
  lines.push("", "## Sources", "");
  const roles = sourceRoles(page);
  const unique = new Map<string, WikiPage["sources"][number]>();
  for (const source of page.sources) if (!unique.has(source.source_id)) unique.set(source.source_id, source);
  for (const source of unique.values()) lines.push(`- \`${source.source_id}\` — ${source.locator} (${roles.get(referenceKey(source))?.join(", ") ?? "supplementary"})`);
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderIndex(pages: Map<string, WikiPage>): string {
  const grouped = new Map<string, WikiPage[]>();
  for (const page of pages.values()) {
    const group = grouped.get(page.page_type);
    if (group) group.push(page);
    else grouped.set(page.page_type,[page]);
  }
  const lines = ["# Business Wiki Index", "", `Current pages: ${pages.size}`, ""];
  for (const type of [...grouped.keys()].sort()) {
    lines.push(`## ${type}`, "");
    for (const page of (grouped.get(type) ?? []).sort((left, right) => left.title.localeCompare(right.title))) {
      lines.push(
        `- [[${page.slug}|${page.title}]] — ${page.summary} (${page.memory_scope}, ${page.status}, ${new Set(page.sources.map((source) => source.source_id)).size} sources)`,
      );
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderOverview(pages: Map<string, WikiPage>): string {
  const count = (field: (page: WikiPage) => string): Map<string, number> => {
    const result = new Map<string, number>();
    for (const page of pages.values()) result.set(field(page), (result.get(field(page)) ?? 0) + 1);
    return result;
  };
  const lines = [
    "# Business Wiki Overview",
    "",
    "This wiki is generated and maintained by read-only Agent sessions. Every durable claim is linked to immutable evidence.",
    "",
    "## Coverage",
    "",
  ];
  for (const [key, value] of [...count((page) => page.page_type)].sort()) lines.push(`- ${key}: ${value}`);
  lines.push("", "## Memory scopes", "");
  for (const [key, value] of [...count((page) => page.memory_scope)].sort()) lines.push(`- ${key}: ${value}`);
  lines.push("", "## Confidence states", "");
  for (const [key, value] of [...count((page) => page.status)].sort()) lines.push(`- ${key}: ${value}`);
  lines.push("", "Start with [[index]]. Verify live code before treating a historical code locator as current.", "");
  return lines.join("\n");
}

function renderPurpose(config: BusinessWikiConfig): string {
  const workspace = config.workspace ?? {};
  const name = String(workspace.name || "this workspace").trim();
  const purpose = String(workspace.purpose || "Durable, evidence-backed knowledge for this workspace.").trim();
  return `# Purpose\n\nThis is a persistent, compounding knowledge artifact for ${name}. ${purpose}\nIt stores evidence-backed workspace facts plus reusable personal, learning,\nreference, experience and project memory. Greetings, idle status chatter,\nduplicates, unsafe material and unsupported model answers remain outside the\npublished Wiki.\n\nThe raw evidence is immutable. The configured Agent proposes changes; deterministic gates publish them.\nCode changes and merge requests happen only when the user explicitly asks for them and\nare outside Wiki maintenance authority.\n`;
}

const SCHEMA_DOCUMENT = `# Schema

Each page has YAML frontmatter with an id, type, memory scope, retention policy,
aliases, status, confidence, validity scope, timestamps and source IDs. Important
statements also appear in \`Structured claims\`, each with its own status, confidence
and evidence locator.

Statuses:

- \`verified\`: directly supported by current authoritative evidence.
- \`provisional\`: useful but incompletely verified.
- \`disputed\`: credible evidence conflicts and no safe resolution exists.

Wiki links use \`[[slug]]\`. \`index.md\`, \`overview.md\` and \`log.md\` are generated by the
publisher and never authored directly by an Agent.
`;

export class Publisher {
  readonly config: BusinessWikiConfig;
  readonly store: Store;

  constructor(config: BusinessWikiConfig, store: Store) {
    this.config = config;
    this.store = store;
  }

  bootstrap(): Record<string, unknown> {
    const current = this.store.getState("current_generation");
    if (current) return { published: false, generation_id: current, reason: "already initialized" };
    return this.publishPages(new Map(), "bootstrap", []);
  }

  publish(proposal: WikiProposal, reason: string): Record<string, unknown> {
    validateProposal(this.config, this.store, proposal);
    if (proposal.decision === "noop" || proposal.decision === "quarantine") {
      return { published: false, generation_id: this.store.getState("current_generation"), reason: proposal.reason };
    }
    const parent = this.store.getState("current_generation");
    const current = this.store.currentWikiPages();
    const pages = new Map(current);
    const changed: string[] = [];
    for (const candidate of proposal.pages) {
      const normalized = normalizePage(candidate, current.get(candidate.slug));
      if (!current.has(candidate.slug) || current.get(candidate.slug)?.content_hash !== normalized.content_hash) changed.push(candidate.slug);
      pages.set(candidate.slug, normalized);
    }
    if (changed.length === 0) {
      return {
        published: false,
        generation_id: this.store.getState("current_generation"),
        reason: "proposal is byte-equivalent to current pages",
      };
    }
    return this.publishPages(pages, reason, changed, parent);
  }

  rollbackLastKnownGood(reason: string): Record<string, unknown> {
    const current = this.store.getState("current_generation");
    for (const generationId of this.store.rollbackGenerationIds(current)) {
      const historical = this.store.pagesForGeneration(generationId);
      const info = this.store.generationInfo(generationId);
      if (!info) continue;
      if (historical.size === 0 && Number(info.page_count ?? 0) !== 0) continue;
      if ([...historical.values()].some((page) => page.content_hash !== pageHash(page))) continue;
      if (historical.size === 0) return this.publishPages(new Map(), `${reason}; restored empty ${generationId}`, []);
      const report = structuralReport(this.store, historical);
      if (report.errors.length > 0) continue;
      return this.publishPages(historical, `${reason}; restored ${generationId}`, [...historical.keys()].sort());
    }
    throw new ValidationError(["no prior generation passes current structural gates"]);
  }

  private publishPages(pages: Map<string, WikiPage>, reason: string, changed: string[], expectedParent?:string|null): Record<string, unknown> {
    const health = structuralReport(this.store, pages);
    if (health.errors.length > 0) {
      throw new ValidationError(health.errors.map((item) => `${item.kind}:${item.page}:${item.message}`));
    }
    const parent = this.store.getState("current_generation");
    if (expectedParent !== undefined && parent !== expectedParent) throw new Error("generation changed during publication");
    const fingerprint = sha256(stableJson(Object.fromEntries([...pages].sort().map(([slug, page]) => [slug, page.content_hash])))).slice(0, 12);
    const timestamp = utcNow().replaceAll(":", "");
    let generationId = `gen-${timestamp}-${fingerprint}`;
    const generations = join(this.config._brain_home, "generations");
    if (existsSync(join(generations, generationId))) generationId = `${generationId}-${randomUUID().slice(0, 8)}`;
    const staging = join(generations, `.staging-${randomUUID().replaceAll("-", "")}`);
    const wiki = join(staging, "wiki");
    const pageDirectory = join(wiki, "pages");
    mkdirSync(pageDirectory, { recursive: true, mode: 0o700 });
    try {
      // The private staging directory is renamed as one unit. Each page is
      // a separate file, so editing a draft can never change historic bytes.
      for (const [slug, page] of pages) {
        if (slug.includes("/") || slug.includes("\\") || !slug) throw new Error("unsafe publication slug");
        writeFileSync(join(pageDirectory,slug+".md"),renderPage(page),{flag:"wx",mode:0o600});
      }
      atomicWrite(join(wiki, "purpose.md"), renderPurpose(this.config), 0o600);
      atomicWrite(join(wiki, "schema.md"), SCHEMA_DOCUMENT, 0o600);
      atomicWrite(join(wiki, "index.md"), renderIndex(pages), 0o600);
      atomicWrite(join(wiki, "overview.md"), renderOverview(pages), 0o600);
      let previousLog = "";
      if (parent) {
        const path = join(generations, parent, "wiki", "log.md");
        if (existsSync(path)) previousLog = readFileSync(path, "utf8").trimEnd();
      }
      const entry = [
        `## [${utcNow()}] publish | ${generationId}`,
        "",
        `- Parent: ${parent ?? "none"}`,
        `- Reason: ${reason}`,
        `- Changed pages: ${changed.length > 0 ? changed.join(", ") : "none"}`,
        `- Health: ${health.status}`,
      ].join("\n");
      atomicWrite(join(wiki, "log.md"), previousLog ? `${previousLog}\n\n${entry}\n` : `# Wiki Log\n\n${entry}\n`, 0o600);
      atomicWrite(
        join(staging, "manifest.json"),
        `${JSON.stringify(
          {
            generation_id: generationId,
            parent_id: parent,
            created_at: utcNow(),
            reason,
            changed_pages: changed,
            page_hashes: Object.fromEntries([...pages].sort().map(([slug, page]) => [slug, page.content_hash])),
            health,
          },
          null,
          2,
        )}\n`,
        0o600,
      );
      const final = join(generations, generationId);
      renameSync(staging, final);
      const link = join(this.config._brain_home, "wiki");
      if (realPathExists(link)) throw new Error(`refusing to replace non-symlink wiki path: ${link}`);
      this.store.recordGeneration(generationId, parent, reason, relative(this.config._brain_home, final), pages, health, expectedParent ? changed : undefined);
      this.reconcileCurrentPointer();
      return { published: true, generation_id: generationId, changed_pages: changed, health };
    } catch (error) {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  reconcileCurrentPointer(): Record<string, unknown> {
    const generationId = this.store.getState("current_generation");
    if (!generationId) throw new ValidationError(["no current generation to activate"]);
    const generationDirectory = join(this.config._brain_home, "generations", generationId, "wiki");
    const manifest = join(this.config._brain_home, "generations", generationId, "manifest.json");
    if (!existsSync(generationDirectory) || !existsSync(manifest)) {
      throw new ValidationError([`current generation files are missing: ${generationId}`]);
    }
    const link = join(this.config._brain_home, "wiki");
    if (realPathExists(link)) throw new Error(`refusing to replace non-symlink wiki path: ${link}`);
    const desired = join("generations", generationId, "wiki");
    let changed = !symlinkExists(link) || readlinkSync(link) !== desired;
    if (changed) {
      const temporary = join(this.config._brain_home, `.wiki-${randomUUID().replaceAll("-", "")}`);
      symlinkSync(desired, temporary);
      renameSync(temporary, link);
    }
    const statePath = join(this.config._brain_home, "state", "current-generation");
    const expected = `${generationId}\n`;
    let existing = "";
    try {
      existing = readFileSync(statePath, "utf8");
    } catch {
      // Missing state pointer is repaired below.
    }
    if (existing !== expected) {
      atomicWrite(statePath, expected, 0o600);
      changed = true;
    }
    return { generation_id: generationId, changed };
  }
}
