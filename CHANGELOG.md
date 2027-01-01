# Changelog

## [1.0.26](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.26)

- After a two-page audit times out or reaches the output limit, the worker can still check smaller pairs together. If a successful pair leads to a larger batch, the worker now compares the estimated input per page with the failed pair before sending it. A batch at or above that average gets split first. The worker checks each resulting pair too, keeping lighter pages together. This can avoid another failed request and a retry delay. If the larger batch would have passed, it can cost extra calls. The evidence and review rules stay the same.

## [1.0.25](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.25)

- Background audits can now send a verified claim once for the current page and its draft even when the full request fits. The final reviewer gets the complete claim, confidence, evidence and independent objections. The worker uses the shorter form only when it saves both characters and estimated tokens. Differing claims keep their own evidence.
- When a split audit needs to split again, the remaining pages of the original batch keep their five-minute retry. Previously they could wait for the normal scan interval. Smaller pairs can still run together.

## [1.0.24](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.24)

- If the last page of a split audit also times out or reaches the output limit on its own, the worker checks the next pair separately, even after a successful single page. This applies once within the current scan. It can save a failed request and its retry delay or cost an extra call if both pages would have passed together.
- When the first page of a deferred pair needs a separate investigation, the second page keeps its turn. Temporary pair limits expire when the scan ends.
- Fixed the links to the upgrade and retention instructions.

## [1.0.23](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.23)

- After a two-page audit times out or runs out of output space, a successful smaller pair no longer clears the size of the failed request. During the same run of pairs, the first pair at or above that size gets separate reviews. Smaller pairs still run together. This can avoid a failed request and its retry delay, at the cost of an extra call if that pair would have passed together.

## [1.0.22](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.22)

- Semantic and deep audits send identical repository metadata once per source when this shortens the request. Each capture keeps its own citation, time, branch, commit and working tree state. This can keep a review within its original budget without splitting the page.

## [1.0.21](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.21)

- A final audit can now refer to a protected claim when the same page and its proposed revision contain identical copies. This can avoid repeating the diagnosis and independent review after a batch splits. The final reviewer still sees the full claim, its evidence and every objection. Oversized cases still split when needed.

## [1.0.20](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.20)

- After an audit splits a batch, the worker can resume the remaining pages after five minutes, even if a separate review finishes in between. Previously, the rest of the batch could wait a full scan interval. The worker still respects review holds, provider cooldowns and the existing call budget.

## [1.0.19](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.19)

- After a two-page audit times out or reaches an output limit, the worker checks both pages separately. It also checks the next pair separately once if the estimated input is at least as large.
- A single event waiting at least 20 minutes past its separate retry time can use the first reserved slot before a due audit when it leads the queue and no source is ready. The same time, call and round limits apply. The event keeps its review stage across budget and provider delays.
- When a proposed title already belongs to another page, the adjudicator sees which draft needs a distinct title. A new ruling still has to pass the publication checks.
- When a single applicability review runs out of output space, the next eligible run can check the same draft in sections. The independent final pass checks the evidence and unresolved objections before writing any change.

## [1.0.18](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.18)

- With a pinned Agent, consecutive login failures now slow retries across background tasks. The default delay grows from 15 minutes to one hour. After signing in again, use `probe-models` for an immediate login check or let the next scheduled attempt run. Custom intervals and automatic selection keep their existing behavior.
- An adjudicator can return a same-page reference for an unchanged long draft body. The Wiki restores the exact text before validation. Changed bodies still require the full text and all existing evidence checks.
- A single-page repair interrupted during review keeps the unresolved findings for the later segmented check. The notes apply only to the matching page snapshot. The abandoned draft stays unpublished.
- Fixed the upgrade links in the English README and manual.

## [1.0.17](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.17)

- Before resolving a disputed draft, the Wiki checks link destinations against local pages and pages proposed together. The first ruling can flag a missing destination or a misspelling in a review request without another round. The Wiki never guesses a replacement. Publication still rejects broken links.
- Cached proposals also track destinations mentioned only in the page body, including links beyond the structured list.

## [1.0.16](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.16)

- When updating a page, the extractor can omit unchanged verified claims if the draft includes another cited claim. The Wiki restores the originals and their exact evidence before review and counts them toward the page limits.
- The extractor now sees how many claims on each suggested page are verified. It must still provide the full body, new evidence and separate citations for both sides of any change or dispute.
- After an audit hits the output limit, the Wiki keeps the smaller batch size through the affected group. Completing the first half no longer pulls extra pages into the second half.

