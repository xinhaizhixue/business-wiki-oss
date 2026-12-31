# Architecture

## Program and instance boundary

The installed npm package contains an immutable, single-file Node runtime and
versioned resources:

```text
business-wiki-oss/
├── bin/business-wiki-oss.mjs
└── src/brainwiki/resources/
    ├── runtime-ts/business-wiki-oss.mjs
    ├── default-config.json
    ├── prompts/
    ├── schema/
    ├── automation/
    └── skill/
```

Each workspace owns a private instance:

```text
<workspace>/.business-wiki-oss/
├── .gitignore
├── config.json
├── bin/
├── prompts/
├── schema/
├── automation/
├── state/
├── raw/
├── generations/
├── logs/
└── staging/
```

All runtime paths are rooted under the selected instance. Packaged prompts,
schemas and automation files are copied into it by `init` or `update`, so a
running Worker never writes beside the npm package. The instance `.gitignore` ignores all private instance
content and exposes only itself, so accidentally staging the workspace cannot
stage evidence, databases, logs, credentials or generated pages.

## Knowledge flow

```text
TraeX, Codex or Claude conversation / explicit file / optional Lark source
                        │
                        ▼
          bounded deterministic capture and redaction
                        │
                        ▼
              immutable raw evidence + SQLite queue
                        │
                        ▼
Investigator → Extractor → Skeptic → Adjudicator
                        │
                        ▼
        deterministic validation and atomic Generation
                        │
                        ▼
          read-only retrieval for future Agent answers
```

The model roles run in ephemeral sessions of the configured TraeX, Codex or Claude adapter. Their only shared durable memory
is validated evidence, SQLite state and published Generations.

Each invocation supplies the complete canonical output schema in its text input as
well as the adapter's native schema option. Some model providers accept the
option without enforcing it, so a successful CLI exit never certifies valid Wiki
output. The original deterministic schema and evidence gates remain authoritative.
Structured-output retries carry bounded field-level validation feedback and, when
small enough, the untrusted rejected response. They preserve the original evidence
packet and its exclusions. Callers charge the schema and feedback against the same
input budget; an uncorrectable result falls back or fails without publication.
Per-invocation private logs distinguish process completion from validation outcome,
and model health retains the last failure's provider even after a successful fallback.

An explicit `queue replay --event` operation reads the original immutable Event in
the active library and reuses the normal compilation windows and current Wiki
context. It takes the same Worker lease and publishes through the same gates,
without converting the Event into a Source, resetting its queue state or rewinding
its existing coverage. Private per-operation receipts track bounded windows and
fresh model attempts. `fallback_used` records whether any attempt used a provider
other than the first choice for this operation, including a per-run selection.
A replay pinned to Codex or Claude Code uses that provider as its first choice.
`traex_complete` independently requires a fresh TraeX trace for the full record.
Report cold-library and forced-provider stress profiles separately.

### Agent intelligence loop

```text
question → query plan → FTS + dense vectors + graph → rerank/MMR → bounded context
   │                                           │
   └──── no-result / feedback / correction ←──┘
                         │
                         ▼
              real-usage evaluation candidates
```

With the default scan budget, searches returning one to twelve pages
rank the same pool of lexical, semantic and graph candidates. This gives
claims outside the first few full-text hits a chance to score. Smaller
configured scan windows still cap the pool. The result limit applies to
the final selection and larger requests keep their existing coverage.
After corrections, verified pages that pass freshness and review checks
get one additional point in the final selection. Explicit title priority,
dispute warnings and required task context remain independent.

`query_log` records the selected page/source identities, filters, mode,
latency and context size. It does not certify an answer. Explicit feedback and
possible conversation corrections are stored in `query_feedback`, distinguished
by `source`. Knowledge-value usefulness uses only the latest explicit judgment
per query in the selected query period; without judgments it remains unknown.
`hook-auto` corrections are separate review signals and never enter this rate.
Correction association uses the event time and exact cwd, and repeated signals
do not walk backwards through older queries. Zero recall means no page or source
was selected, while a selected page is not proof of adoption or a resolved question.
Only explicitly useful traces become review-required gold candidates. A failed or missing hit
therefore improves the evaluation backlog instead of silently disappearing.

The Worker also runs bounded automatic outcome assessment independently of
foreground retrieval and explicit feedback. A real trace ID in a session tool
result anchors the task window; the next user turn ends it. Structured transcripts
are read from owner-controlled capture roots, exclude hidden reasoning, and are
redacted before the existing configured adapter evaluates adoption and results.
Every returned quotation must exactly match an allowed subsequent record and
every page must belong to the delivered receipt. `helped` requires adoption plus
independent tool/user result evidence; an assistant self-report cannot verify it.
Automatic judgments and their evidence remain in `query_outcomes`, separate from
manual feedback and source truth. Input hashes avoid repeated evaluation. Unknown
and adopted-but-unverified calls are excluded from the help-rate denominator;
coverage and the denominator are always shown. These are observational estimates,
not counterfactual measurements or automatic gold evaluation cases.

`brief` is a bounded projection over the same retrieval engine. It separates
fresh verified facts from disputed, provisional or stale cautions and returns
raw evidence entry points. FTS remains the exact-match foundation; the local
dense embedding index, configured synonym concepts and compiled graph provide
independent signals. Freshness, scope and page-type intent join the reranker;
MMR prevents a context packet from filling with near-duplicate pages.
Workspace, environment, version, time, status and memory scope filters remain
deterministic.

