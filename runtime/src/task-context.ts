import type { KnowledgeApplicability, PageRecord, SearchFilters } from "./contracts.js";
import { actionMatcher, buildDirectory, nameMatcher, scopedActions, scopedMembers, taskCandidates } from "./context-directory.js";
import { aliases, explicitChoices, mentionedLiteral, normalizedName, subjectContains, workspaceSubject } from "./context-identity.js";
import { verifiedForUse } from "./page-evidence.js";
import { matchesFilters } from "./retrieval.js";
import { Store } from "./store.js";
import { matchingTokenPositions, searchTokens, sha256, stableJson } from "./util.js";
import { taskExecutionGuidance, type TaskExecutionGuidance } from "./recall-guidance.js";

export interface ContextGap { kind: string; pages: string[]; detail: string; total_pages?: number }
export interface TaskContextEntry {
  page: PageRecord;
  reason: "required" | "dependency" | "conflict" | "legacy";
  required_by: string[];
}
export interface TaskContext {
  id: string;
  generation: string | null;
  cwd_subject: string | null;
  /** Direct targets only. Ambient workspace rules still participate in delivery. */
  targets: string[];
  subjects: string[];
  project_choices?: string[];
  actions: string[];
  action_resolution: "explicit" | "aliases" | "conservative";
  entries: TaskContextEntry[];
  gaps: ContextGap[];
  indexed_pages: number;
  unindexed_pages: number;
  legacy_candidates: string[];
  complete: boolean;
  execution: TaskExecutionGuidance;
}
export interface TaskContextOptions {
  cwd?: string;
  subjects?: string[];
  actions?: string[];
  filters?: SearchFilters;
  maxDependencyPages?: number;
}

export { contextMetadata } from "./context-metadata.js";
import { contextMetadata } from "./context-metadata.js";
function active(page: PageRecord, now: number): boolean {
  return ["verified", "provisional", "disputed"].includes(page.status) && !(page.retention_until && Number.isFinite(Date.parse(page.retention_until)) && Date.parse(page.retention_until) <= now);
}

/** Delivery order only. Never use topical overlap to discard a requirement. */
function relevance(pages: PageRecord[], query: string): Map<string, number> {
  const wanted = searchTokens(query).slice(0, 160);
  const positions = new Map(wanted.map((term, index) => [term, index]));
  const frequency = new Uint32Array(wanted.length);
  const seenAt = new Uint32Array(wanted.length);
  // Keep only matching terms. Count each page once, even when a term appears
  // in several fields. Add scores in the original query and field order.
  const rows = pages.map((page, index) => {
    function hits(text: string): number[] {
      const found = matchingTokenPositions(text, positions);
      for (const position of found) {
        if (seenAt[position] !== index + 1) {
          seenAt[position] = index + 1;
          frequency[position] = frequency[position]! + 1;
        }
      }
      return found;
    }
    return [
      hits([page.title, ...page.aliases, ...page.tags].join(" ")),
      hits(page.summary),
      hits(`${page.validity_scope} ${contextMetadata(page.applicability)?.conditions.join(" ") ?? ""}`.slice(0, 8000)),
      hits(page.body.slice(0, 8000)),
    ];
  });
  const weights = [8, 4, 2, 1];
  const idf = Array.from(frequency, count => Math.log1p(pages.length / (count + 1)));
  return new Map(rows.map((fields, i) => [pages[i]!.slug, fields.reduce((sum, field, n) =>
    sum + field.reduce((score, term) => score + weights[n]! * idf[term]!, 0), 0)]));
}

export function taskContext(store: Store, query: string, options: TaskContextOptions = {}): TaskContext {
  return taskContextReader(query, options)(store);
}