## [1.0.15](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.15)

- A final review can omit unchanged verified claims from its reply when it returns another cited claim on the same page. The Wiki restores the original claims and exact citations before validation. Changes, exceptions and both sides of a dispute still need explicit support. Restored history still counts toward page limits.
- A draft and its final review now share one identical restoration notice. Distinct warnings and objections remain visible.

## [1.0.14](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.14)

- When a single record exhausts its output corrections, the worker counts one failed attempt and lets other records proceed. At the configured limit it isolates the record until its next review. A pinned client that cannot sign in or connect still leaves the record queued without spending an attempt.
- If the same batch repeatedly returns invalid answers, retry its records individually. A valid analysis, proposal or review can still be reused when the input matches.
- JSON correction requests explain how to escape quotes inside strings. The worker keeps the full original evidence and validates the complete replacement before accepting it.
- After an output limit, drafts and rulings request minified JSON. The ruling keeps the original draft, evidence and independent objections.
- If a retry changes a disputed proposal to “no update”, the worker requires an independent review before marking the record complete. An unremarkable extraction retry with no findings or issues can still finish without an extra call.
- When an audit hits an output limit and splits into single pages, the worker finishes that group one page at a time before increasing the batch size. Other reviews can continue between those pages.

## [1.0.13](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.13)

- A single source or event that hit an output limit can regain its original position within its priority after waiting 20 minutes beyond its retry time. Only the first batch of each kind in a run uses this rule. Later batches still give other waiting records a turn.
- When an old scope review becomes eligible for an extra citation check, the worker can resume it without taking the turn reserved for the oldest ready retry.
- For large ingestion drafts, the adjudicator now gets a request for compact JSON on the first attempt. It still sees the full draft, evidence and objections, and the same validation rules apply.
- Semantic and deep audits can use the existing restoration of unchanged verified claims and applicability to shorten a repair. The independent reviewer receives the complete proposal before any publication.
- Fixed the link to the upgrade steps in the manual.

## [1.0.12](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.12)

- When every attempt to extract a scope draft fails at sign-in, the worker keeps the review notes, queue position and due scan intact. It reports the login problem and respects the provider cooldown.
- For older interrupted checks with no verified link to a draft, the worker asks for a fresh check of dates, actors and boundaries against the original evidence. It keeps the independent review and leaves unverified notes out of the prompt.
- If the final ruling on a single record exceeds the output limit, the worker asks for a concise ruling with the original draft and objections. Matching, validated earlier results can save repeated model calls.
- A worker interrupted by an update or restart keeps the output-limit retry instructions for the same input. A changed source or a new evidence window starts a fresh check.
- After recovering a single scope review, a busy worker still yields for the regular scan when it becomes due. It finishes the current ingestion round first.

## [1.0.11](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.11)

- A busy worker that skips an optional single-page review now yields after a complete ingestion round when the regular scope scan becomes due. The next run observes the same provider cooldowns, budgets and review rules.
- When an update interrupts a scope scan or a knowledge use assessment, the next worker can resume the unfinished work without waiting for the next interval. Completed batches retain their normal schedule.
- A failed page audit can get another turn when its backoff expires during ingestion. The worker finishes the current round and still respects provider cooldowns.
- A source or event that still exceeds the output limit on its own now uses its own retry budget. Earlier waiting records of the same priority can proceed. The retry asks for a concise proposal with the full evidence, and a reviewer checks any decision to skip a durable finding.

## [1.0.10](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.10)

- A resumed task in `auto` mode checks for a validated result from each eligible provider in order before sending another request. A successful fallback can now save a repeated call to the preferred model. The worker checks the current evidence and validation rules again. Pinned providers, independent review, sensitive requests and fresh replays keep their existing boundaries.
- When the same group of sources or events hits the model output limit twice, the worker retries each record separately after backoff. The first retry can still reuse the group's analysis. Existing queued output-limit failures can resume individually after an upgrade.

## [1.0.9](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.9)