The dense stage is an indexed reranker, not a full-table vector scan. FTS and
synonym expansion select a fixed candidate window (800 by default, hard-capped
at 2,000); only those vectors are loaded and scored. Graph neighbors and final
page records are fetched by slug. UI page lists use an `(updated_at, slug)`
cursor, so a deep page does not pay an ever-growing `OFFSET` cost. Corpus size
affects disk/index maintenance, while foreground work remains bounded by the
candidate and page limits.

Repository-backed claims keep their immutable `source_observation`. The
background freshness pass compares its commit/blob to the current local Git
snapshot. An unchanged blob remains fresh across later commits, a changed or
removed blob becomes stale, and a dirty worktree is unknown. The repository
and Generation fingerprint includes the capture identity, path, clean state
and blob. A repeat with identical inputs reads only cached totals. When an
observation ID is present it must belong to the cited source. A legacy
unbound reference can use a unique repository observation. Ambiguous
references remain pending. Pending or stale code takes precedence over
fresh checks on the same page, without excluding non-code documents.

Publication pre-marks new code claims and changed citations as pending in
its transaction, even when the text and claim ID stay the same.
A read transaction streams active claims. Git comparisons run after releasing
the snapshot and use literal paths, including filenames with brackets. The
writer checks the generation, observation fingerprint and prior cache key
before reconciling derived rows and the key in one transaction. An interrupted
write rolls back both. A concurrent publication defers the pass. Only opaque
counts, timing, retry and failure codes enter the scheduled receipt. Bulk
evidence and cache lookups bind one JSON array regardless of claim count.

Every proposal page has bounded claims and sources. The compiler includes the
current headroom of mature pages in Agent packets. An Extractor response is
first validated as the bounded raw response; append-only verified history is
then restored deterministically. If that restoration exposes a capacity
overflow, the proposal is sent once to the Adjudicator with a typed
`page-capacity-overflow` action. New supported claims move to scoped successor
pages while the saturated page remains unchanged. A deterministic capacity
error is therefore not retried across all Extractor models as though it were a
model outage.

## Portable knowledge exchange

Knowledge migration uses an evidence-first package rather than a database
copy:

```text
source Wiki
   │
   ├─ immutable source bytes + provenance
   ├─ captured conversation events
   └─ current pages (read-only snapshot)
   │
   ▼
manifest + checksums + JSONL records + blobs  →  .bwk ZIP
   │                                               │
   │                           optional base64 clipboard envelope
   ▼                                               ▼
validation → read-only merge preview → explicit confirmation
   │
   ▼
append evidence and wake Worker → normal adjudication → new Generation
```

The archive has a versioned `manifest.json`, `sources.jsonl`, `events.jsonl`,
`snapshot/pages.jsonl`, and one immutable blob for every source. The page
snapshot makes an export inspectable, but is never inserted into the receiving
`pages` table. SQLite, scheduler state, credentials, logs and model sessions are
not part of the format.

Import has four deterministic merge outcomes:

- exact immutable IDs are duplicates and are skipped;
- missing provenance for otherwise identical content is appended;
- the same origin URI with different content hashes is retained as multiple
  source revisions for later semantic adjudication;
- an immutable ID pointing at different content is a hard conflict and blocks
  apply.

Before parsing, the reader bounds compressed size, expanded size, member size,
record count and JSONL line size. It rejects traversal paths, symlinks,
encryption, unknown members and checksum mismatches. The UI adds same-origin and
per-process CSRF checks. Its first request is always preview-only; the apply
request must send the same package hash, which prevents a package from being
changed between review and confirmation.

Federation reuses the same package and merge semantics. A publish operation
selects compiled pages by `memory_scope`, includes only referenced immutable
sources, and omits conversation Events unless explicitly requested. Team
envelopes are signed with Ed25519, encrypted with AES-256-GCM, carry member and
role ACLs, and advance only after an incrementally subscribed package applies.
The reference server stores opaque envelopes and enforces token/team access;
it never receives the team decryption key.

## Runbooks, connectors, and storage tiers

Operation/procedure pages are the canonical Runbook content. `runbook record`
stores aggregate outcome metadata and creates a new immutable operation source,
so a success or failure can influence a later Generation. Daily/weekly digests
combine page changes, real query reuse, freshness attention and Runbook
outcomes without calling a model.

Connector implementations satisfy a small registry protocol. Directory and
HTTPS Feed adapters are bounded and checkpointed. The process-v1 adapter uses
no shell, caps time/output, exposes an environment allowlist and refuses an
executable whose owner, permissions or pinned SHA-256 differ. Configured
connectors run inside the one-shot Worker before queue claiming.

Hot/warm/cold tiers still influence ranking. Optional physical archiving then
compresses source trees referenced only by cold pages and old Generation
artifacts into private `.bwka` files. Every member and archive has a checksum;
UI/source access rehydrates through staging and atomic rename. Rollback first
rehydrates every archive so an older runtime cannot mistake archived bytes for
deleted evidence.

## Multimodal evidence

