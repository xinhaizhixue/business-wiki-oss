export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface WorkspaceConfig {
  id?: string;
  name?: string;
  purpose?: string;
}

export interface BusinessWikiConfig {
  version: number;
  workspace_root?: string;
  workspace?: WorkspaceConfig;
  roots?: Array<Record<string, JsonValue>>;
  repositories?: string[];
  retrieval?: {
    applicability_backfill_batch?: number;
    applicability_backfill_interval_hours?: number;
    default_limit?: number;
    max_page_chars?: number;
    capture_queries?: boolean;
    hybrid_graph?: boolean;
    semantic_candidate_limit?: number;
    synonyms?: Record<string, string[]>;
  };
  _brain_home: string;
  _workspace_root: string;
  [key: string]: unknown;
}

export interface SearchFilters {
  project?: string;
  workspace?: string;
  environment?: string;
  version?: string;
  since?: string;
  until?: string;
  status?: string;
  scope?: string;
}

export type SearchMode =
  | "auto"
  | "exact"
  | "related"
  | "global"
  | "temporal"
  | "brief"
  | "runbook";

export interface PageRecord {
  slug: string;
  page_type: string;
  title: string;
  aliases: string[];
  summary: string;
  body: string;
  memory_scope: string;
  retention: string;
  retention_until: string;
  validity_scope: string;
  status: string;
  confidence: number;
  tags: string[];
  sources: Array<Record<string, unknown>>;
  generation_id: string;
  created_at: string;
  updated_at: string;
  content_hash: string;
  freshness: "fresh" | "stale" | "unknown";
  freshness_requires_review?: boolean;
  /** Scoped reading advice. Never changes a published assertion or its status. */
  review?: { kind: "superseded" | "conflict" | "other_scope" | "pending_correction" | "ambiguous"; claim?: number; possible?: boolean; related?: string[] };
  storage_tier: "hot" | "warm" | "cold";
  score: number;
  retrieval_signals: Record<string, string | number>;
  applicability?: KnowledgeApplicability;
}

export interface QueryPlan {
  version: string;
  intent: "factual" | "procedure" | "code" | "temporal" | "exploratory";
  original_query: string;
  lexical_terms: string[];
  semantic_query: string;
  preferred_page_types: string[];
  graph_depth: number;
  recency_weight: number;
  diversity: number;
  explanation: string[];
}

export interface SourceResult {
  kind: "source";
  source_id: string;
  title: string;
  original_uri: string;
  stored_path: string;
  media_type: string;
  snippet: string;
  excerpts?: SourcePassage[];
  observations?: Array<Record<string, unknown>>;
  origins?: Array<Record<string, unknown>>;
  score: number;
}

/** Contiguous original text; offsets are UTF-16 and end is exclusive. */
export interface SourcePassage {
  id: string;
  source_id: string;
  offset: number;
  end_offset: number;
  total_chars: number;
  content_fingerprint: string;
  text: string;
  score: number;
}

/** A bounded comparison of visible search hits. Relations are directional.
 * Distinct means different original records, not proven independence. */
export interface EvidenceComparison {
  observations: Array<{
    text: string;
    validity_scope: string;
    conditions: string[];
    state: "supported" | "check";
    cases: Array<{ slug: string; source_id: string; locator: string }>;
  }>;
  relations: Array<{ from: string; to: string; kind: "requires" | "supersedes" | "conflicts" | "link" }>;
  check_first: string[];
  causality: "not_inferred";
}

export interface SearchResult {
  comparison?: EvidenceComparison;
  project_choices?: string[];
  query: string;
  pages: PageRecord[];
  sources: SourceResult[];
  duration_ms: number;
  current_generation: string | null;
  trace_id: string | null;
  mode: SearchMode;
  filters: SearchFilters;
  query_plan?: QueryPlan;
}

export interface EvidenceReference {
  source_id: string;
  observation_id?: string;
  locator: string;
}

export interface ContextSubject {
  id: string;
  aliases: string[];
}

export interface ContextAction {
  id: string;
  aliases: string[];
}

/** Evidence-backed retrieval relationships, never executable permissions. */
export interface KnowledgeApplicability {
  version: 1;
  subjects: ContextSubject[];
  actions: ContextAction[];
  excluded_subjects: string[];
  excluded_actions: string[];
  environments: string[];
  conditions: string[];
  required: boolean;
  requires: string[];
  supersedes: string[];
  conflicts: string[];
  evidence: EvidenceReference[];
}

export interface WikiClaim {
  text: string;
  status: "verified" | "provisional" | "disputed" | "superseded";
  confidence: number;
  evidence: EvidenceReference[];
}

export interface WikiPage {
  slug: string;
  page_type: string;
  title: string;
  aliases: string[];
  summary: string;
  body: string;
  memory_scope: string;
  retention: string;
  retention_until: string;
  validity_scope: string;
  status: "verified" | "provisional" | "disputed";
  confidence: number;
  tags: string[];
  links: string[];
  claims: WikiClaim[];
  sources: EvidenceReference[];
  applicability?: KnowledgeApplicability;
  content_hash?: string;
  created_at?: string;
  updated_at?: string;
}

export interface ProposalIssue {
  kind: string;
  severity: "info" | "warning" | "error";
  message: string;
  related_slugs: string[];
}

export interface WikiProposal {
  decision: "publish" | "provisional" | "disputed" | "quarantine" | "noop";
  risk: "low" | "medium" | "high";
  reason: string;
  pages: WikiPage[];
  issues: ProposalIssue[];
}

export interface InvestigatorAnalysis {
  summary: string;
  risk: "low" | "medium" | "high";
  durable_items: Array<{
    kind: string;
    title: string;
    finding: string;
    memory_scope?: string;
    retention?: string;
    retention_until?: string;
    evidence: EvidenceReference[];
  }>;
  existing_pages_to_update: string[];
  contradictions: string[];
  ignored_material: string[];
}

export interface ProposalReview {
  verdict: "accept" | "revise" | "dispute" | "quarantine";
  reason: string;
  unsupported_claims: string[];
  conflicts: string[];
  required_actions: string[];
}

export interface QueueRow {
  id: string;
  attempts: number;
  [key: string]: unknown;
}

export interface EvidenceRecord {
  plaintext_authorized?: boolean;
  id: string;
  evidence_type: "source" | "event";
  kind: string;
  title: string;
  original_uri: string;
  stored_path: string;
  media_type: string;
  content_hash: string;
  text: string;
  metadata: Record<string, unknown>;
  observations?: Array<Record<string, unknown>>;
  origins?: Array<Record<string, unknown>>;
  created_at: string;
}
