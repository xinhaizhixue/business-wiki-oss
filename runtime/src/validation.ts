import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

import type {
  BusinessWikiConfig,
  EvidenceReference,
  ProposalReview,
  WikiProposal,
} from "./contracts.js";
import { Store } from "./store.js";
import { redactText, sensitiveLiterals, stableJson } from "./util.js";

const MEMORY_SCOPES = new Set(["workspace", "personal", "learning", "experience", "reference", "project"]);
const RETENTION_POLICIES = new Set(["durable", "ephemeral"]);
const REPOSITORY_LOCATOR = /^repo=(?<repository>(?:[A-Za-z0-9_.-]|%[0-9A-F]{2})+) branch=(?<branch>\S+) commit=(?<commit>(?:[0-9a-fA-F]{40}|unknown)) dirty=(?<dirty>true|false) path=(?<path>[^;\s]+) observation=(?<observation>obs-[0-9a-f]{24}) state=(?<state>clean|modified|untracked|legacy-unbound) sha256=(?<sha256>[0-9a-f]{64}); locator=(?<locator>.+)$/;

type JsonObject = Record<string, unknown>;

export function pageTitleKey(title: string): string {
  return title.trim().toLocaleLowerCase();
}

export class ValidationError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(errors.join("; "));
    this.name = "ValidationError";
    this.errors = errors;
  }
}

function schemaError(error: ErrorObject): string {
  const path = error.instancePath ? `$${error.instancePath.replaceAll("/", ".")}` : "$";
  if (error.keyword === "required") return `${path}: missing required property ${String(error.params.missingProperty)}`;
  if (error.keyword === "additionalProperties") return `${path}: unexpected property ${String(error.params.additionalProperty)}`;
  if (error.keyword === "maxItems") return `${path}: too many items`;
  if (error.keyword === "minItems") return `${path}: too few items`;
  return `${path}: ${error.message ?? error.keyword}`;
}

const compiledSchemas = new Map<string, ReturnType<Ajv2020["compile"]>>();

export function validateWithSchema(config: BusinessWikiConfig, value: unknown, schemaName: string): void {
  const json = readFileSync(join(config._brain_home, "schema", schemaName), "utf8");
  let validate = compiledSchemas.get(json);
  if (!validate) {
    validate = new Ajv2020({ allErrors: true, strict: false, validateFormats: false }).compile(JSON.parse(json) as JsonObject);
    if (compiledSchemas.size >= 32) compiledSchemas.clear();
    compiledSchemas.set(json, validate);
  }
  if (!validate(value)) throw new ValidationError((validate.errors ?? []).map(schemaError));
}

export function validateReview(config: BusinessWikiConfig, review: ProposalReview): void {
  validateWithSchema(config, review, "review.schema.json");
}

/** An approval with an outstanding finding still requires resolution. */
export function reviewObjection(review: ProposalReview) {
  if (review.verdict === "dispute" || review.conflicts.length) return "conflict";
  if (review.unsupported_claims.length) return "needs-evidence";
  if (review.verdict !== "accept" || review.required_actions.length) return "review-not-accepted";
  return null;
}

/** Encode this single locator field. Existing unreserved IDs stay byte-identical.
 * Compare to the encoded capture, so a second spelling can never claim the same ID. */