PDFium extracts text and renders bounded PDF pages without a system binary.
DOCX/PPTX/XLSX extraction preserves document/slide/sheet markers and copies
embedded images. Raster images and rendered pages receive a full-image locator
plus normalized quadrant regions. A separate read-only visual Agent returns
descriptions and visible text against those exact asset/region IDs before the
Investigator sees them; filenames and hidden metadata are never visual proof.

## MCP boundary

`business-wiki-oss mcp` exposes stdio resources and tools. Read-only mode provides
search, brief, page/source reads and value metrics. The optional write mode adds
only confirmed `remember`; every call must carry `confirmed=true`, creates
immutable evidence and wakes the normal compiler. MCP never bypasses Proposal
validation or grants code/MR authority.

## UI source/runtime isolation

The browser UI has its own `ui/` build boundary. All executable browser source
is TypeScript (`ui/src/app.ts` and `ui/src/docs.ts`) and is checked and bundled
with Vite. HTML and CSS source also live under `ui/`; generated static assets
are the only frontend files copied into `src/brainwiki/resources/ui` for npm
packaging.

```text
ui/src/*.ts + ui/*.html + ui/public/*.css
                 │ npm run verify
                 ▼
      deterministic static assets + ui-build.json
                 │ npm package resources
                 ▼
          TypeScript local HTTP serving
```

`ui-build.json` records SHA-256 identities for every frontend input and declares
`source_language=typescript`. Generated JavaScript is never a source of truth
and must not be edited directly. The browser remains offline and loads no CDN.

## Memory policy

The compiler treats the Wiki as personal/workspace memory rather than a
business-only glossary. Investigator and Extractor classify reusable evidence
into independent scopes:

| Scope | Typical content | Default sharing |
| --- | --- | --- |
| `workspace` | business, code, architecture, decisions and procedures | shareable |
| `personal` | explicit durable preferences and work habits | local |
| `learning` | study notes and reusable technical explanations | local |
| `experience` | experiments, troubleshooting and operation outcomes | local |
| `reference` | reusable external/common reference material | local |
| `project` | time-bounded project context | local |

Business relevance is no longer required by itself. A candidate is retained when
it is likely to be reused, changes a future action/decision/understanding, has
supplied evidence, is not a duplicate and can be safely redacted. Greetings,
idle status chatter, duplicates, secrets, raw user/account/chat identifiers, unnecessary
personal identifiers and unsupported model-generated answers remain excluded. Human and
group display names may remain when they materially establish who said something or where
it was said; the underlying IDs stay pseudonymized. A short-lived page can opt into
`retention=ephemeral` with an explicit ISO-8601 `retention_until`; normal search
does not return expired or unbounded ephemeral pages.

## Machine integration

The machine registry is stored at:

```text
~/.config/business-wiki-oss/instances.json
```

The package also installs one managed machine launcher at:

```text
~/.config/business-wiki-oss/bin/business-wiki-oss
```

The generic Hook dispatcher reads its input event, finds active registered
workspaces containing the event `cwd`, and chooses the deepest match. An
unregistered workspace is ignored. This keeps installation explicit and lets
nested workspaces coexist. The Hook and launcher are machine-level shared
integration; the active registry is the authority for routing to individual
instances.

Schedulers are one-shot and instance-specific:

- macOS: `io.businesswikioss.worker.<instance_id>`
- Linux: `business-wiki-oss-<instance_id>.{service,path,timer}`

The private installation manifest records whether scheduling is managed or
manual and, for managed schedulers, the exact target names and payload hashes.
Upgrade and uninstall fail closed if those payloads drift, except for the
known Agent release-path migration described below. A machine-wide
integration lock serializes registry, Hook, Skill, launcher and scheduler
lifecycle changes across workspaces. Uninstall writes a private journal before
making changes and retains it until all owned integration has been removed, so
an interrupted cleanup can resume without guessing ownership.

The manifest itself is the scheduler ownership authority. If it is lost while
the registry or scheduler remains, lifecycle commands fail closed; v0.1 does
not silently adopt an orphaned launchd/systemd entry.

TraeX is commonly installed behind a stable shim such as
`~/.local/bin/traex -> ~/.local/share/traex/releases/<version>/traex`. The
managed scheduler keeps the shim directory in `PATH`, never the resolved
version directory. Older payloads may still contain a previous release
directory; this is classified as repairable drift rather than a fatal health
failure. The normal update transaction refreshes the owned scheduler and
records a new receipt. Unrelated payload edits, extra environment variables or
unknown paths still fail closed.

Codex Desktop exposes a stable CLI path on macOS, while standalone Codex may
use a normal user-local shim. The same lexical-path rule applies. Frontend
integration is independent from the background provider: each detected Agent
gets its own user-level Skill and Hook entries, but `agent.provider` selects
exactly one adapter for a Worker batch. Hook payloads carry the originating
Agent namespace so identical session IDs from TraeX and Codex cannot collide.

