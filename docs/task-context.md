# Task context and applicability

## Recall before clarification or repeated permission

Recall before choosing a substantive task path, entering a new stage, handling a
blocker or asking the user for information that may already exist. A task brief
retrieves procedures, prerequisite order, required associations, constraints and
project agreements together; a focused search resolves a specific gap or observed
error. Inspect and satisfy A before attempting B when B depends on A. Already-read applicable
context can be reused. Inspect relevant pending pages, original user evidence and
later restrictions; ask only about the unresolved gap. A lookup does not grant new
authority or override the current user, another user's boundaries or platform approval.

The discoverable Skill description, MCP tool descriptions and MCP initialization
instructions all expose this rule before the Skill body is loaded. Existing installed
Codex, TraeX and Claude Code `UserPromptSubmit` hooks additionally return a bounded,
static `hookSpecificOutput.additionalContext` reminder in registered, capture-enabled
workspaces. It contains no user prompt, Wiki content, authorization decision or
workspace path. The hook performs no search or model call and never blocks a prompt;
the Agent still retrieves and evaluates the relevant evidence. Internal compiler and
collector sessions, disabled events and unregistered workspaces remain silent.
No new event hook is installed by initialization, npm installation or imports.

These entry points improve discovery; delivery of a reminder alone does not prove
that a model searched or correctly reused consent. Validate actual tool-call order
and resulting decisions separately from retrieval accuracy. Small talk and
self-contained questions without historical dependencies need no Wiki lookup.

## Applicability and coverage

Read-only CLI/MCP queries in a linked Git worktree retain their repository identity
and may resolve the existing active Wiki through the worktree's owned Git admin
directory and reciprocal backlink. A matching remote URL or basename is insufficient.
The existing ancestor-based instance choice still takes precedence. No registration,
write routing or collection scope is added. Linked worktrees receive the static
recall reminder without capturing conversations outside the configured workspace.
An explicit unresolved directory never falls back to the process cwd's library.

At a new tool blocker, the caller reads the complete diagnostic before trying
parameter variants, recalls the actual target/action/error, checks current command
requirements and establishes any missing association before retrying. A repeated
failure is not resolved by changing selectors while its cause remains unread.

Environment requirements apply to the actual execution entry point. Machine
launcher `version` and `status` report `runtime.node_version` and
`runtime.node_executable` from the running process. A shell's default Node or a
global npm package label can differ. Source builds still verify their own build
interpreter; a managed runtime receipt does not certify an unrelated command.

An explicitly read-only readiness task inspects current state and required gates.
It does not run dependency installation, builds, full tests, pack or clean-room
smoke merely to answer readiness. Old merged review results cannot certify a new
commit. The packet exposes inferred readiness/validation guidance; this is an aid
to interpreting the actual request, never an authorization or tool policy.
Requested validation resolves and freezes its intended revision before execution,
reuses valid completed gates and reads their logs for summaries. Later version
drift remains a separate observation. A status question does not cancel previously
authorized work that is already in progress.

Task briefs assemble operation-relevant knowledge through one mechanism across
permissions, paths, procedures, tests, ordering, prohibitions and other knowledge.
The mechanism never grants permissions or executes a retrieved instruction.

## Contract

- A page may carry evidence-backed `applicability` metadata: subjects with stable
  identifiers/aliases, actions with aliases, whether the page is required context,
  exact page dependencies, textual conditions, and evidenced successor/conflict relationships. There is no
  runtime list of authorization/policy/procedure title keywords.
- Repository identity comes from the configured Git remote, not the checkout
  basename. A non-Git workspace uses its persistent workspace/instance identity.
  Explicit task subjects and actions override implicit cwd defaults. Ambiguous
  references are reported instead of silently choosing another project.
- A focused repository task includes shared workspace requirements. Other local
  checkouts do not contribute their instructions or action aliases unless they
  are selected too. Explicit dependencies still expand across projects. An
  exclusion is checked against each selected component so a rule can remain
  relevant to one component while excluded from another. At the workspace
  root an unfocused request retains broad coverage. A repository root without
  a selected component still includes its own child requirements.
- Required matching knowledge and its dependency closure are selected independently
  of the ordinary search ranking. Action changes cause a new selection. Only explicit actions narrow required context; inferred action wording remains
  advisory so incomplete aliases cannot discard a requirement. Regular Wiki links remain related context, not hard dependencies.
- Missing, conflicting, excluded or expired required dependencies, unindexed
  candidates, ambiguity and budget-omitted knowledge stay visible in coverage results. Coverage is never inferred solely
  from the number of search results. Context completeness is relative to the
  indexed corpus, not a guarantee that no unknown real-world rule exists.
