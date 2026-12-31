import type {
  BusinessWikiConfig,
  EvidenceReference,
  KnowledgeApplicability,
  InvestigatorAnalysis,
  ProposalReview,
  WikiPage,
  WikiProposal,
} from "./contracts.js";
import { Store } from "./store.js";
import { cloneJson, safeSlug, stableJson } from "./util.js";
import { referenceKey, repositoryField, reviewObjection, validateReview, validateWithSchema, ValidationError } from "./validation.js";

type JsonObject = Record<string, unknown>;

const PAGE_TYPES = new Set([
  "business-concept",
  "component",
  "api-contract",
  "flow",
  "decision",
  "procedure",
  "incident",
  "operation-record",
  "synthesis",
  "source-summary",
  "learning-note",
  "personal-preference",
  "reference",
  "checklist",
  "project-context",
]);

const PAGE_TYPE_ALIASES: Record<string, string> = {
  architecture: "business-concept",
  "workspace-structure": "business-concept",
  "repository-guide": "component",
  repository: "component",
  "coding-policy": "procedure",
  "branching-policy": "procedure",
  policy: "procedure",
  guide: "procedure",
  "memory-policy": "decision",
  "repository-architecture": "component",
  "component-convention": "procedure",
  "bff-convention": "procedure",
  "static-service-convention": "procedure",
  "mr-policy": "procedure",
  note: "learning-note",
  "study-note": "learning-note",
  preference: "personal-preference",
  "user-preference": "personal-preference",
  "reference-note": "reference",
  "todo-checklist": "checklist",
  project: "project-context",
};

const MEMORY_SCOPE_ALIASES: Record<string, string> = {
  business: "workspace",
  "business-workspace": "workspace",
  work: "workspace",
  user: "personal",
  preference: "personal",
  study: "learning",
  experiment: "experience",
  operation: "experience",
  "project-context": "project",
  temporary: "project",
  "short-lived": "project",
};
const MEMORY_SCOPES = new Set(["workspace", "personal", "learning", "experience", "reference", "project"]);
const LINK_PATTERN = /\[\[([a-z0-9][a-z0-9-]{0,79})(?:\|[^\]]+)?\]\]/g;

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// Check the response envelope before normalization. A successful process
// exit only tells us that the provider returned. It cannot establish that
// the provider reviewed the evidence or decided to skip it.
function required(value: JsonObject, key: string, aliases: string[]): unknown {
  const keys = [key, ...aliases].filter(name => value && Object.hasOwn(value, name));
  const first = keys[0];
  if (!first) throw new ValidationError([`$: missing required property ${key}`]);
  const field = value[first];
  if (keys.length > 1 && keys.some(name => stableJson(value[name]) !== stableJson(field))) {
    throw new ValidationError([`$.${key}: conflicting field names`]);
  }
  return field;
}

function requiredText(value: JsonObject, key: string, ...aliases: string[]): string {
  const text = required(value, key, aliases);
  if (typeof text !== "string" || !text.trim()) throw new ValidationError([`$.${key}: expected nonempty text`]);
  return text;
}

function requiredList(value: JsonObject, key: string, limit: number, ...aliases: string[]): unknown[] {
  const items = required(value, key, aliases);
  if (!Array.isArray(items) || items.length > limit) throw new ValidationError([`$.${key}: expected an array of up to ${limit} items`]);
  for (const [index, item] of items.entries()) {
    if (typeof item === "string" ? !item.trim() : !item || typeof item !== "object" || Array.isArray(item)) {
      throw new ValidationError([`$.${key}[${index}]: invalid list item`]);
    }
  }
  return items;
}

function riskValue(value: JsonObject): "low" | "medium" | "high" {
  const text = requiredText(value, "risk").trim().toLowerCase().replace(/[ -]risk$/, "");
  if (text === "low" || text === "medium" || text === "high") return text;
  throw new ValidationError(["$.risk: expected low, medium or high"]);
}