Background invocations share the same safety contract: an ephemeral session,
read-only sandbox, ignored user rules, disabled Hooks/plugins/apps and forced
JSON Schema output. TraeX resolves its current model and configured model provider
from its own configuration; Business Wiki never rewrites that selection unless
an operator explicitly configures a per-role model override. Background Codex calls keep
`--ignore-user-config` to isolate tools, MCP servers, Hooks and plugins.
The runtime reads the selected model and provider from native TOML, including
an active profile. It forwards a restricted set of endpoint, protocol, retry
and environment-variable references. A route change invalidates cached answers.
Inline credentials, arbitrary commands and unsupported provider fields fail
before the CLI is launched. See the [adapter guide](agents.md). An explicit per-adapter model
takes precedence over every role; per-role models apply only while the adapter
is in inherit mode. Absence of every setting uses the installed Codex catalog
default. A private mode-0600 Agent environment document provides `common`,
`traex`, `codex` and `claude` scopes. Each scope may hold redacted static variables and
one explicitly configured environment resolver. Resolvers are current-user-owned
absolute executables, run without a shell under time/output limits, and return a
versioned JSON environment object. Loader, home, path and runtime-control
variables are reserved and reasserted by Business Wiki after resolution.
Resolver-backed calls bypass the response cache because their environment is
dynamic; static environment changes participate in the cache key.
Each adapter also writes a separate mode-0600 last-resolution receipt containing
only success/failure, source, duration, timestamp, variable names and resolver
timings. The UI compares its environment fingerprint with current configuration
so an old result becomes visibly stale instead of looking current. Values and
resolver stdout are never stored in these receipts.
Codex additionally disables its shell tool and unified execution feature. The
model can only return a Proposal; deterministic TypeScript owns validation,
SQLite mutation and Generation publication.

The browser management API uses the same local/LAN token and CSRF boundary as
package import. Mutating operations are deliberately narrow: text/file evidence
enqueue, preview-bound Source deletion, Worker wake signals, Lark consent,
compiler adapter/model policy, and the guarded Agent environment contract. It
never returns stored values or resolver output and does not expose raw
config-file editing, shell command strings or repository writes.

Timeline queue presentation is also a safety boundary. A `quarantined` Source
or Event is retained evidence that reached the bounded failure threshold or was
explicitly deferred by adjudication; it is not deletion or low-value filtering.
The API returns only attempts, scheduled recheck time and a deterministic error
category. Raw Agent stderr stays local. The Worker requeues due quarantine rows
automatically, so the UI labels the state “等待自动复查” and never asks a human to
maintain a review queue.

Retry timing is adaptive rather than a fixed long quarantine. A transient Agent
failure first uses bounded exponential eligibility delays; after the configured
attempt threshold it enters a 30-minute cooldown by default. A later successful
Agent compilation is also a recovery signal and progressively requeues older
transient failures without waiting for that cooldown. Explicit semantic
deferrals use a separate six-hour default because replaying unchanged evidence
immediately is unlikely to produce a safer conclusion. New provenance still
requeues the Source immediately. The Worker clamps legacy seven-day schedules
to the current policy and releases due rows in bounded batches, preventing a
recovery stampede from starving fresh knowledge.

Systemic Provider failures use a separate circuit boundary. Authentication,
model metadata and upstream failures can start a bounded cooldown. Repeated
timeouts and process failures do so at their respective thresholds. A nonzero
exit with an unrecognized diagnostic counts as a process failure across roles.
The worker omits configuration parser excerpts from the error log. A batch
deferred because every configured Provider is cooling down is returned to the
queue without consuming another item attempt. Batch telemetry stores only the
safe category, Provider/model labels, item count, normalized signature and
timestamp. Raw prompts, model output, credentials and request identifiers are
excluded. This keeps “one failed call affected four records” distinct from
“four independent model failures”.

TraeX normally receives the schema in the prompt and through the native
output flag. A nonzero exit with no response file and an explicit backend
rejection of `response_format.type=json_schema` can retry once without the
flag. This requires a local validator. The model, prompt, sandbox and
evidence checks stay the same. The retry rechecks permission and consumes
its own request. Invalid schema definitions still trigger the usual
cooldown. The library keeps a single digest of the affected CLI, settings,
environment and model for up to 24 hours. A dynamic environment resolver
disables reuse. The local receipt marks prompt delivery with
`schema_transport: "prompt"`.

## Bounded Generation history

The hot database is not an append-only copy of every full Wiki snapshot.
Current pages, claims, edges and FTS indexes stay materialized for low-latency
retrieval. Historical page JSON is stored once in content-addressed
`page_objects`; each retained Generation contains only a slug-to-content-hash
map. The exact rollback window is bounded by both `generation_history_limit`
(50 by default) and `generation_history_max_bytes` (2 GiB by default).
The byte budget counts the serialized JSON for every retained snapshot, including
references to identical objects in different generations. SQLite reports bytes
in the database encoding (UTF-8 by default). The newest two published snapshots
and the current generation remain protected even if they exceed the budget. Older
Generations retain compact lineage, time, reason and health metadata, while
their derived page copies are removed. Immutable Source/Event evidence is not
deleted by this maintenance.

Large legacy histories require an explicit preview-first compaction because the
first migration may scan millions of page versions and rebuild SQLite. Daily
automatic maintenance handles only a bounded number of rows and asks for the
manual command when a legacy migration exceeds that budget. After the initial
vacuum, incremental vacuuming prevents the same file-space cliff from returning.

SQLite's online backup API includes committed WAL frames in an upgrade
checkpoint. The backup remains private. For additive compatible candidates,
rollback keeps the live database with subsequent evidence, even when a
recovery copy exists. Above the configured copy ceiling these candidates
keep just the live database. Other files use copy-on-write where supported.