- When a TraeX model explicitly rejects the native JSON Schema format, validated calls can retry on that same model with the full schema in the prompt. Both requests count against the budget. The worker remembers this limitation for up to a day.
- A search for a unique full title can show a disputed page after the leading result, even when other pages mention the title repeatedly. Briefs keep the warning and the disputed status. Explicit scopes, corrections, freshness checks and filters still apply.
- Event triage can review several proposed omissions individually in the same independent check. Only approved groups with no findings can finish early. A shared objection keeps the entire batch for compilation.
- When a page audit or scope scan becomes due during ingestion, the scheduled worker can yield after a complete source and event round. Unclaimed items stay queued without spending an attempt.
- Short page searches use the default brief's ranking pool when the configured scan allows it. A small result limit can still surface a specific claim among similar summaries. Close matches favor verified evidence that is still applicable.
- Worker receipts report triage and ingestion waiting for all providers as deferred with reason `provider-cooldown`. A request that actually fails still appears as a failure. The queue recognizes retries due within the current second.
- When an objection needs a smaller audit batch, the worker checks that it has room for diagnosis, independent review and adjudication before starting over. Otherwise it saves the smaller batch size for the next turn.
- A group scope review interrupted before any answer can keep validated drafts for separate page reviews. Each retry checks the original evidence and permissions again. Invalid answers and changed inputs still require a new extraction.
- Repeated nonzero Agent exits now trigger the existing process cooldown even when the CLI prints an unfamiliar diagnostic. Configuration load errors no longer copy parser excerpts into request logs.

## [1.0.8](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.8)

- Event compilation can send long repeated passages once in each analysis, proposal and review request, even when the batch contains a single event. Each occurrence keeps its position in the original evidence. Batch limits and independent review stay in effect.

## [1.0.7](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.7)

- After a failed review recovers, the indexer can resume a scope draft with unread segments on its next continuation turn. Retry delays, reserved turns for older work and independent final review are unchanged.
- When a group rejection leaves pages without individual decisions, an idle worker can revisit one overdue page between regular scans. It reuses a matching draft, preserves the objection and limits this recovery to two requests per scan interval.
- If a large page repeatedly exceeds the summary limit, its next eligible review can split the failed packet at a unit boundary. Previously checked packets, complete evidence and the final coherence review stay intact.
- When all configured providers are cooling down, background reviews keep their pending work and scan positions until a provider can run.

## [1.0.6](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.6)

- Full-title lookup keeps a unique provisional or differently scoped page visible after the leading answer. The brief retains its cautions and respects explicit filters.
- Restoring a verified claim keeps its exact citation and the separate passage used to support a scope rule on the same source. Both still pass through validation and review.
- A page with an unresolved finding can still use the existing review turns for unread segments. The oldest eligible task and ordinary scans keep their reserved turns.
- A short diagnostic lets an Agent correct an overlong segment summary when the full feedback would exceed the input budget. The request keeps all evidence and still requires the complete validated response.

## [1.0.5](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.5)

- Scope extraction assigns each page to one outcome. When a reply needs a format correction, the Agent must keep unresolved pages pending and combine all blockers for each page in a single reason.
- A new scope review can check the previous objection against the same page, sources and permissions. Changing the inputs invalidates that context. Correcting a malformed review cannot turn an objection into approval.
- Repeated passages from captured events travel once per request. Each occurrence retains its exact text, offsets and source. An audit or a scope review can examine the whole page in one request when the complete input fits.
- Final reviewers can compare the cited ranges with the segment findings. Older semantic and deep reviews can use the existing hourly recheck when additional text fits or previously separated events can be read together. A local check that adds no evidence uses no model call or hourly slot. A separate final review is still required.
- Background reports include failed scope attempts and preserve the result of a completed group if a later group fails.

## [1.0.4](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.4)

- Health audits use the complete body and cited passages when they fit the configured input limits. Output exhaustion reduces the next batch. A single failed page can no longer hold the ordinary scan in place.
- Reviews can compare exact excerpts from other sources for the same claim. Each cited passage still needs a full check, and segmented pages still need an independent final review. An unchanged empty source stays visible until the page or its evidence changes.
- An independent scope review now returns a decision for every proposed page. Only fully supported pages can be indexed. A malformed or incomplete set of decisions cannot approve any page. Larger pages use the independent review allowance while retaining valid checkpoints.
- Interrupted indexing can resume between regular scans. Repeated failures back off, and an interruption before a review response can reuse a validated draft only while the original inputs still match.
- Repository lookups share one Git probe per checkout within an evidence packet. A timeout gets one longer retry and appears separately from model timeouts.
- Automatic event triage keeps a call for independent review when correcting an overlong reason. Corrections cannot drop a compilation candidate. Outstanding objections prevent automatic approval even when the verdict says `accept`.

## [1.0.3](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.3)