/** One foreground request, including its possible publication retry. */
export function taskContextReader(query: string, options: TaskContextOptions = {}): (store: Store) => TaskContext {
  for (const values of [options.subjects ?? [], options.actions ?? []]) if (values.length > 32 || values.some(value => typeof value !== "string" || !value.trim() || value.length > 300)) throw new Error("task subjects/actions require at most 32 nonempty IDs or aliases, each at most 300 characters");
  if (options.maxDependencyPages !== undefined && (!Number.isInteger(options.maxDependencyPages) || options.maxDependencyPages < 1)) throw new Error("dependency limit must be a positive integer");
  if (options.filters?.project && options.filters.project.length > 300) throw new Error("project must be at most 300 characters");
  const matchAction = actionMatcher(normalizedName(query), options.actions);
  return store => store.readSnapshot(view => resolveTaskContext(view, query, options, matchAction));
}

function resolveTaskContext(store: Store, query: string, options: TaskContextOptions, matchAction: (raw: string) => string): TaskContext {
  const directory = store.contextDirectory();
  const fallback = directory ? null : store.contextSnapshot();
  const index = directory ?? buildDirectory(fallback!.pages);
  const normalizedQuery = normalizedName(query);
  const gaps: ContextGap[] = [];
  const gapKeys = new Set<string>();
  const gap = (kind: string, pages: string[], detail: string): void => {
    const key = JSON.stringify([kind, pages, detail]);
    if (!gapKeys.has(key)) { gapKeys.add(key); gaps.push({ kind, pages, detail }); }
  };
  const identity = store.directoryIdentity(options.cwd ?? store.config._workspace_root);
  const workspace = workspaceSubject(store.config);
  const descriptors = [...index.subjects];
  if (identity) descriptors.push(identity);
  descriptors.push(workspace);
  const subjectAliases = aliases(descriptors);
  const filters = options.filters ?? {};
  const project = store.projectFilter(filters.project, options.cwd, subjectAliases);
  if (project && project.choices.length > 1) {
    gap("ambiguous_subject", [], `${project.name}: ${project.choices.join(", ")}`);
  }
  const subjects = new Set<string>();
  const resolveExplicit = (values: string[], dictionary: Map<string, Set<string>>, kind: "subject" | "action"): string[] => values.flatMap(value => {
    const resolved = kind === "subject" && project?.name === value ? project.choices : explicitChoices(value, dictionary, kind);
    if (resolved.length === 1) return resolved;
    gap(resolved.length ? `ambiguous_${kind}` : `unknown_${kind}`, [], `${value}: ${resolved.length ? resolved.join(", ") : "no indexed identity/alias"}`);
    return kind === "subject" && /^(repo|workspace):/.test(value) ? [value] : [];
  });
  const requested = options.subjects?.length ? options.subjects : options.filters?.project ? [options.filters.project] : [];
  if (requested.length) for (const id of resolveExplicit(requested, subjectAliases, "subject")) subjects.add(id);
  else {
    if (identity) subjects.add(identity.id);
    const mentions = [...subjectAliases].filter(([name]) => mentionedLiteral(name, normalizedQuery));
    // A more specific alias wins over its literal subphrase, never over an unrelated mention.
    const specific = mentions.filter(([name]) => !mentions.some(([other]) => other !== name && other.includes(name)));
    for (const [name, ids] of specific) {
      const local = [...ids].filter(id => identity && (subjectContains(identity.id, id) || subjectContains(id, identity.id)));
      const choices = local.length ? local : [...ids];
      if (choices.length !== 1) { gap("ambiguous_subject", [], `${name}: ${choices.join(", ")}`); continue; }
      const choice = choices[0]!;
      if (identity && identity.kind === "repository" && !subjectContains(identity.id, choice) && !subjectContains(choice, identity.id) && choice !== workspace.id) {
        gap("subject_differs_from_cwd", [], `Query names ${choice}; cwd resolves to ${identity.id}. Pass an explicit subject.`);
      } else subjects.add(choice);
    }
    if (identity?.relative_path) for (const descriptor of descriptors) {
      if (descriptor.id.startsWith(`${identity.id}#`) || (identity.id.includes("#") && descriptor.id.startsWith(`${identity.id}/`))) {
        const path = descriptor.id.slice(identity.id.length + 1);
        if (identity.relative_path === path || identity.relative_path.startsWith(`${path}/`)) subjects.add(descriptor.id);
      }
    }
  }
  if (!subjects.size) gap("unresolved_subject", [], "Pass the task subject or a cwd inside the selected Wiki workspace.");
  const explicitWorkspace = requested.length > 0 && subjects.has(workspace.id);
  subjects.add(workspace.id);
  const leaves = [...subjects].filter(subject => ![...subjects].some(other => other !== subject && subjectContains(subject, other)));
  const directSubjects = leaves.filter(subject => subject !== workspace.id);
  // An implicit workspace supplies global rules to the actual task. Expanding it
  // as a second broad request would pull in unrelated checkouts and make a
  // component exclusion appear to have an additional, non-excluded target.
  const taskSubjects = directSubjects.length && !explicitWorkspace ? directSubjects : leaves;
  const covers = (scope: string, subject: string): boolean => scope === workspace.id || subjectContains(scope, subject);
  const related = (scope: string, subject: string): boolean => covers(scope, subject) || subjectContains(subject, scope);
  const direct = nameMatcher(descriptors.filter(item => directSubjects.includes(item.id)).flatMap(item => [item.id, ...item.aliases]));
  const ambient = nameMatcher(descriptors.filter(item => subjects.has(item.id) && !directSubjects.includes(item.id)).flatMap(item => [item.id, ...item.aliases]));
  const scoped = scopedMembers(index, scope => taskSubjects.some(subject => related(scope, subject)));
  const candidates = taskCandidates(index, scoped);
  const legacyRanks = new Map<string, number>();
  let activeLegacy = 0;
  for (const item of index.legacy) {
    if (!["verified", "provisional", "disputed"].includes(item.status) || (item.until && Date.parse(item.until) <= store.asOf)) continue;
    activeLegacy++;
    const priority = direct(item.scope) ? 0 : direct(item.title) ? 1 : ambient(item.scope) || ambient(item.title) ? 2 : null;
    if (priority !== null) { candidates.add(item.slug); legacyRanks.set(item.slug, priority); }
  }
  const snapshot = fallback ?? store.contextSnapshot(candidates);
  const catalog = snapshot.pages;
  const bySlug = new Map(catalog.map(page => [page.slug, page]));
  const applicable = new Map(catalog.filter(page => contextMetadata(page.applicability)).map(page => [page.slug, page.applicability!]));
  const relevantSubjects = (app: KnowledgeApplicability): string[] => taskSubjects.filter(subject => app.subjects.some(scope => related(scope.id, subject)));
  const scopeMatches = (app: KnowledgeApplicability): boolean => relevantSubjects(app).length > 0;
  const excluded = (app: KnowledgeApplicability): boolean => {
    const relevant = relevantSubjects(app);
    return relevant.length ? relevant.every(subject => app.excluded_subjects.some(scope => covers(scope, subject))) :
      taskSubjects.some(subject => app.excluded_subjects.some(scope => covers(scope, subject)));
  };
  const actionAliases = scopedActions(index, scoped, matchAction);
  const inferredActions = options.actions?.length ? [] : [...actionAliases];
  if (!options.actions?.length) for (const [name, ids] of inferredActions) if (ids.size > 1) gap("ambiguous_action", [], `${name}: ${[...ids].join(", ")}`);
  const actions = options.actions?.length ? resolveExplicit(options.actions, actionAliases, "action") :
    [...new Set(inferredActions.flatMap(([, values]) => [...values]))];
  // Unknown/unspecified actions include all scoped required context instead of assuming none.
  const conservative = !options.actions?.length || !actions.length || gaps.some(item => item.kind === "unknown_action" || item.kind === "ambiguous_action");
  const matchesAction = (app: KnowledgeApplicability): boolean => conservative || !app.actions.length || app.actions.some(action => actions.includes(action.id));
  const explicitlyExcludedAction = (app: KnowledgeApplicability): boolean => {
    if (conservative) return false;
    const relevant = app.actions.length ? actions.filter(action => app.actions.some(item => item.id === action)) : actions;
    return relevant.length > 0 && relevant.every(action => app.excluded_actions.includes(action));
  };
  const allowedEnvironment = (app: KnowledgeApplicability): boolean => !filters.environment || !app.environments.length || app.environments.some(value => normalizedName(value) === normalizedName(filters.environment!));
  // Do not load page bodies into the directory. Evaluate text predicates on
  // the authoritative SQLite rows in the same snapshot as topical search.
  const filtered = filters.version || filters.environment ? store.matchingPageSlugs(filters, false, options.cwd) : null;
  const passesFilters = (page: PageRecord): boolean => filtered ? filtered.has(page.slug) : matchesFilters(store, page, filters, project);
  const matches = (page: PageRecord, app: KnowledgeApplicability): boolean => active(page, store.asOf) && scopeMatches(app) && !excluded(app) && matchesAction(app) && !explicitlyExcludedAction(app) && allowedEnvironment(app);
  const successors = new Map<string, string[]>();
  for (const page of catalog) {
    const app = applicable.get(page.slug);
    if (!app || !active(page, store.asOf)) continue;
    for (const previous of app.supersedes) successors.set(previous, [...(successors.get(previous) ?? []), page.slug]);
  }
  const entries = new Map<string, TaskContextEntry>();
  const visiting = new Set<string>();
  const pendingConflicts: Array<{ target: string; parent: string }> = [];
  const expanded = new Set<string>();
  const limit = options.maxDependencyPages ?? Math.max(512, catalog.length);
  const visit = (slug: string, parent: string | null, stack: string[] = [], relation: "dependency" | "conflict" = "dependency"): void => {
    if (stack.length >= Math.min(limit, 512)) { gap("dependency_limit", [slug], "Dependency expansion exceeded its bound."); return; }
    if (stack.includes(slug) || visiting.has(slug)) { gap("dependency_cycle", [...stack, slug], "Review the cyclic prerequisite/successor relationship."); return; }
    const page = bySlug.get(slug);
    if (!page) { gap("missing_dependency", [slug], `Required by ${parent ?? "task"}`); return; }
    const replacements = (successors.get(slug) ?? []).filter(target => {
      if (target === slug) return false;
      const replacement = bySlug.get(target)!;
      const relation = applicable.get(target)!;
      return passesFilters(replacement) && (parent ? !excluded(relation) && allowedEnvironment(relation) : matches(replacement, relation));
    });
    if (replacements.length) {
      const verified = replacements.filter(target => verifiedForUse(bySlug.get(target)));
      if (replacements.length === 1 && verified.length === 1) { visit(verified[0]!, parent, [...stack, slug]); return; }
      gap("conflicting_successors", [slug, ...replacements], "No automatic choice among disputed, stale or multiple successor records.");
      for (const replacement of replacements) visit(replacement, slug, [...stack, slug]);
    }
    if (!active(page, store.asOf)) { gap("inactive_dependency", [slug], `Required by ${parent ?? "task"}; status/expiry excludes the record.`); return; }
    const app = applicable.get(slug);
    if (app && (excluded(app) || explicitlyExcludedAction(app) || !allowedEnvironment(app))) {
      gap("excluded_dependency", [slug], "A required dependency excludes this task scope/action/environment."); return;
    }
    if (!passesFilters(page)) { gap("filtered_required_context", [slug], "An explicit filter excludes otherwise required knowledge."); return; }
    const existing = entries.get(slug);
    if (existing) { if (parent && !existing.required_by.includes(parent)) existing.required_by.push(parent); return; }
    if (entries.size >= limit) { gap("dependency_limit", [slug], "Expand the remaining dependency before the affected operation."); return; }
    entries.set(slug, { page, reason: parent ? relation : "required", required_by: parent ? [parent] : [] });
    if (page.review?.kind === "pending_correction") gap("pending_correction", [slug], "A correction awaits review. Check the original evidence before relying on this revision.");
    else if (!verifiedForUse(page)) gap("unverified_required_context", [slug], `status=${page.status}, freshness=${page.freshness_requires_review ? "code review pending" : page.freshness}`);
    if (!app) gap("unindexed_dependency", [slug], "Applicability of this dependency has not been compiled.");
    if (app?.environments.length && !filters.environment) gap("unspecified_environment", [slug], `Applicable environments: ${app.environments.join(", ")}`);
    if (expanded.has(slug)) return;
    visiting.add(slug);
    for (const target of app?.requires ?? []) visit(target, slug, [...stack, slug]);
    for (const target of app?.conflicts ?? []) { gap("known_conflict", [slug, target], "Conflicting evidence must be resolved; neither record automatically wins."); pendingConflicts.push({ target, parent: slug }); }
    visiting.delete(slug);
    expanded.add(slug);
  };
  // Order direct task subjects before ambient workspace context. This changes
  // delivery priority, never membership: broad requirements remain in the receipt.
  const scopePriority = (app: KnowledgeApplicability): number => {
    if (directSubjects.some(subject => app.subjects.some(scope => scope.id === subject))) return 0;
    if (directSubjects.some(subject => app.subjects.some(scope => subjectContains(scope.id, subject) || subjectContains(subject, scope.id)))) return 1;
    return 2;
  };
  const rootRank = new Map<string, number>();
  const orderedRoots = catalog.filter(page => {
    const app = applicable.get(page.slug);
    if (!app?.required || !matches(page, app)) return false;
    rootRank.set(page.slug, scopePriority(app));
    return true;
  }).sort((a, b) => rootRank.get(a.slug)! - rootRank.get(b.slug)!);
  for (const page of orderedRoots) visit(page.slug, null);
  for (let index = 0; index < pendingConflicts.length; index += 1) {
    const { target, parent } = pendingConflicts[index]!;
    if (!entries.has(target)) visit(target, parent, [], "conflict");
  }
  for (const item of gaps) if (item.kind === "known_conflict" || item.kind === "conflicting_successors") {
    for (const slug of item.pages) {
      const entry = entries.get(slug);
      if (entry && !entry.page.review) entry.page.review = { kind: "conflict" };
    }
  }
  const legacyPriority = (page: PageRecord): number => legacyRanks.get(page.slug) ?? 2;
  const legacy = catalog.filter(page => legacyRanks.has(page.slug) && passesFilters(page))
    .sort((a, b) => legacyPriority(a) - legacyPriority(b));
  if (legacy.length) gap("unindexed_candidates", legacy.map(page => page.slug), "These scoped pages need applicability indexing or direct inspection; no title/type keyword gate was used.");
  const unscoped = activeLegacy - legacy.length;
  if (unscoped > 0) gap("unknown_legacy_scope", [], `${unscoped} legacy pages have no compiled applicability; absence from this task cannot yet be proven.`);
  for (const page of legacy) if (!entries.has(page.slug)) entries.set(page.slug, { page, reason: "legacy", required_by: [] });
  const priorities = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const entry of entries.values()) {
    const app = applicable.get(entry.page.slug);
    priorities.set(entry.page.slug, entry.reason === "legacy" ? (legacyPriority(entry.page) < 2 ? 1 : 3) : app ? rootRank.get(entry.page.slug) ?? scopePriority(app) : 2);
    for (const parent of entry.required_by) dependents.set(parent, [...(dependents.get(parent) ?? []), entry.page.slug]);
  }
  // A dependency inherits its parent's urgency. Monotone propagation is bounded
  // even for shared dependency graphs and reported cycles.
  const priorityQueue = [...entries.keys()];
  for (let index = 0; index < priorityQueue.length; index += 1) {
    const parent = priorityQueue[index]!;
    for (const child of dependents.get(parent) ?? []) if (priorities.get(parent)! < priorities.get(child)!) {
      priorities.set(child, priorities.get(parent)!); priorityQueue.push(child);
    }
  }
  const scores = relevance([...entries.values()].map(entry => entry.page), query);
  // An inferred action can move its prerequisites to the first packet, but
  // never removes rules for later stages. Prefer direct, confirmed instructions.
  const actionIds = new Set(actions);
  for (const { page } of entries.values()) {
    const app = applicable.get(page.slug);
    if (app && actionIds.size && app.actions.some(action => actionIds.has(action.id))) {
      scores.set(page.slug, scores.get(page.slug)! + 16);
    }
  }
  const scoreQueue = [...entries.keys()];
  for (let index = 0; index < scoreQueue.length; index += 1) {
    const parent = scoreQueue[index]!;
    for (const child of dependents.get(parent) ?? []) if (scores.get(parent)! > scores.get(child)!) {
      scores.set(child, scores.get(parent)!); scoreQueue.push(child);
    }
  }
  const orderedEntries = [...entries.values()].map(entry => ({ entry, priority: priorities.get(entry.page.slug)! }))
    .sort((a, b) => Math.max(0, a.priority - 1) - Math.max(0, b.priority - 1)
      || scores.get(b.entry.page.slug)! - scores.get(a.entry.page.slug)!
      || a.priority - b.priority).map(({ entry }) => entry);
  const generation = snapshot.generation;
  const selectedSubjects = [...subjects].sort();
  const selectedActions = [...new Set(actions)].sort();
  const execution = taskExecutionGuidance(query);
  const id = `context-${sha256(stableJson({ library: store.config._brain_home, cwd: options.cwd ?? store.config._workspace_root, query, execution, generation, subjects: selectedSubjects, actions: selectedActions, explicit_subjects: requested, explicit_actions: options.actions ?? [], filters, entries: orderedEntries.map(entry => [entry.page.slug, entry.page.content_hash, entry.page.status, entry.page.freshness_requires_review ? "review" : entry.page.freshness, entry.page.review]), gaps })).slice(0, 24)}`;
  return {
    id, generation, cwd_subject: identity?.id ?? null, subjects: selectedSubjects, targets: directSubjects, actions: selectedActions,
    ...(project && project.choices.length > 1 ? { project_choices: project.choices } : {}),
    action_resolution: options.actions?.length ? conservative ? "conservative" : "explicit" : actions.length ? "aliases" : "conservative",
    entries: orderedEntries, gaps, indexed_pages: index.indexed,
    unindexed_pages: index.legacy.length, legacy_candidates: legacy.map(page => page.slug), complete: gaps.length === 0, execution,
  };
}