No Business Wiki Agent or Worker remains resident while idle.
`install --manual-scheduler` deliberately skips launchd/systemd integration,
and the operator must invoke
`business-wiki-oss work` using an external scheduler. Such external scheduler
entries are outside the installation manifest and are never removed by
`business-wiki-oss uninstall`. A manual installation reports `platform=manual`,
`healthy=true` and `loaded=false` when there is no managed activation. An
unexpectedly active managed trigger is reported as a conflict. The status
checks never enable, stop or replace external scheduling.

## Bounded semantic health sweeps

The structural check covers the local database and evidence files. Semantic
review targets 96,000 characters and 24,000 estimated tokens. Deep review
targets 144,000 and 36,000. The configured hard ceilings apply to both. Charge
the actual encoded packet including schema, citations and validation feedback.

A normal batch shrinks until all selected pages fit. A long body, an absent
passage, a late locator or overflow on a single page triggers a separate
queue in `maintenance_progress`. The queue records the original page hash,
citation identity, evidence hash, prompt and schema fingerprint, budget and
acknowledgments. Groups contain intact claims and cited evidence windows.
An explicit character range stays bound to the original record, offset and
observation. Older field names and descriptions have no offsets. The audit
uses the full stored record in this case, including late message fields. It
never opens paths or follows links supplied as locators. A passage shared by
several references retains each binding to a claim. Whole records stay in
one packet when the encoded size permits. Larger records split on UTF-16
boundaries. A shortened scope draft always needs independent, full review.
The revised packet fingerprint invalidates acknowledgments for old prefixes.
The full structural run and the normal batch report retain library-wide
counts. A segmented page uses its own findings, unassigned findings and all
errors. A sorted digest covers their full details, including findings beyond
the display sample. Counts on unrelated pages cannot restart an audit.

For earlier checkpoints, the last structural report at the saved review time
must be available, healthy and equivalent for this page. Recompute the
previous fingerprint using that report's counts and the current inputs.
Check the original group identity, linked excerpts, unit keys and schema
before keeping each receipt. The new checkpoint retains only the historical
counts needed to verify those IDs again. The model receives the current
scope. Missing history, changed conditions and invalid receipts cause fresh
review. No knowledge, evidence or schema migration is required.

For applicability backfill, the draft and the reviewed slices have separate
checks. New draft keys bind the complete page, evidence stamp and kinds,
project identities, linked titles, summaries and scopes, prompt contract
and budget. Global action counts and ranked naming suggestions remain in
the extraction packet. They supply no evidence or permissions. Changes to
those hints alone therefore leave the draft eligible for continued review.
Once a segmented review has started it resumes on that path, even if a
shorter hint list now leaves enough room for a single call.

When a group review stops before any answer, the worker checks the input
again and binds eligible drafts to their individual pages. Each page must
still pass a fresh independent review of the complete input. An invalid
answer, changed evidence or a changed binding prevents reuse.

A shared objection leaves each page without an individual decision. The
worker recognizes the short group retry delay in existing checkpoints.
Once a page has waited another full scan interval, an idle worker can
use one recovery turn to review it alone. A matching draft saves extraction.
Each scan interval permits at most one such turn with up to two requests.
Due technical failures take priority. This work leaves the normal scan
cursor, demand rotation and ingestion reserve intact.

When a single-page repair fails during review or adjudication and must
be checked in segments, its private checkpoint keeps the diagnosis and
review objections bound to the exact page snapshot. The next check reads
the current evidence and treats those notes as unresolved questions.
It cannot publish the abandoned draft.

Before starting an outcome assessment, scope scan, recovery or page audit,
the worker checks the configured providers again. If all are cooling down,
the next turn stays due and existing page receipts remain intact. The
worker still performs local structural checks. An available alternative
remains eligible under automatic selection.

For a pinned adapter, the default authentication cooldown follows the
same backoff as a queued record, with a 15-minute minimum and a one-hour
maximum. A user-specified interval retains its existing meaning. The first
role in an explicit `probe-models` call can check a renewed pinned login
during the default authentication wait. It still uses the configured
adapter and validates the response. Automatic selection is unchanged.

If the provider requests a new login during scope extraction, the worker
checks the recorded failure categories for every attempt. When all failed
authentication, it leaves the scan due and preserves page objections and
batch size. Once a draft exists, an interrupted independent review retains
its usual draft and evidence checks. Older entries with only an extraction
error get a fresh boundary check without passing the error to the model.

If an event classification or ingestion batch waits for a provider
without making a request, its worker receipt records a deferral with
reason `provider-cooldown`. The queue keeps its retry time and attempt
budget. A failed request that opens the circuit still counts as a failure.

Between ingestion rounds the worker rechecks pending page audits and
scope scans. An audit that failed in this run is eligible again once
its recorded retry delay expires.
If one becomes due and a provider is available, the worker can return
`maintenance-due` before claiming the next items. The pending queue keeps
the usual wake signal. The next run uses the same review gates and budgets.
Single-page recovery has a separate schedule. Completing or skipping it
leaves the regular scan deadline unchanged. Only a regular scan advances
that deadline. Skipping an idle-only review alone never triggers a handoff.
Forced runs and runs without health checks continue as usual.

If an update interrupts an assessment or the first scope batch, the
worker keeps that window due. A returned first batch records its start
time even if the update interrupts an optional second batch. Normal
provider failures keep their existing rotation and backoff.