- Reviews with an expired packet retry or one remaining final check can run earlier. The oldest eligible page keeps its turn. A batch that finishes multiple pages can continue the unfinished scan halfway through the usual interval.
- Segment checks identify the exact expected keys and report missing, unexpected and duplicate entries. Repeated failures on the same packet back off. Correcting a response cannot clear an objection.
- An independent reviewer can check a scope draft against the complete original and all citations in one pass when they fit. Larger reviews retain each required slice and the final check. A split citation can include exact passages from the same source on its first visit.
- Background indexing gives resumable drafts a turn alongside requested, overdue and unseen pages. A search for an already indexed page or a page waiting for evidence no longer starts an unrelated scan early.

## [1.0.2](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.2)

- Overdue reviews share turns with ordinary scans. An expired first summary retry can run early, and the oldest eligible page keeps a reserved turn across restarts.
- The dashboard separates ready work, cooldowns and evidence waits. A queue of held findings alone no longer accelerates ordinary scans. Changed citations can wake a review early.
- Background indexing rotates requests, retries and unseen pages. Up to three fresh pages can share extraction and review by default. A rejected group can supply a matching draft for independent review of one page, including the group's objection. Explicit batch limits still apply.
- The Worker checks for new local events again after long reviews, within the existing ingestion budget.

## [1.0.1](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.1)

- A full page title or alias can find a long page even when many short mentions fill the initial results. Scope, expiry, revision and review checks still apply.
- Segment reviews request one concise finding while retaining every unit key. A length correction cannot turn an objection into approval. Repeated overflows on the same packet back off without discarding evidence or completed checks.
- Background applicability indexing alternates priority work with the regular scan. A single disputed page no longer reduces the next group. An idle Worker can review one more page independently within the configured limits. Updated citations wake deferred conflicts.
- Independent reviewers receive the original pages and evidence once, along with the proposed metadata changes. Scheduled receipts count the Agent calls used by indexing.

## [1.0.0](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.0)

- Task briefs and search share scope, action and revision checks. Compact JSON keeps resumable requirements, passage pointers and a trace without repeating the full Markdown answer.
- Flag an entire page or an individual claim with `correct` or the browser. A pending correction warns later readers while the existing review process keeps the published version and its evidence intact.
- Compare source-backed cases, conditions, exceptions and prerequisites. The comparison keeps distinct scopes separate and exposes original passages.
- Recorded queries now distinguish solved, partial, unhelpful, misleading and unknown results. A repeated gap can inform an existing investigation and be checked again after publication.
- Background maintenance rotates old pages alongside frequent questions and prior mistakes. Completed reviews waiting for evidence can resume when cited records change.
- The browser shows learning progress, per-library drafts, correction receipts and practical next steps for empty and manual libraries.
- The self-hosted relay checks grants again on every transfer. Changing collection consent leaves independently stored copies intact.
- Publish stable releases through npm trusted publishing with the exact archive from the successful main CI run.
- Retains automatic and pinned background adapters, inherited TraeX model selection, local-only operation and optional Feishu and Lark collection.

## [0.9.18](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v0.9.18)

- Background compilation can now use a TraeX default that appears under a different ID in its native model catalog. The Worker resolves an exact qualified alias on the same provider and leaves explicit model choices unchanged.
- If TraeX refreshes its catalog while rejecting a thread start, the Worker may retry once with the updated ID. The retry checks permissions again and counts against the original request budget.
- Skill installation records now point to the installed resources so they stay valid after the update package is removed.

## [0.9.17](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v0.9.17)