function confidenceValue(value: unknown, risk: "low" | "medium" | "high"): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.min(1, value));
  const text = String(value ?? "").toLocaleLowerCase();
  if (text === "high" || text === "verified") return 0.92;
  if (text === "medium" || text === "provisional") return 0.7;
  if (text === "low") return 0.45;
  return { low: 0.9, medium: 0.7, high: 0.5 }[risk];
}

export function normalizeMemoryScope(value: unknown, pageType = "", tags: string[] = []): string {
  let text = String(value ?? "").trim().toLocaleLowerCase().replaceAll("_", "-");
  text = MEMORY_SCOPE_ALIASES[text] ?? text;
  if (MEMORY_SCOPES.has(text)) return text;
  const normalizedTags = new Set(tags.map((tag) => tag.trim().toLocaleLowerCase()));
  if (pageType === "personal-preference" || normalizedTags.has("personal")) return "personal";
  if (pageType === "learning-note" || normalizedTags.has("learning")) return "learning";
  if (pageType === "reference") return "reference";
  if (pageType === "project-context" || normalizedTags.has("project")) return "project";
  if (pageType === "operation-record" && normalizedTags.has("personal")) return "experience";
  return "workspace";
}

export function normalizeRetention(value: unknown): string {
  const text = String(value ?? "").trim().toLocaleLowerCase().replaceAll("_", "-");
  if (["temporary", "short-lived", "candidate", "ephemeral"].includes(text)) return "ephemeral";
  return "durable";
}

function validExpiry(value: string): boolean {
  return value.length > 0 && Number.isFinite(Date.parse(value));
}

function normalizeReference(value: unknown, defaults: Map<string, EvidenceReference>): EvidenceReference | null {
  if (typeof value === "string") {
    const fallback = defaults.get(value);
    return { source_id: value.slice(0, 160), locator: fallback?.locator ?? "source", ...(fallback?.observation_id ? { observation_id: fallback.observation_id } : {}) };
  }
  const raw = object(value);
  const sourceId = String(raw.source_id ?? raw.id ?? "").slice(0, 160);
  const fallback = defaults.get(sourceId);
  const locator = String(raw.locator ?? raw.location ?? fallback?.locator ?? "").slice(0, 1000);
  const observationId = String(raw.observation_id ?? fallback?.observation_id ?? "").slice(0, 160);
  if (!sourceId || !locator) return null;
  return { source_id: sourceId, locator, ...(observationId ? { observation_id: observationId } : {}) };
}

function uniqueReferences(values: EvidenceReference[], limit: number): EvidenceReference[] {
  const result = new Map<string, EvidenceReference>();
  for (const value of values) if (!result.has(referenceKey(value))) result.set(referenceKey(value), value);
  return [...result.values()].slice(0, limit);
}