An older key must match the SHA-256 of the original encoded input and
evidence stamp. For incomplete catalogs, recovery can also reconstruct the
previous 32 smaller totals while keeping every other field identical and
the catalog incomplete. An unknown key, a different suggestion list or a
larger change requires fresh extraction. A resumed draft passes the current
schema, citation and additive-only checks again. Every slice still needs
its own matching review fingerprint and exact acknowledgment.

Each response must identify the exact group and all its units. A separate
skeptical pass checks coherence across groups, with the actual claim list
and applicability fields. If these no longer fit, the page stays pending.
When a multi-packet review repeatedly exceeds the summary limit, the next
eligible retry can divide its failed packet between complete units. The
checkpoint records the boundary for the same evidence and contract. Prior
checks stay in place, both parts require new receipts and the coherence
check still covers the full page.
An inconclusive slice remains in `held`. Review continues with unseen
slices, even across Worker calls. Once a scope draft has a valid partial
review, the scheduler checks its unread slices independently of past failures
on the same page. A retry delay still takes precedence. A concrete
contradiction blocks approval immediately. If a reference spans packets,
a recheck can include bounded verbatim excerpts from other positions
inside that same citation and observation. The extra excerpts use
absolute UTF-16 positions. They can
neither substitute for the original slice nor count as separate sources.
The packet identity includes the additional text. A recheck must validate
the same set of unit keys again. Repeated missing evidence waits for the
ordinary retry interval after the available slices and rechecks are exhausted.

At that point, one scheduled retry revisits the oldest held receipt. A
validated `needs_evidence` moves it to the end of the persisted `held`
array. Earlier checkpoints in page order are a valid starting queue.
A failed call or invalid reply cannot replace the receipt or change its
position. Run details identify the attempted packet and its actual input
size. The pending list shows an unresolved finding with its own segment.
Only verified receipts can leave the queue, and the final check always
receives the successes in the original page order.

Only positive acknowledgments enter `passed`. Both sets are validated
against the current plan when resuming. Ambiguous duplicate acknowledgments
are discarded and checked again. No page can proceed to the final skeptical
check until every individual segment has passed. When the complete set fits,
the final packet also supplies original citation excerpts and their claim
bindings. If it cannot fit even the mandatory material, review remains
pending. A model verdict cannot authorize changes to a source or a claim.

The schema limits a packet summary to 600 characters. Oversized output and
missing unit keys remain validation failures even if a provider wraps the
error. Login, timeout and transport failures are tracked separately.
This read-only protocol has
no authority to publish a repair. A contradiction, missing reference or
indivisible over-budget unit remains explicit debt.

The lexical cursor advances past an isolated page. New publications do not
restart the rotation. Changed pages behind it are revisited on the next
rotation. Pending work shares turns with ordinary pages and carries its own
retry delay. Eligibility means a page can be scheduled. Actual start times
also depend on the Worker, provider cooldowns and the run budget.

Both semantic and deep sweeps keep their own queue and cursor. Deferred
pages normally run in least-recently-attempted order. An isolated page
or a packet with a first overlong summary can move ahead after its delay.
Interrupted checks and invalid results also take priority over repeated
findings. After any promotion the next deferred turn goes to the oldest
eligible entry, including after a restart or
an intervening failed ordinary batch. A changed page hash still invalidates
the old wait. A held segment without a retry time means there are other
segments to examine. It stays in the regular queue. With multiple ready
continuations, up to three deferred reviews can run between regular batches.

The queue reports ready, cooling and waiting-for-evidence counts separately.
Only actionable debt uses the short partial-review interval. Otherwise,
ordinary batches keep their configured interval. An objection to the same
unchanged segment retries after six, twelve and then twenty-four hours.
New evidence on the cited record can make it eligible earlier. Waiting
never grants coverage. The Worker checks the local event spool once more
before ingestion so events received during maintenance can share the
current run's limits.

At the end of a scan, allow up to four consecutive deferred turns to finish
short sequences of segments. If ready work remains, restart ordinary batches
and interleave them with deferred reviews. If every page is deferred, keep
using available turns for eligible reviews. The existing sweep state stores
the consecutive count and promotion flag. Missing fields default to zero
and false. Checkpoints, request limits and final coherence checks are
unchanged.

`scan_complete` means the cursor reached the end. An interrupted last batch
keeps its original position unless the page was isolated into the queue.
An isolation receipt includes the newly deferred page in its pending count.
The status preview shows up to twelve examples, including the first newly
isolated page if present. It does not predict exact execution order.
`sweep_complete` also requires the deferred queue to be empty.
Only completed checks count in `audited_pages`. The UI distinguishes a
successful batch, partial progress, an unhealthy finding and a failed attempt.
Published material remains readable in each case.

The root Worker budget includes every model attempt and validation retry.
The default is 96 calls. With pending ingestion, maintenance reserves time
and calls for new evidence. Lark collection has its own bounded slice.
Reaching a limit leaves work resumable. Pinned background providers never
cross to another adapter. In `auto` mode the order is TraeX, Codex, Claude.
For cacheable work the runner checks results in that order before starting
a new request. Each lookup uses the candidate's own model and environment,
role, prompt, schema and images. A cached result must pass the current
scope check and validator. Unavailable or cooling providers are skipped.
Sensitive calls, fresh replays and dynamic environments bypass reuse.
New requests still follow the configured provider order and budget.
Health counters separate spawned invocations, preflight failures and
update interruptions. An inherited TraeX model alias is a configuration
observation and does not identify the server-side model.