- Existing pages without metadata remain readable and are reported as unindexed
  candidates. A reviewed, bounded indexing path adds metadata while preserving the
  original evidence, page content and claims. Foreground retrieval is read-only.
- Source references, applicability conditions and dependency identifiers are kept
  together in the rendered packet. Whole entries are omitted explicitly when they
  do not fit; a clipped condition must never appear as a complete rule.
- CLI and MCP expose the same context contract. Agents refresh it when the intended
  object/action changes and resolve reported gaps before the affected action.
  Both search and brief include this contract; the search `limit` controls only
  supplementary ranked results. JSON search retains its pages/sources fields.

## Bounded delivery

Direct task scopes precede ambient workspace scope. Dependencies inherit the
priority of the records requiring them. Direct legacy scope matches also precede
ambient records, without being promoted to verified applicability. This ordering
does not discard broad requirements or depend on policy/title keywords.
Within direct task scope, question-specific terms prioritize useful records and
their dependencies ahead of same-repository boilerplate. Legacy records remain
unverified leads. Half the foreground packet is reserved for topical evidence,
with concise exact page/source handoff references before long source text. The
remaining requirements stay visible in the resumable receipt. Query changes also
invalidate the context ID; no stale packet is reused for another question.

An entry that cannot fit is represented by an exact, visibly reference-only page
identifier. Every such identifier is returned in `pending` and must be read with
`context page`. The cursor advances only over full entries or visible references;
there is no hidden oversized-page list. A null continuation cursor means the
manifest ended, not that pending details were read. Header overflow preserves the
original cursor. Supplementary search never cuts a page body, condition or source
list mid-entry and reports the selected-result delivery counts separately.

## Regression requirements

Cover paraphrased and multilingual requests, irrelevant titles, >12 competing
technical hits, repository rename and Git worktrees, two same-name repositories,
non-Git workspaces, explicit target outside cwd, ambiguous aliases, component
scopes, action/stage changes, unknown actions, multi-hop dependencies, cycles,
missing dependencies, supersession and conflicting successors, provisional/stale
and expired knowledge, user filters, large/short budgets, legacy pages, migrations,
publication/rollback/import round trips, query receipts, CLI/MCP and read-only
behavior. Compare required-context coverage as well as normal search relevance.

## Snapshot and delivery contract

One SQLite read transaction supplies the applicability catalog, direct
search, graph, evidence and receipt. A generation change at first delivery
allows one read retry. A change during continuation requires a new search.
The observed generation stays attached to any recorded query. A read with
`--no-record` requires no migration or telemetry writes.

The directory is generation-bound and checksummed. Publishing refreshes it
in the same transaction as the active pages. SQLite triggers invalidate it
on affected page or claim writes. Missing, invalid or older indexes use
the canonical rows. Subject and action aliases use Unicode normalization and
identifier boundaries. The directory includes prerequisites, conflicts and
superseding pages. Scoring only orders delivery. The default expansion
limit follows the full candidate set instead of a fixed top-k.

The directory records which pages can start a required instruction. All
scoped pages still supply action names, including optional pages and exclusions.
Starting at each required page, the reader follows every relationship above
before loading the corresponding records. This includes optional prerequisites
and replacements from a different scope. Legacy title and scope checks run
separately. If the required list is absent or incomplete, the reader expands
all scoped pages. The next writable initialization can populate the list.

Each distinct action spelling is normalized once per query. The reader keeps
all matching IDs, including ambiguous aliases. During ranking, a field that
contains no query token after normalization contributes zero. A possible
substring match always goes through the same tokenization as the index.
The reader counts page frequency once per term and preserves the original
field and query order when adding weights. A retry reads the new snapshot
and recalculates these values.

`--compact --json` returns a first delivery and continuation metadata.
Reissue the same question with `--context-id` and the returned
`--context-offset` or `--gap-offset`. Check both cursors independently.
A zero count in one stream says nothing about the other stream. References
carry exact page identifiers. The compatibility projection points to
`task_context.entries` via `rules_path`. Full output remains the default.
Keep the same library, working directory, subject, action and filters for both cursors. A new generation or changed review notice can invalidate a cursor. Restart the original query when this happens.

Compact JSON carries a short index in place of repeated Markdown. For sources with `remaining_passages`, request the additional locators with `context source` or use full JSON. A `review` notice flags material to check before use. A pending correction may come from a specific page submission or a possible match to the last shown page in the same task. Neither is permission to replace a published claim. Related and global searches can also return a `comparison` of supported claims within the visible scope. Inspect the cited passages and exceptions. Repeated citations of the same origin do not establish causality.