export function repositoryField(id: string): string {
  return encodeURIComponent(id).replace(/[!'()*~]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function referenceKey(reference: EvidenceReference): string {
  return `${reference.source_id}\u0000${reference.observation_id ?? ""}`;
}

function claimKey(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function validTimestamp(value: string): boolean {
  return value.length > 0 && Number.isFinite(Date.parse(value));
}

function normalizeObservation(value: Record<string, unknown>): Record<string, string> {
  return {
    source_id: String(value.source_id ?? ""),
    repository: String(value.repository ?? ""),
    branch: String(value.branch ?? "detached"),
    base_commit: String(value.base_commit ?? "unknown"),
    repo_dirty: String(Boolean(value.repo_dirty)),
    repo_path: String(value.repo_path ?? ""),
    id: String(value.id ?? ""),
    path_state: String(value.path_state ?? ""),
    content_hash: String(value.content_hash ?? ""),
  };
}

export function validateProposal(
  config: BusinessWikiConfig,
  store: Store,
  proposal: WikiProposal,
  options: { preserveVerified?: boolean } = {},
): void {
  validateWithSchema(config, proposal, "proposal.schema.json");
  const preserveVerified = options.preserveVerified ?? true;
  const errors: string[] = [];
  if (proposal.decision !== "noop" && proposal.pages.length === 0) {
    errors.push("$.pages: a non-noop decision requires at least one page");
  }
  if (proposal.decision === "noop" && proposal.pages.length > 0) errors.push("$.pages: noop cannot contain page changes");
  const needed = new Set(proposal.pages.flatMap(page=>[
    page.slug, ...page.applicability?.requires ?? [], ...page.applicability?.supersedes ?? [], ...page.applicability?.conflicts ?? [],
  ]));
  const currentPages = store.currentWikiPages(needed);
  const referencedIds = [
    ...new Set(
      proposal.pages.flatMap((page) => [
        ...page.sources.map((source) => source.source_id),
        ...page.claims.flatMap((claim) => claim.evidence.map((evidence) => evidence.source_id)),
      ]),
    ),
  ];
  const evidenceRecords = store.evidenceRecords(referencedIds);
  const knownEvidence = new Set(evidenceRecords.map(item=>item.id));
  const authorized = new Map(evidenceRecords
    .filter(record => record.plaintext_authorized === true)
    .map(record => {
      if (record.evidence_type === "event") {
        const strings = Object.values(JSON.parse(record.text) as Record<string, unknown>).filter((value): value is string => typeof value === "string");
        return [record.id, strings.flatMap(sensitiveLiterals)] as const;
      }
      return [record.id, sensitiveLiterals(record.text)] as const;
    }));
  const allowedFor = (references: EvidenceReference[]): Set<string> => new Set(references.flatMap(reference => authorized.get(reference.source_id) ?? []));
  const containsUnapproved = (value: unknown, allowed: ReadonlySet<string>): boolean => {
    if (typeof value === "string") return redactText(value, allowed) !== value;
    if (Array.isArray(value)) return value.some(item => containsUnapproved(item, allowed));
    if (value && typeof value === "object") return Object.entries(value).some(([key, item]) => containsUnapproved(key, allowed) || containsUnapproved(item, allowed));
    return false;
  };
  const observations = new Map(evidenceRecords.map(record=>[record.id,record.observations ?? []]));
  const observationById = new Map<string, Record<string, unknown>>();
  const repositorySourceIds = new Set<string>();
  for (const [sourceId, values] of observations) {
    for (const value of values) {
      observationById.set(String(value.id ?? ""), value);
      if (value.repository) repositorySourceIds.add(sourceId);
    }
  }
  const slugs = new Set<string>();
  const titles = new Set<string>();

  const validateRepositoryLocator = (
    reference: EvidenceReference,
    trusted: Set<string>,
    prefix: string,
  ): void => {
    const trustedKey = `${reference.source_id}\u0000${reference.observation_id ?? ""}\u0000${reference.locator}`;
    if (trusted.has(trustedKey)) return;
    if (!reference.observation_id) {
      errors.push(`${prefix}: repository evidence requires a source observation_id captured with the immutable source`);
      return;
    }
    const rawObservation = observationById.get(reference.observation_id);
    if (!rawObservation || String(rawObservation.source_id ?? "") !== reference.source_id) {
      errors.push(`${prefix}: observation ${reference.observation_id} does not belong to evidence ${reference.source_id}`);
      return;
    }
    if (!rawObservation.repository) {
      errors.push(`${prefix}: observation ${reference.observation_id} is not repository-backed`);
      return;
    }
    const match = REPOSITORY_LOCATOR.exec(reference.locator.trim());
    if (!match?.groups) {
      errors.push(`${prefix}: repository evidence requires canonical capture observation binding`);
      return;
    }
    const observation = normalizeObservation(rawObservation);
    const expected: Record<string, string> = {
      repository: repositoryField(observation.repository ?? ""),
      branch: observation.branch ?? "detached",
      commit: observation.base_commit ?? "unknown",
      dirty: (observation.repo_dirty ?? "false").toLocaleLowerCase(),
      path: observation.repo_path ?? "",
      observation: observation.id ?? "",
      state: observation.path_state ?? "",
      sha256: observation.content_hash ?? "",
    };
    const mismatched = Object.entries(expected)
      .filter(([field, expectedValue]) => {
        const raw = match.groups?.[field] ?? "";
        if (field !== "path") return raw !== expectedValue;
        try { return decodeURIComponent(raw) !== expectedValue; }
        catch { return true; }
      })
      .map(([field]) => field);
    if (mismatched.length > 0) {
      errors.push(`${prefix}: repository locator differs from captured observation in ${mismatched.join(", ")}`);
    }
  };

  for (const [pageIndex, page] of proposal.pages.entries()) {
    const prefix = `$.pages[${pageIndex}]`;
    if (containsUnapproved(page, allowedFor(page.sources))) errors.push(`${prefix}: possible secret or personal identifier detected`);
    const title = pageTitleKey(page.title);
    if (slugs.has(page.slug)) errors.push(`${prefix}.slug: duplicate slug`);
    if (titles.has(title)) errors.push(`${prefix}.title: duplicate title`);
    slugs.add(page.slug);
    titles.add(title);
    if (!MEMORY_SCOPES.has(page.memory_scope)) errors.push(`${prefix}.memory_scope: unsupported memory scope`);
    if (!RETENTION_POLICIES.has(page.retention)) errors.push(`${prefix}.retention: unsupported retention policy`);
    if (page.retention_until && !validTimestamp(page.retention_until)) {
      errors.push(`${prefix}.retention_until: expected ISO-8601 timestamp`);
    }
    if (page.retention === "ephemeral" && !page.retention_until) {
      errors.push(`${prefix}.retention_until: ephemeral pages require an expiry`);
    }
    const pageSources = new Set(page.sources.map(referenceKey));
    if (page.applicability) {
      const applicability = page.applicability;
      if (applicability.required && applicability.subjects.length === 0) errors.push(`${prefix}.applicability: required context needs an explicit subject`);
      for (const field of ["subjects", "actions"] as const) {
        const ids = applicability[field].map(item => item.id);
        if (new Set(ids).size !== ids.length) errors.push(`${prefix}.applicability.${field}: duplicate identifier`);
      }
      for (const target of [...applicability.requires, ...applicability.supersedes, ...applicability.conflicts]) {
        if (target === page.slug) errors.push(`${prefix}.applicability: self dependency or supersession`);
        if (!currentPages.has(target) && !proposal.pages.some(candidate => candidate.slug === target)) errors.push(`${prefix}.applicability: missing related page ${target}`);
      }
      if (containsUnapproved(applicability, allowedFor(applicability.evidence))) errors.push(`${prefix}.applicability: possible secret detected`);
      for (const reference of applicability.evidence) {
        if (!page.sources.some(source => referenceKey(source) === referenceKey(reference) && source.locator === reference.locator)) errors.push(`${prefix}.applicability: evidence must exactly match a page source`);
      }
    }
    if (page.claims.length === 0) errors.push(`${prefix}.claims: every durable page requires at least one claim with evidence`);
    const previous = currentPages.get(page.slug);
    const trusted = new Set<string>();
    if (previous) {
      for (const source of previous.sources) {
        trusted.add(`${source.source_id}\u0000${source.observation_id ?? ""}\u0000${source.locator}`);
      }
      for (const claim of previous.claims) {
        for (const evidence of claim.evidence) {
          trusted.add(`${evidence.source_id}\u0000${evidence.observation_id ?? ""}\u0000${evidence.locator}`);
        }
      }
    }
    if (previous && preserveVerified) {
      const candidateClaims = new Map(page.claims.map((claim) => [claimKey(claim.text), claim]));
      const verified = previous.claims.filter((claim) => claim.status === "verified");
      const missing = verified.filter((claim) => !candidateClaims.has(claimKey(claim.text)));
      if (missing.length > 0) {
        errors.push(
          `${prefix}.claims: update would silently remove ${missing.length} verified claim(s); retain them unchanged and add a separately evidenced successor claim`,
        );
      }
      const weakened = verified.filter((claim) => {
        const candidate = candidateClaims.get(claimKey(claim.text));
        return Boolean(
          candidate &&
            (candidate.status !== "verified" ||
              candidate.confidence !== claim.confidence ||
              stableJson(candidate.evidence) !== stableJson(claim.evidence)),
        );
      });
      if (weakened.length > 0) {
        errors.push(
          `${prefix}.claims: update would weaken or replace ${weakened.length} verified claim(s); verified status, confidence and evidence are append-only`,
        );
      }
    }
    const claimKeys = new Set<string>();
    for (const [claimIndex, claim] of page.claims.entries()) {
      const key = claimKey(claim.text);
      if (claimKeys.has(key)) errors.push(`${prefix}.claims[${claimIndex}]: duplicate normalized claim text`);
      claimKeys.add(key);
      if (containsUnapproved(claim.text, allowedFor(claim.evidence))) errors.push(`${prefix}.claims[${claimIndex}].text: possible secret detected`);
      for (const evidence of claim.evidence) {
        if (!pageSources.has(referenceKey(evidence))) {
          errors.push(`${prefix}.claims[${claimIndex}]: evidence ${evidence.source_id} is missing from page sources`);
        }
        if (!knownEvidence.has(evidence.source_id)) {
          errors.push(`${prefix}.claims[${claimIndex}]: unknown evidence ${evidence.source_id}`);
        }
        const observation = evidence.observation_id ? observationById.get(evidence.observation_id) : undefined;
        if (evidence.observation_id && (!observation || String(observation.source_id ?? "") !== evidence.source_id)) {
          errors.push(`${prefix}.claims[${claimIndex}]: observation ${evidence.observation_id} does not belong to evidence ${evidence.source_id}`);
        } else if (observation?.repository || (!evidence.observation_id && repositorySourceIds.has(evidence.source_id))) {
          validateRepositoryLocator(evidence, trusted, `${prefix}.claims[${claimIndex}]`);
        }
      }
    }
    for (const source of page.sources) {
      if (!knownEvidence.has(source.source_id)) errors.push(`${prefix}.sources: unknown evidence ${source.source_id}`);
      const observation = source.observation_id ? observationById.get(source.observation_id) : undefined;
      if (source.observation_id && (!observation || String(observation.source_id ?? "") !== source.source_id)) {
        errors.push(`${prefix}.sources: observation ${source.observation_id} does not belong to evidence ${source.source_id}`);
      } else if (observation?.repository || (!source.observation_id && repositorySourceIds.has(source.source_id))) {
        validateRepositoryLocator(source, trusted, `${prefix}.sources`);
      }
    }
  }
  if (errors.length > 0) throw new ValidationError(errors);
}