If every provider attempt hits an output limit, the queue keeps a digest
of the failed record IDs in the retry reason. A second failure for the
same group marks each record for an individual claim. Older unmarked
provider errors reporting only output limits also resume individually.
The claim still respects the retry time, priority and evidence windows.
Splitting a group can cost additional calls, all charged to the usual
budget. It never advances coverage or bypasses review.

An output limit on a single record counts toward its retry limit, even
when the provider is pinned. Its next turn follows records of equal
priority waiting before its retry deadline. A provider outage still
preserves the retry budget. Success on another record cannot release a
quarantined output failure early. Scheduled rechecks keep it separate.
The extractor receives the same evidence with a request for concise
output. If the investigator found durable knowledge, even a low-risk
proposal to skip the update requires independent review on this retry.

When adjudication alone exceeds the output limit, the next attempt keeps
the earlier prompts stable. A validated extraction and review can be
reused only under the usual evidence, target and provider checks. The
adjudicator receives the full draft, objections and protected claims with
a request for concise output. If extraction already needed a compact
draft, retries keep that prompt across subsequent rulings.
An update or recovery of an abandoned claim preserves the output-limit
marker on the same input. Newly received provenance and successful
advancement to a new evidence window clear the marker.

## Update coordinator

`business-wiki-oss update` is a machine-level TypeScript coordinator. It treats the
Node runtime, generic Hook, global Skill and stable machine launcher as shared
resources, so the transaction always includes every active registry entry.

The npm path resolves a selector to an exact version and integrity string.
`update --check` stops at package metadata. Installation validates the npm
lockfile, runtime hash, candidate version and CLI in a private directory.
The optional Git path resolves a commit and builds its runtime and UI.

The coordinator acquires all Worker and Lark collector leases. An explicit
`--pin-provider` applies to exactly one registered `--brain-home` before
snapshotting and survives rollback. Unselected instances retain their own
providers. Updates and explicit rollback both request cooperative yielding.

The package also exposes `business-wiki-oss --version` for a one-line human
check and `business-wiki-oss version` for structured metadata.  The canonical
version is maintained in the root, runtime and UI npm package manifests.

Interactive updates render lifecycle progress on stderr, including the short
bounded Worker-preemption window. The final
receipt remains JSON-only on stdout, so redirection and unattended callers keep
a stable machine protocol. Non-TTY callers receive no decorative progress.

For an update transaction, a private atomic lease serializes coordinators. The
coordinator first validates the candidate without disturbing compilation. Once
ready to switch, it writes an update intent. AgentRunner polls that intent,
sends `SIGTERM` to its detached read-only Agent process group, escalates to
`SIGKILL` only after a two-second grace period, and raises a dedicated
`UpdatePreempted` control signal. Pipeline refunds the claim attempt and requeues
the whole batch; it never records a model failure, quarantine, health error or
partial Generation for preemption. The coordinator stops managed
launchd/systemd jobs before acquiring each Worker lease, recovers any orphaned
`processing` rows, stores last-good bundle/resources/config/SQLite/integration
snapshots, and only then replaces the machine runtime. Scheduler ownership remains explicit:
`manual` stays manual and managed stays managed.

The default lease wait is 60 seconds rather than a model-sized 600-second wait.
Managed services normally release within a few seconds; manual schedulers use
the same cooperative intent. On success the coordinator recreates managed
schedulers and refreshes each wake signal, so preempted work resumes from the
start of its bounded Source/Event batch with at-least-once semantics.

Successful commit requires a healthy structural Doctor result, scheduler-mode
preservation and status routing through the real registered machine launcher.
On failure, last-good files are restored before the previous integration is
reapplied. By default the three newest completed snapshots are retained for
`business-wiki-oss update --rollback`. The `--keep-update-history` flag skips rotation. Physical cold evidence is fully rehydrated
before a rollback so an old runtime never observes missing raw bytes.

Automatic version notices never install a package. Select a trusted registry or Git source and run the update explicitly. See [update and recovery](manual-upgrade.md).

## Compatibility

- Config version 1 is upgraded in place by `init`, `upgrade` or `install`, with
  a backup of the original config.
- A migrated version 1 config has Lark disabled by default. Enabling it requires
  the explicit `business-wiki-oss init --workspace . --enable-lark` command.
- Native Lark identity checks share one 45-second budget. A verified, available
  user with `needs_refresh` is rechecked once in the same native context and
  bound to the same app/user; the final result must be `ready`. This handles
  native CLI responses that retain their pre-refresh status and scope fields.
  It never starts authorization or substitutes credentials. Collection failures
  preserve their retry window and record only bounded protocol diagnostics,
  never CLI bodies, credentials or document content.
- Legacy `repositories: ["path"]` remains readable.
- Config version 2 uses roots with separate stable ASCII IDs and arbitrary
  workspace-relative paths.
- `roots: []` is a first-class document/common-knowledge-only workspace.
- `update` is the machine-level public upgrade contract. `upgrade` remains a
  low-level, current-instance resource refresh for audited repair.
- Use the release archive to bootstrap the independent machine launcher. A
  different distribution's launcher or registry is never an update source.

## Safety boundary

