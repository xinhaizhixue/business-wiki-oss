// Narrow projections consumed by the browser. Keep private evidence fields off list cards.
import type { SearchResponse } from "./search-results";
import type { Health, RetrySummary } from "./operations";
import type { WorkspaceTarget } from "./workspace-session";

export interface Instance extends WorkspaceTarget {
  name: string;
  workspace_root: string;
  root?: string;
  brain_home?: string;
}
export interface PageChip {
  slug: string;
  title: string;
  status: string;
  page_type: string;
}
export interface Card extends PageChip {
  freshness?: string;
  freshness_requires_review?: boolean;
  page_type_label?: { label: string; icon?: string };
  confidence: number;
  updated_at: string;
  summary: string;
  source_count: number;
}
export interface Category {
  key: string;
  label: string;
  count: number;
}
export interface Projects {
  categories?: Category[];
  summary?: Record<string, number>;
  repositories?: Array<{
    id: string;
    path: string;
    branch?: string;
    commit?: string;
    error?: string;
    is_git: boolean;
    dirty: boolean;
    exists: boolean;
    ok: boolean;
    watch: boolean;
  }>;
}
export interface SourceChip {
  id: string;
  title: string;
  kind: string;
  status?: string;
}
export interface ExternalLink {
  external_url?: string;
  external_label?: string;
}
export interface Evidence extends SourceChip, ExternalLink {
  usage_roles?: string[];
  original_uri?: string;
  stored_path?: string;
  preview?: string;
  created_at?: string;
  kind_label?: { label: string };
  attribution?: Record<string, string>;
}
export interface Trace {
  query: string;
  query_id: string;
  trace_id?: string;
  created_at: string;
  mode: string;
  frontend?: string;
  result_count: number;
  context_chars: number;
  duration_ms: number;
  source_ids?: string[];
  pages?: PageChip[];
  sources?: SourceChip[];
  task_context?: {
    id?: string;
    subjects?: string[];
    actions?: string[];
    complete?: boolean;
    omitted_count?: number;
    gap_kinds?: string[];
  };
}
export interface Outcome {
  query: string;
  query_id: string;
  page_slugs: string[];
  status: string;
  reason: string;
  event_id: string;
  evaluated_at: string;
  evidence: Array<{ kind: string; record_id: string; page_slug: string; quote: string }>;
}
export interface Feedback {
  query_id: string;
  query: string;
  created_at: string;
  rating?: string;
}
export interface TimelineItem {
  type: string;
  source_id?: string;
  slug?: string;
  title: string;
  detail: string;
  kind_label?: { label: string };
  kind: string;
  status: string;
  at: string;
  queue?: {
    reason?: { label: string; detail: string };
    attempts?: number;
    retry_at?: string | null;
    explanation?: string;
    quick_retry?: boolean;
    schedule?: "provider" | "cooldown" | "budget" | "quick" | "review";
    provider_failures?: Array<{ provider: string; category: string; occurrences: number }>;
  };
}
export interface GraphNode {
  id: string;
  title: string;
  kind: string;
  focus?: boolean;
}
export interface GraphData {
  nodes: GraphNode[];
  edges: { from: string; to: string }[];
  focus?: string;
}
export interface AgentResolution {
  current: boolean;
  ok: boolean;
  source: string;
  injected_keys: string[];
  duration_ms: number;
  checked_at?: string;
  error?: string;
}
export interface Variable {
  name: string;
  secret: boolean;
  updated_at: string;
  value: string;
}
export interface SourceDelete {
  source_id: string;
  safe_to_apply: boolean;
  source?: { title?: string; kind?: string; status?: string };
  published_references?: { current_page_count: number; published_page_version_count: number };
}
interface Conflict {
  kind?: string;
  original_uri?: string;
  id?: string;
  resolution?: string;
}
export interface ImportPlan {
  preview_id?: string;
  plan?: Record<string, number>;
  safe_to_apply?: boolean;
  potential_conflicts?: Conflict[];
  hard_conflicts?: Conflict[];
  package?: { package_sha256?: string; size_bytes?: number };
  target?: { name: string; generation: string | null };
}

export interface Overview extends WorkspaceTarget {
  helped?: { slug: string; title: string; evaluated_at: string };
  attention?: { slug: string; title: string; status: string };
  stats?: { oldest_pending_at?: string };
  workspace?: { name: string; root?: string };
  metrics?: Record<string, number>;
  generation?: { published_at?: string };
  serving?: { port: number; port_fallback: boolean; requested_port: number; entry: string; launch: string; pid: number };
  version?: string;
  version_label?: string;
  health?: Health;
  recent_pages?: Card[];
  categories?: Category[];
}

export interface Timeline {
  items: TimelineItem[];
  retry_summary?: RetrySummary;
}
export interface BrowserState {
  instances: Instance[];
  instanceId: string;
  workspaceReady: boolean;
  workspaceSwitching: boolean;
  activeView: string;
  overview: Overview | null;
  timeline: Timeline | null;
  timelineRecent: TimelineItem[];
  graph: GraphData | null;
  search: SearchResponse | null;
  pages: { pages: Card[]; total?: number } | null;
  projects: Projects | null;
  valueDays: number;
  csrfToken: string;
  initialAccountLoad: number;
  agentEnvironmentScope: string | null;
  deletePreview: SourceDelete | null;
  importFile: File | null;
  importPayload: { body: BodyInit; contentType: string } | null;
  importPreview: ImportPlan | null;
  graphController: { zoom: (factor: number) => void } | null;
  pageType: string;
  pagesCursor: string | null;
  pagesHasMore: boolean;
  pagesLoading: boolean;
  timelineCursor: string | null;
  timelineHasMore: boolean;
  timelineLoading: boolean;
  valueLoading: boolean;
  timelineFilter: { from: string | null; to: string | null; waiting: boolean; preset: string };
  loading: number;
  // Legacy read-only dashboard projections have independent schemas.
  value: Dashboard | null;
  runbooks: Dashboard | null;
  freshness: Dashboard | null;
  digest: Dashboard | null;
  exchange: Dashboard | null;
  management: Dashboard | null;
}
type Dashboard = Record<string, any>;