The project, environment, version and status filters apply before candidate
limits. Explicit environment declarations override incidental body words.
A filtered prerequisite remains a visible coverage gap. Recorded direct
misses may still have task requirements. Render and evidence-open receipts
have separate counts. Historical receipts lacking direct-hit information
remain unknown.

Within a read snapshot, an explicit project filter uses the same identity
catalog as required context. Exact IDs take priority. A unique alias selects
the corresponding ID for indexed pages, dependencies and source citations,
including pages that omit the alias. Component boundaries and exclusions
still apply. Legacy prose keeps literal matching. A missing or invalid
directory falls back to that snapshot's page metadata.

If several IDs share the requested name, the response carries an
`ambiguous_subject` gap and `task_context.project_choices`. Select a full
ID and restart the query. This response has no selected pages or sources.
The original filter remains in the receipt. The usage report counts these
requests under `project_choices` and excludes them from direct hits and
misses. Each library resolves its own aliases independently.

## Operational details

The context receipt is bound to a consistent catalog generation and to the selected
page/status/freshness set. A changing generation or action invalidates continuation.
Rendering keeps each selected entry's complete conditions and source references.
Text budgets are clamped to 1,000–50,000 characters; manifests report omitted counts
and bounded page references. Read `pending` pages with `context page` or continue
with `next_offset` using the same context ID. Dependency expansion has explicit node
and depth bounds; reaching either is an incomplete-coverage result, not success.

Legacy indexing adds metadata only, with independent review and immutable source
identity binding. Unique source/observation IDs map back to canonical page locators;
unknown or ambiguous evidence is rejected. Ordinary compilation emits the same
metadata. Query receipts record coverage and prioritize requested legacy candidates
for bounded background backfill. No query triggers an Agent or a new scheduler.
The Worker reserves one due indexing batch before ingestion, so a continuously
nonempty queue cannot starve it. New demand for a still eligible legacy page can make the next
background run eligible before the regular interval (with a one-minute minimum
between attempts). Batch size and a zero/disabled batch remain respected. Demand
behind the scan cursor remains eligible, and background scan slots prevent an
unresolved requested page from monopolizing every attempt. Existing legacy
retrieval remains available throughout migration.

An expired validation or provider failure can receive one isolated retry
between regular runs, at least ten minutes after the last scan or isolated
recovery. The retry leaves the ordinary cursor and scan time intact. The
Worker still honors provider cooldowns and its ingestion reserve. An interrupted
review can reuse a validated draft while the original page, sources, authority,
linked context, prompt contract and budget match. A changed input requires
fresh extraction. A draft alone never authorizes publication.

Whole titles and aliases use a local name index updated in the same transaction
as the page. Older read-only libraries use full-text phrase lookup until the
next writable initialization. Each hit must match an actual name and pass the same visibility checks.
Ambiguous names can surface leads that still require review. A name match grants
no authority and never removes a prerequisite.

The Worker rotates requested work, a resumable draft, the least recently
attempted eligible retry and a sequential scan. Retries stay separate and leave the scan cursor
alone. At the default limit, up to three fresh pages share one extraction
and independent review when idle. Busy runs start with one page. Explicit
limits and prompt budgets still apply. Only groups with no accepted page reduce the
adaptive batch size. After two calls on one page, routine indexing leaves
other pages for a later run. New demand or an explicit forced run
may use the remaining budget for a separate group.

An extractor can work from excerpts. Before accepting that draft, the
independent reviewer must see the full original page and all cited passages.
If they cannot fit together, the reviewer checks every slice and then
checks the findings together. A split record can carry exact excerpts
from the same citation on its first visit. For a claim that spans sources,
the reviewer can also see original excerpts from the other cited passages
with their own offsets and claim bindings. These excerpts cannot replace a
required passage or count as independent sources. An idle Worker can use a spare
request to finish the final check within its existing budget. A recorded
objection or missing passage keeps the page unresolved.

Each review includes the original pages and exact proposed fields keyed by
slug. For multiple candidates the reviewer must return exactly one decision
per proposed slug. An unknown, duplicate or missing slug invalidates the set.
Only explicitly accepted pages with no conflict, unsupported claim or remaining
action can proceed. The accepted subset must pass proposal validation and
the original page and evidence checks before publication. A legacy group
objection blocks the whole group. A matching single-page draft may save an
extraction. The Worker validates it against the current page, citations,
linked context and contract, then submits the page, evidence and previous
objection for a fresh independent review. Individual rejections discard
the draft. Repeated single-page conflicts back off for up to a day. Changed citations can make the
page eligible earlier. Scheduled receipts include `context_index.calls`.

The provider-only strict schema omits unsupported `uniqueItems`; the canonical AJV
schema retains that validation. See the [official Structured Outputs schema subset](https://developers.openai.com/api/docs/guides/structured-outputs).