- Raw evidence, databases, logs, Generations and pseudonym keys are never part
  of the software repository.
- Every initialized instance contains a defensive `.business-wiki-oss/.gitignore`.
- Package installation has no hook or scheduler side effects.
- External integration is explicit and reversible.
- Update preflight fails before mutation when package provenance, instance
  identity, scheduler ownership or launcher runtime cannot be verified.
- Editable source checkouts, including dirty ones, are developer-owned and
  never changed by the updater.
- Mutable Git branches are installed only after resolution to an exact commit.
- Only Business Wiki-managed schedulers are removed; external schedulers remain
  the operator's responsibility.
- Unknown user-owned TraeX or Codex Skills are never overwritten.
- Repository observation uses fixed local read-only Git commands; no fetch,
  pull, branch switch, reset, commit or push occurs.
- Wiki maintenance cannot authorize code or merge-request changes.

### Background fairness and audit budgets

Queue claims bound the aggregate source/event window text to 50,000 UTF-16 characters by default; unclaimed records keep their original bytes, status and attempts. The Worker alternates sources with events, reserves alternating source turns for unfinished document coverage, and finishes at most four ingestion rounds before returning to its scheduler. Existing per-run item limits remain upper bounds. Normal compilation uses a 20,000-character Wiki context budget. These controls are configurable through `worker.max_compile_evidence_chars` (50,000–200,000), `compile_context_chars` (8,000–50,000), and `max_ingestion_rounds_per_run` (1–1,000).

After claiming an event window, the compiler assigns citations to the original
offsets. If the selected text contains long repeated passages, each outgoing
request can carry the literal text once and reference it at every occurrence.
This also works inside one event. It preserves the order of the original text,
including escapes and numeric tokens. The evidence budget, queue position and
review checkpoints use the original windows.

Due structural, semantic and deep audits normally run before ingestion.
When the Worker can reserve the full 1,200 seconds and eight calls, one
source batch that has been eligible for at least that long may use its
first turn after a healthy structural check and before due model audits.
This does not apply if an event batch is ready. Fresh arrivals and retries
still in backoff cannot join that batch. The Worker charges the parent
budget, leaves the maintenance allocation intact, checks the generation
again before model audits and counts the early batch toward all ordinary
limits. A batch deferred by its smaller time or call allowance gets a
regular turn. No new scheduler or background provider is installed.

Semantic/deep selection leaves review headroom. The exact encoded diagnosis, review and adjudication inputs include their output contracts. A typed input budget rejection retries a smaller complete page batch without advancing the failed cursor, publishing an unreviewed repair, or dropping evidence to fit. When an objection reaches adjudication and the packet is too large, the smaller batch starts in the same turn only if at least three requests remain for diagnosis, review and adjudication. Otherwise the next turn uses the saved batch size. If the encoded review or adjudication would exceed its limits, identical
fields on the same page can refer to their exact value in the full proposal.
The original text, claims, citations and order must be recoverable, and both
contracts and aliases count toward the final size. Different values, different
slugs and truncated pages cannot share data. A single repair that still cannot
fit is never published. The Worker retains review concerns, bound to the
current page hash, and checks the original page in read-only segments.
Long concerns require all slices plus the final coherence pass. Unresolved
concerns remain visible as review debt. `doctor --semantic --fresh` and `doctor --deep --fresh` bypass response caches for release verification. Structural checks inspect the whole library; semantic/deep receipts state their actual page batch and remaining sweep coverage. A fresh successful batch is not a claim that every Wiki page has undergone model review.

Knowledge-use evaluation reports exact per-case evidence failures through the ordinary validation-feedback retry. Tool results may independently verify an action but cannot establish adoption. Partial rejection also enters bounded correction. If no complete response succeeds, independently validated cases can persist while rejected cases retain their state and diagnostics; update preemption always yields without persisting a partial batch. Missing attribution remains unknown.

Malformed JSON carries its bounded original response text into the same validation-feedback retry. Single-quoted object keys trigger an explicit request for JSON double quotes. The adapter never replaces apostrophes or evaluates expressions. The response is untrusted data, never repaired by the host or accepted without schema and citation checks. The original evidence is retained in full; oversized candidates are omitted, and all feedback remains inside the caller's input budget.

### Scheduled Worker output

Managed launchd and systemd jobs use `work --receipt`. The `worker-v1`
JSON projection is built after the same Worker call as manual `work`.
It does not change the scheduler interval, queue, evidence, review or retries.
Manual runs retain their full output by default. Manual schedulers can opt in.

Use `ingestion_scheduling.early_sources` for items claimed in the first
reserved turn and `early_deferred` for a turn that ran out of budget.
These counts do not imply publication. Use `ingestion.sources` and `ingestion.events` for batch counts, including
published and failed batches. Deferred counts are items. `queue_progress`
counts claimed items. A published batch can cover only part of a source.
Audit receipts distinguish attempted pages, completed pages and held segments.
Page and segment keys are the first 128 bits of SHA-256, for correlation only.
They are neither authorization nor anonymization. The projector allows only
fixed counters and codes and reports omitted audit records or page keys.
Use the local health, queue and source coverage views for evidence and details.
A busy worker emits a skip with exit code 0. A fatal Worker error emits an
error category and exits nonzero. Neither is counted as a completed run.
Keep system logs private and validate the entire JSON record before use.