- Task briefs keep workspace rules and explicit dependencies while filtering out instructions and action aliases from unrelated projects. Component exclusions apply to each selected target.
- A slow Git identity lookup gets one retry. If Git cannot identify a repository, the lookup stops so a project rule cannot silently move into another scope. Workspaces without Git and local repositories without a remote remain supported.
- Agent setup keeps existing Hook positions, disabled handlers and trust decisions. Explicit installs check the user configuration version before trusting newly added Codex or TraeX commands. If a client cannot verify the result, the receipt asks for review.
- Checkout paths can contain spaces. Evidence checks distinguish a literal percent sign from encoded text and match the captured repository label, including non-Latin names.
- Files such as `春季.docx` keep their format. When processing previously unreadable files stored under just an extension, Business Wiki checks the original bytes before retrying extraction. A successful retry can restore image and PDF previews without moving the source.
- Refreshing a portable Skill in a shared or native directory preserves extra files and refuses to overwrite edited managed files. Removing a frontend leaves its separately installed portable Skill intact.
- History retention and event batches now count serialized bytes for multilingual content. A byte limit can be reached sooner. Back up your workspace and preview `business-wiki-oss storage --compact-history` before scheduled maintenance.
- Hooks and the Worker now agree on event IDs for nested metadata with mixed-case keys. Verified retries across supported key orders keep the first event and its feedback. A repeated Stop for an identified turn keeps its original correction priority.
- Prompt Hooks retain milliseconds. Corrections match the latest eligible query in the same physical directory, even when its path has an alias. The event and its feedback are saved together, so an interrupted import can be retried safely.
- Incomplete or contradictory Agent replies trigger validation and retry. An empty response can no longer silently mark a source as processed. Agents can still explicitly report that no change is needed.
- Queue replay reports whether a different provider was tried. A run pinned to Codex or Claude Code now reports its own provider as the first choice.

See the [installation guide](docs/installation.md) and [upgrade and rollback instructions](docs/manual-upgrade.md).

## 0.9.17-rc.6

- Apply workspace rules to the selected task, respect component exclusions, and keep action aliases from unrelated checkouts out of project briefs. Preserve explicit dependencies and broad workspace queries.

## 0.9.17-rc.5

- Accept internal spaces in project components with the original subject ID. Bind citations for localized and legacy root names to the exact captured repository, including labels with literal percent signs.

## 0.9.17-rc.4

- Restore image and PDF preview types when a verified retry succeeds on stored files with extension-only names. Clear obsolete visual checks on text and keep explicitly supplied media types.

## 0.9.17-rc.3

- Preserve the extension when a filename has no ASCII stem. Reopen and export existing extension-only evidence without moving its original bytes. Directory discovery and checksum checks stay in effect.

## 0.9.17-rc.2

- Refreshing a shared or frontend Skill preserves portable ownership and local additions. Native uninstall leaves separately installed portable Skills intact.

## 0.9.17-rc.1

- Event replay now evaluates `fallback_used` against the provider selected for the run. Replays pinned to Codex or Claude Code report their own primary provider correctly.

## [0.9.16](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v0.9.16)

First stable release of the standalone CLI and local web app.

- Install `business-wiki-oss` from npm. Managed installations check the public `latest` channel and support explicit versions, Git revisions and rollback.
- Collect evidence, review knowledge changes and retrieve source-backed answers with the CLI, web UI, MCP or Agent integrations.
- Choose automatic background compilation or pin Codex, Claude Code or TraeX for each library. Feishu and Lark collection and self-hosted federation are optional.
- Use a local checkout for Git installation with npm 10. See the [installation guide](docs/installation.md) and [upgrade guide](docs/manual-upgrade.md).

## 0.9.16-rc.5

- Display each third-party notice as one complete literal block even when it contains Markdown delimiters or relative links.

## 0.9.16-rc.4

- Recognize both SQLite diagnostics for damaged page and source search indexes. Verify counts and integrity after rebuilding. Leave unrelated damage visible for review.
- Produce consistent TAP receipts across Node.js versions and run release checks on Node.js 22.17, 24 and 26.

## 0.9.16-rc.3

- Keep complete guide paths in deep Git checkouts when a brief has unused task space. Report the first failing test names during candidate validation.
- Validate scheduler ownership, preserve local job edits and remove a failed first installation's job files and active registration. Reconcile candidate jobs before restoring a previous version.
- Reject invalid LAN token files, separate sharing and administration request tokens and check the selected workspace on settings writes.
- Enforce URL import size and timeout limits during download, including compressed and chunked responses.

## 0.9.16-rc.2

First standalone review candidate.

- Local evidence capture, reviewed knowledge generations, source-backed task recall and operational diagnostics.
- Distinct CLI, local directories, registry, agent integrations, scheduled jobs and update receipts.
- Native Codex, Claude Code and TraeX compilation, portable Skill, MCP and browser interface. A newly initialized library can be opened directly without registration.
- Feishu and international Lark discovery, four collection streams and individual authorization for shared libraries.
- File and clipboard transfer, controlled federation over directories or HTTPS and a connector SDK.
- Reproducible builds, an offline example, archive verification, transactional update rehearsals and generated third-party notices.

Hosted account and remote-library services are outside this distribution. See [the release procedure](docs/release.md) for the checks required before publication.