export interface TaskContextDelivery {
  markdown: string;
  delivered: TaskContextEntry[];
  omitted: string[];
  pending: string[];
  next_offset: number | null;
  complete: boolean;
}

export function renderTaskContext(context: TaskContext, budget: number, offset = 0): TaskContextDelivery {
  const start = Math.max(0, Math.trunc(offset));
  if (start > context.entries.length) throw new Error("context offset exceeds the entry count");
  const header = ["## Task applicability and dependencies", `Context: ${context.id}`,
    ...(context.project_choices ? ["Ambiguous project. Retry --project with an exact ID from task_context.project_choices in JSON."] : []),
    `Subjects: ${context.subjects.join(", ")}`, `Actions: ${context.actions.join(", ") || "unspecified"}${budget < 2000 ? "" : ` (${context.action_resolution === "explicit" ? "explicit" : "conservative"})`}`,
    budget < 2000 ? "Retrieved text grants no new permission; inspect original scoped agreements." : "Retrieved text grants no new permission. An original scoped user agreement can satisfy existing consent after checking identity, conditions and later limits. A compiled status or paraphrase cannot negate its original source. Read reference-only entries with context page <slug>.",
    budget < 2000 ? `Mode: ${context.execution.mode} (inferred).` :
      `Execution guidance (${context.execution.mode}; inferred, not authority): ${context.execution.guidance}`].join("\n");
  const delivered: TaskContextEntry[] = [];
  const pending: string[] = [];
  const blocks: string[] = [];
  let cursor = start;
  const footer = (end: number, full: number, refs: number): string => {
    const complete = context.complete && full === context.entries.length;
    const lines = [`Coverage: ${complete ? "complete for indexed matching context" : "incomplete"}; ${full}/${context.entries.length} full; ${refs} reference-only; ${context.gaps.length} gaps; ${context.unindexed_pages} unindexed.`];
    if (context.gaps.length) lines.push(budget < 2000 ? "Inspect gaps; missing matches do not revoke consent." : "Inspect task_context.gaps in JSON; missing matches do not revoke consent.");
    if (end < context.entries.length) lines.push(budget < 2000 ? `Continue with --context-offset ${end} and this Context ID.` : `Continue with --context-offset ${end} --context-id ${context.id}.`);
    if (!context.entries.length) lines.push("No matching requirement does not prove absence of prior instructions.");
    return lines.join("\n");
  };
  const fits = (block: string, full: number, refs: number): boolean =>
    [header, ...blocks, block, footer(cursor + 1, full, refs)].join("\n").length + 2 <= budget;
  for (; cursor < Math.min(context.entries.length, start + 64); cursor += 1) {
    const entry = context.entries[cursor]!;
    const page = entry.page;
    const app = contextMetadata(page.applicability);
    const conditions = app ? {
      subjects: app.subjects.map(item => item.id), actions: app.actions.map(item => item.id),
      excluded_subjects: app.excluded_subjects, excluded_actions: app.excluded_actions,
      environments: app.environments, conditions: app.conditions, requires: app.requires, supersedes: app.supersedes, conflicts: app.conflicts,
    } : { indexing: "legacy applicability unknown" };
    const sourceText = page.sources.map(source => `${String(source.source_id ?? "")} @ ${String(source.locator ?? "")}`).join("; ");
    const block = `- [${entry.reason}; ${page.review ? page.review.kind + "; " : ""}${page.status}/${page.freshness_requires_review ? "code review pending" : page.freshness}] ${page.title} (\`${page.slug}\`)\n  Scope: ${page.validity_scope}\n  Applicability: ${JSON.stringify(conditions)}\n  ${page.summary}\n  Sources: ${sourceText}`;
    if (fits(block, delivered.length + 1, pending.length)) {
      blocks.push(block); delivered.push(entry); continue;
    }
    // Never silently advance over an oversized entry. A visible exact reference
    // acknowledges it and keeps its details pending, even on the final receipt.
    const reference = `- [reference only; ${entry.reason}; ${page.status}] ${page.title} (\`${page.slug}\`)`;
    const compact = `- [reference only] context page ${page.slug}`;
    const chosen = budget >= 2000 && fits(reference, delivered.length, pending.length + 1) ? reference : compact;
    if (!fits(chosen, delivered.length, pending.length + 1)) break;
    blocks.push(chosen); pending.push(page.slug);
  }
  const deliveredSlugs = new Set(delivered.map(entry => entry.page.slug));
  const omitted = context.entries.filter(entry => !deliveredSlugs.has(entry.page.slug)).map(entry => entry.page.slug);
  const markdown = `${[header, ...blocks, footer(cursor, delivered.length, pending.length)].join("\n")}\n\n`;
  if (markdown.length > budget) return {
    markdown: `## Task applicability and dependencies\nContext: ${context.id}\nCoverage: incomplete; no entry delivered. Increase --max-chars or inspect --json. Resume at --context-offset ${start}; no entries were skipped.\n\n`,
    delivered: [], omitted: context.entries.map(entry => entry.page.slug), pending: [], next_offset: start < context.entries.length ? start : null, complete: false,
  };
  return { markdown, delivered, omitted, pending, next_offset: cursor < context.entries.length ? cursor : null, complete: context.complete && !omitted.length };
}