function uniqueExactClaims(claims: WikiPage["claims"]): WikiPage["claims"] {
  const seen = new Set<string>();
  return claims.filter(claim => {
    const key = stableJson({ ...claim, text: claim.text.normalize("NFC").trim().replace(/\s+/g, " ") });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function bindApplicabilityEvidence(sources: EvidenceReference[], applicability: KnowledgeApplicability): KnowledgeApplicability {
  if (!applicability || !Array.isArray(applicability.evidence)) throw new ValidationError(["applicability requires structured evidence references"]);
  const bound = applicability.evidence.map(reference => {
    const candidates = sources.filter(source => source.source_id === reference.source_id &&
      (!reference.observation_id || source.observation_id === reference.observation_id));
    if (candidates.length !== 1) throw new ValidationError([`applicability evidence ${reference.source_id} is unknown or ambiguous; use an exact page source/observation`]);
    return cloneJson(candidates[0]!);
  });
  return { ...cloneJson(applicability), evidence: uniqueReferences(bound, 24) };
}

export function normalizeProposal(value: JsonObject): WikiProposal {
  const rawDecision = requiredText(value, "decision").trim().toLowerCase();
  const translated = ({ update: "publish", create: "publish", accept: "publish", skip: "noop", reject: "quarantine" } as Record<string, string>)[rawDecision] ?? rawDecision;
  if (!["publish", "provisional", "disputed", "quarantine", "noop"].includes(translated)) {
    throw new ValidationError(["$.decision: unknown proposal decision"]);
  }
  const decision = translated as WikiProposal["decision"];
  const risk = riskValue(value);
  const reason = requiredText(value, "reason");
  const proposed = requiredList(value, "pages", 24);
  if (decision === "noop" && proposed.length) throw new ValidationError(["$.pages: noop cannot contain page changes"]);
  const pages: WikiPage[] = [];
  for (const rawCandidate of proposed) {
    if (typeof rawCandidate === "string") throw new ValidationError(["$.pages: expected page objects"]);
    const candidate = object(rawCandidate);
    const rawType = String(candidate.page_type ?? candidate.type ?? "business-concept").trim().toLocaleLowerCase();
    const pageType = PAGE_TYPES.has(rawType) ? rawType : PAGE_TYPE_ALIASES[rawType] ?? "business-concept";
    let sources = uniqueReferences(
      array(candidate.sources).map((item) => normalizeReference(item, new Map())).filter((item): item is EvidenceReference => Boolean(item)),
      24,
    );
    const sourceDefaults = new Map(sources.map((source) => [source.source_id, source]));
    let status = String(candidate.status ?? "").trim().toLocaleLowerCase();
    const explicitStatus = new Set(["verified", "provisional", "disputed"]).has(status);
    if (!explicitStatus) {
      status = decision === "disputed" ? "disputed" : decision === "provisional" || decision === "quarantine" || risk !== "low" ? "provisional" : "verified";
    }
    const confidence = confidenceValue(candidate.confidence, risk);
    const claims: WikiPage["claims"] = [];
    for (const rawClaim of array(candidate.claims)) {
      const claim = object(rawClaim);
      const claimText = String(claim.text ?? claim.statement ?? claim.claim ?? claim.content ?? "").trim();
      if (!claimText) continue;
      let claimStatus = String(claim.status ?? status).toLocaleLowerCase();
      if (!new Set(["verified", "provisional", "disputed", "superseded"]).has(claimStatus)) claimStatus = status;
      const rawEvidence = claim.evidence ?? claim.source_ids ?? claim.source_locators ?? claim.citations ?? [];
      const evidence = uniqueReferences(
        array(rawEvidence).map((item) => normalizeReference(item, sourceDefaults)).filter((item): item is EvidenceReference => Boolean(item)),
        12,
      );
      claims.push({
        text: claimText.slice(0, 2000),
        status: claimStatus as WikiPage["claims"][number]["status"],
        confidence: confidenceValue(claim.confidence ?? confidence, risk),
        evidence,
      });
      for (const item of evidence) if (!sourceDefaults.has(item.source_id)) sourceDefaults.set(item.source_id, item);
    }
    sources = uniqueReferences([...sources, ...sourceDefaults.values()], 24);
    let body = String(candidate.body ?? candidate.content ?? "").trim().slice(0, 50_000);
    if (!explicitStatus && (claims.length === 0 || claims.some((claim) => claim.evidence.length === 0))) {
      status = "provisional";
      for (const claim of claims) {
        if (claim.status === "verified") {
          claim.status = "provisional";
          claim.confidence = Math.min(claim.confidence, 0.7);
        }
      }
    }
    const sourceIds = new Set(sources.map((source) => source.source_id));
    body = body.replace(LINK_PATTERN, (full, slug: string) => (sourceIds.has(slug) ? `\`${slug}\`` : full));
    const rawLinks = candidate.links ?? candidate.cross_links ?? candidate.related_pages ?? [];
    const links = [...array(rawLinks).map(String), ...[...body.matchAll(LINK_PATTERN)].map((match) => match[1] ?? "")]
      .map(safeSlug)
      .filter((slug) => !sourceIds.has(slug));
    const tags = (Array.isArray(candidate.tags) ? candidate.tags : [pageType]).map(String).map((tag) => tag.trim().slice(0, 60)).filter(Boolean).slice(0, 20);
    const memoryScope = normalizeMemoryScope(candidate.memory_scope ?? candidate.memoryScope ?? (typeof candidate.scope === "string" ? candidate.scope : undefined), pageType, tags);
    let retention = normalizeRetention(candidate.retention);
    let retentionUntil = String(candidate.retention_until ?? candidate.expires_at ?? "").trim().slice(0, 64);
    if (retention === "ephemeral" && !validExpiry(retentionUntil)) {
      retention = "durable";
      retentionUntil = "";
    } else if (retention !== "ephemeral") retentionUntil = "";
    const scopeCandidate = candidate.validity_scope ??
      (typeof candidate.scope === "string" && !new Set([...MEMORY_SCOPES, "ephemeral"]).has(candidate.scope.toLocaleLowerCase()) ? candidate.scope : undefined) ??
      "workspace";
    let validityScope = typeof scopeCandidate === "object" ? stableJson(scopeCandidate) : String(scopeCandidate);
    if (candidate.validity) validityScope = `${validityScope}; validity=${String(candidate.validity)}`;
    const aliases = array(candidate.aliases).map(String).map((alias) => alias.trim().slice(0, 120)).filter(Boolean).slice(0, 20);
    pages.push({
      slug: safeSlug(String(candidate.slug ?? candidate.title ?? "page")),
      page_type: pageType,
      title: String(candidate.title ?? "Untitled").trim().slice(0, 160),
      aliases,
      summary: String(candidate.summary ?? body.slice(0, 500)).trim().slice(0, 600),
      body,
      memory_scope: memoryScope,
      retention,
      retention_until: retentionUntil,
      validity_scope: validityScope.trim().slice(0, 500),
      status: status as WikiPage["status"],
      confidence,
      tags,
      links: [...new Set(links)].slice(0, 40),
      claims: uniqueExactClaims(claims).slice(0, 40),
      sources,
      ...(candidate.applicability == null ? {} : { applicability: bindApplicabilityEvidence(sources, candidate.applicability as KnowledgeApplicability) }),
    });
  }
  const issues: WikiProposal["issues"] = [];
  for (const rawIssue of requiredList(value, "issues", 40)) {
    if (typeof rawIssue === "string") {
      issues.push({ kind: "agent-note", severity: "info", message: rawIssue.slice(0, 2000), related_slugs: [] });
      continue;
    }
    const issue = object(rawIssue);
    const rawSeverity = String(issue.severity ?? "info").toLocaleLowerCase();
    const severityValue = ({ low: "info", medium: "warning", high: "error" } as Record<string, string>)[rawSeverity] ?? rawSeverity;
    const severity = new Set(["info", "warning", "error"]).has(severityValue) ? (severityValue as "info" | "warning" | "error") : "warning";
    issues.push({
      kind: String(issue.kind ?? issue.type ?? "agent-note").slice(0, 80),
      severity,
      message: String(issue.message ?? issue.description ?? stableJson(issue)).slice(0, 2000),
      related_slugs: array(issue.related_slugs).map(String).map(safeSlug).slice(0, 20),
    });
  }
  return {
    decision,
    risk,
    reason: reason.slice(0, 2000),
    pages,
    issues,
  };
}

function claimKey(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

export function preserveVerifiedClaims(store: Store, proposal: WikiProposal): WikiProposal {
  const result = cloneJson(proposal);
  for (const page of result.pages) {
    const previous = store.wikiPage(page.slug);
    if (!previous) continue;
    if (!page.applicability && previous.applicability) {
      page.applicability = cloneJson(previous.applicability);
      // Inherited scope must travel with its exact, already validated references.
      // Restoring the metadata alone can leave its evidence absent or relabeled.
      for (const reference of previous.applicability.evidence) {
        const source = previous.sources.find(item => referenceKey(item) === referenceKey(reference) && item.locator === reference.locator);
        if (!source) continue; // Historical invalid metadata still reaches the gate.
        const index = page.sources.findIndex(item => referenceKey(item) === referenceKey(reference));
        if (index < 0) page.sources.push(cloneJson(source));
        else page.sources[index] = cloneJson(source);
      }
    }
    if (previous.memory_scope !== "workspace" && page.memory_scope === "workspace") page.memory_scope = previous.memory_scope;
    if (previous.retention !== "durable" && page.retention === "durable") {
      page.retention = previous.retention;
      page.retention_until = previous.retention_until;
    }
    const previousVerified = new Map(previous.claims.filter((claim) => claim.status === "verified").map((claim) => [claimKey(claim.text), claim]));
    const candidates = new Map(page.claims.map((claim) => [claimKey(claim.text), claim]));
    const protectedClaims: WikiPage["claims"] = [];
    for (const [key, claim] of previousVerified) {
      const candidate = candidates.get(key);
      if (!candidate) {
        const restored = cloneJson(claim);
        page.claims.push(restored);
        protectedClaims.push(restored);
      } else if (
        candidate.status !== claim.status ||
        candidate.confidence !== claim.confidence ||
        stableJson(candidate.evidence) !== stableJson(claim.evidence)
      ) {
        Object.assign(candidate, cloneJson(claim));
        protectedClaims.push(candidate);
      }
    }
    if (protectedClaims.length === 0) continue;
    const previousSources = new Map(previous.sources.map((source) => [referenceKey(source), source]));
    const sources = new Map(page.sources.map((source) => [referenceKey(source), source]));
    for (const claim of protectedClaims) {
      for (const evidence of claim.evidence) {
        const key = referenceKey(evidence);
        // Claims retain their own exact passages. Scope needs its locator on
        // the page source too, even when both cite the same observation.
        const listed = sources.get(key);
        if (listed && page.applicability?.evidence.some(ref => referenceKey(ref) === key && ref.locator === listed.locator)) continue;
        sources.set(key, cloneJson(previousSources.get(key) ?? evidence));
      }
    }
    page.sources = [...sources.values()];
    page.links = [...new Set([...page.links, ...previous.links])];
    page.aliases = [...new Set([...page.aliases, ...previous.aliases])];
    page.tags = [...new Set([...page.tags, ...previous.tags])];
    const notice: WikiProposal["issues"][number] = {
      kind: "verified-claim-preservation",
      severity: "info",
      message: `deterministic guard restored ${protectedClaims.length} verified claim(s) omitted or weakened in full-page update ${page.slug}`,
      related_slugs: [page.slug],
    };
    // An adjudicator may return the notice already attached to the draft.
    const noticeKey = stableJson(notice);
    if (!result.issues.some(issue => issue.kind === notice.kind && stableJson(issue) === noticeKey))
      result.issues.push(notice);
  }
  return result;
}

function stringList(value: unknown, ...keys: string[]): string[] {
  return array(value)
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const raw = item as JsonObject;
        for (const key of keys) if (raw[key]) return String(raw[key]);
        return stableJson(raw);
      }
      return String(item);
    })
    .map((item) => item.trim().slice(0, 2000))
    .filter(Boolean)
    .slice(0, 40);
}

const reviewFields = {
  unsupported_claims: ["unsupported", "claims_without_evidence"],
  conflicts: ["contradictions"],
  required_actions: ["actions", "recommendations", "issues"],
};
function verdict(text: string) {
  const raw = text.trim().toLowerCase();
  return ({ approved: "accept", approve: "accept", pass: "accept", passed: "accept", ok: "accept", accepted: "accept", revision: "revise", "needs-revision": "revise", needs_revision: "revise", reject: "quarantine", rejected: "quarantine", disputed: "dispute" } as Record<string, string>)[raw] ?? raw;
}

/** A malformed answer may contain a valid objection before it can be normalized. */
export function hasReviewFinding(value: JsonObject) {
  return [value.verdict, value.decision, value.status].some(v =>
    typeof v === "string" && ["revise", "dispute", "quarantine"].includes(verdict(v))) ||
    Object.entries(reviewFields).some(([key, aliases]) =>
      [key, ...aliases].some(field => Array.isArray(value[field]) && value[field].length > 0));
}

/** The objection lives only for the current request and its format repairs. */
export function reviewReader(config: BusinessWikiConfig, strict = false) {
  let objected = false;
  return (value: JsonObject) => {
    objected ||= hasReviewFinding(value);
    if (strict) validateWithSchema(config, value, "review.schema.json");
    const review = normalizeReview(value);
    validateReview(config, review);
    if (objected && !reviewObjection(review))
      throw new ValidationError(["correcting a review cannot clear a previous objection"]);
    return review;
  };
}

export function normalizeReview(value: JsonObject): ProposalReview {
  const translated = verdict(requiredText(value, "verdict", "decision", "status"));
  if (!["accept", "revise", "dispute", "quarantine"].includes(translated)) {
    throw new ValidationError(["$.verdict: unknown review verdict"]);
  }
  const unsupported = requiredList(value, "unsupported_claims", 40, ...reviewFields.unsupported_claims);
  const conflicts = requiredList(value, "conflicts", 40, ...reviewFields.conflicts);
  const actions = requiredList(value, "required_actions", 40, ...reviewFields.required_actions);
  return {
    verdict: translated as ProposalReview["verdict"],
    reason: requiredText(value, "reason", "summary").slice(0, 4000),
    unsupported_claims: stringList(unsupported, "claim", "text", "message", "description"),
    conflicts: stringList(conflicts, "conflict", "text", "message", "description"),
    required_actions: stringList(actions, "action", "text", "message", "description"),
  };
}

export function normalizeAnalysis(value: JsonObject): InvestigatorAnalysis {
  const summary = requiredText(value, "summary", "investigator_notes");
  const risk = riskValue(value);
  const rawItems = requiredList(value, "durable_items", 50, "durable_knowledge");
  const durableItems: InvestigatorAnalysis["durable_items"] = [];
  const locatorPattern = /^((?:src|evt)-[A-Za-z0-9-]+)(?::|@)?(.*)$/;
  for (const rawItem of rawItems) {
    const item = object(rawItem);
    const evidence: EvidenceReference[] = [];
    for (const rawLocator of array(item.evidence_locators)) {
      if (rawLocator && typeof rawLocator === "object") {
        const reference = normalizeReference(rawLocator, new Map());
        if (reference) evidence.push(reference);
      } else {
        const match = locatorPattern.exec(String(rawLocator));
        if (match?.[1] && (match[2] || rawLocator)) evidence.push({ source_id: match[1], locator: match[2] || String(rawLocator) });
      }
    }
    for (const rawEvidence of array(item.evidence)) {
      const reference = normalizeReference(rawEvidence, new Map());
      if (reference) evidence.push(reference);
    }
    const finding = requiredText(item, "finding", "claim").trim();
    if (!evidence.length) throw new ValidationError(["$.durable_items: each finding requires evidence"]);
    const memoryScope = normalizeMemoryScope(item.memory_scope ?? item.scope, String(item.kind ?? ""));
    let retention = normalizeRetention(item.retention);
    let retentionUntil = String(item.retention_until ?? item.expires_at ?? "").trim().slice(0, 64);
    if (retention === "ephemeral" && !validExpiry(retentionUntil)) {
      retention = "durable";
      retentionUntil = "";
    } else if (retention !== "ephemeral") retentionUntil = "";
    durableItems.push({
      kind: String(item.kind ?? "business-concept").slice(0, 80),
      title: String(item.title ?? finding.slice(0, 120)).slice(0, 160),
      finding: finding.slice(0, 3000),
      evidence: uniqueReferences(evidence, 12),
      memory_scope: memoryScope,
      retention,
      retention_until: retentionUntil,
    });
  }
  const contradictions = requiredList(value, "contradictions", 30);
  const pages = requiredList(value, "existing_pages_to_update", 30, "relevant_existing_pages");
  const ignored = requiredList(value, "ignored_material", 30, "material_to_ignore");
  return {
    summary: summary.slice(0, 3000),
    risk,
    durable_items: durableItems.slice(0, 50),
    existing_pages_to_update: pages.map((item) => safeSlug(String(object(item).slug ?? object(item).page_title_hint ?? item))).slice(0, 30),
    contradictions: contradictions.map((item) => (typeof item === "object" ? stableJson(item) : String(item)).slice(0, 3000)).slice(0, 30),
    ignored_material: ignored.map((item) => (typeof item === "object" ? stableJson(item) : String(item)).slice(0, 1000)).slice(0, 30),
  };
}

function humanLocator(locator: string): string {
  const marker = /;\s*locator=(.*)$/.exec(locator);
  if (marker?.[1]) return marker[1].trim();
  if (locator.startsWith("repo=")) {
    const path = /(?:^|\s)path=([^;\s]+)/.exec(locator)?.[1];
    return path ? decodeURIComponent(path) : "repository source";
  }
  return locator.trim() || "source";
}

function repositoryLocator(observation: JsonObject, locator: string): string {
  return [
    `repo=${repositoryField(String(observation.repository ?? ""))}`,
    `branch=${String(observation.branch ?? "detached")}`,
    `commit=${String(observation.base_commit ?? "unknown")}`,
    `dirty=${String(Boolean(observation.repo_dirty))}`,
    `path=${encodeURIComponent(String(observation.repo_path ?? "")).replaceAll("%2F", "/")}`,
    `observation=${String(observation.id ?? "")}`,
    `state=${String(observation.path_state ?? "")}`,
    `sha256=${String(observation.content_hash ?? "")};`,
    `locator=${humanLocator(locator)}`,
  ].join(" ").slice(0, 1000);
}

export function bindRepositoryEvidence(store: Store, proposal: WikiProposal): WikiProposal {
  const result = cloneJson(proposal);
  const sourceIds = [
    ...new Set(result.pages.flatMap((page) => [...page.sources, ...page.claims.flatMap((claim) => claim.evidence), ...(page.applicability?.evidence ?? [])]).map((reference) => reference.source_id)),
  ];
  const observations = store.sourceObservations(sourceIds);
  for (const page of result.pages) {
    const references = [...page.sources, ...page.claims.flatMap((claim) => claim.evidence), ...(page.applicability?.evidence ?? [])];
    for (const reference of references) {
      const candidates = (observations.get(reference.source_id) ?? []).filter((item) => item.repository).map(object);
      if (candidates.length === 0) continue;
      let selected = candidates.find((item) => String(item.id ?? "") === reference.observation_id);
      if (!selected) {
        const requested = /(?:^|\s)observation=(obs-[0-9a-f]{24})(?:\s|;)/.exec(reference.locator)?.[1];
        if (requested) selected = candidates.find((item) => item.id === requested);
      }
      if (!selected) {
        const rawPath = /(?:^|\s)path=([^;\s]+)/.exec(reference.locator)?.[1];
        const path = rawPath ? decodeURIComponent(rawPath) : humanLocator(reference.locator);
        const matches = candidates.filter((item) => path.includes(String(item.repo_path ?? "")));
        if (matches.length === 1) selected = matches[0];
      }
      if (!selected && candidates.length === 1) selected = candidates[0];
      if (!selected) {
        delete reference.observation_id;
        continue;
      }
      reference.observation_id = String(selected.id ?? "");
      reference.locator = repositoryLocator(selected, reference.locator);
    }
  }
  return result;
}

export function protectedExistingClaims(store: Store, proposal: WikiProposal): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const page of proposal.pages) {
    const previous = store.wikiPage(page.slug);
    if (!previous) continue;
    const claims = previous.claims.filter((claim) => claim.status === "verified").map(cloneJson);
    if (claims.length > 0) result.push({ slug: previous.slug, claims });
  }
  return result;
}
