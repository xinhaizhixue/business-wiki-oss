# Task-context validation

For current source validation, use the repository's portable receipt runner after synchronizing generated assets:

```bash
npm run build
task_output_dir="$(mktemp -d)"
npm run verify:release -- --output-dir "$task_output_dir" --revision HEAD
```

It runs dependency installation, the complete composite verification once, package
byte auditing and clean-room CLI smoke. JSON receipts record actual exits, portable
timings, test counts read from existing TAP output, source and environment
fingerprints, and package hashes. Source/configuration drift or a failed gate
prevents a PASS. Receipts stay outside the distributable repository. Matching
completed gate evidence may be verified and reused; a read-only readiness request
does not request a new execution of these gates.

The release runner asks npm for the pack list, rejects untracked files and
non-regular entries, then stages only the listed bytes in a private temporary
directory. Git's executable flag determines archive modes (0755 or 0644).
The runner checks the final member list, permissions and bytes before using
that archive for the smoke test. It removes the staging directory on success
or error and leaves checkout permissions untouched. Stage new distributable
files with Git before the pre-commit run. Publish the audited tarball only
after verifying the merged revision.

Project filter tests compare a full ID and a unique alias across independent
pages and a dependency. They also cover two repositories with a shared name,
an alias colliding with an exact ID, subproject exclusions, a damaged index,
and a new publication that makes an old alias ambiguous. Browser fixtures
verify keyboard and touch selection, scoped sources and preserved filters.

Compare the task receipt with a complete directory, an older directory
without a required list and a missing directory. Check the ordered entries,
action IDs, ambiguous choices, exclusions, legacy candidates, conflicts,
gaps and context ID. Include a successor to an optional prerequisite and
an action name that only appears on a page outside the dependency chain.
The token regression suite compares the previous index format to the new
scanner, including split identifiers, Han sequences and numeric suffixes.
Compare lexical scoring with the previous first 64 distinct terms on long
mixed-language fields. Test tied ranks, sparse and stale embeddings, a
missing vector table and a suffix that only the semantic query can see.
For a concurrent publication, add a second operation with the same alias
before the read completes. Verify both meanings, the ambiguity warning,
the new generation, and a single recorded query.

Test search by full source title separately from search by page title.
Verify the current claim or applicability citation and observation, even
when the page title shares no terms with the source. Check duplicate titles,
expired records, further reading, invalid scope metadata and both filtered
and unfiltered queries. Browser checks include the narrow detail drawer,
scope evidence, incomplete bindings and focus after closing.

For large applicability drafts, change an unrelated action between two
Worker runs. Check the next segment IDs, retained inconclusive slices,
extraction count and final independent review. Repeat with an old prompt
digest, a changed suggestion list and an invalid digest. Vary the tail of
the page, evidence and plaintext permission, linked summary, repository
identity, budget, instructions and schema individually. Each substantive
change requires fresh extraction. No partial result may publish.

Current regression cases also exercise same-project context noise, precise legacy
leads and prerequisites, readiness versus requested validation, inherited exact
applicability evidence, bounded full Doctor prompts, cursor advancement across
publications, early CLI stdin closure, lossless event triage with independent
review, full event tail coverage, and scope-preserving catalog navigation.

Health repair checks reconstruct both sides of a shared prompt, change a
locator or the order of claims, exhaust review and adjudication separately,
restart between segments, and require the same evidence and scope guards
before publication. Queue tests compare fresh, waiting, deferred and future
records with and without eligible events. They verify ordinary and reserved
turns, refunded attempts, audit order and the generation after publication.

## Reproducing the 0.9 checks

Use a clean checkout and private output directories outside the repository.
After building, run the following optional checks. The browser test needs
Playwright and a matching browser installation. Chromium is the default.
`PW_SOURCE` can point to a separate Playwright installation, keeping it
outside the shipped runtime.

```bash
scratch="$(mktemp -d)"
npm run test:browser -- "$scratch/browser"
BUSINESS_WIKI_OSS_TEST_BROWSER=webkit npm run test:browser -- "$scratch/webkit"
BUSINESS_WIKI_OSS_TEST_BROWSER=firefox npm run test:browser -- "$scratch/firefox"
node scripts/benchmark-retrieval.mjs "$scratch/corpus" src/brainwiki/resources --upgrade --compact > "$scratch/retrieval.jsonl"
node scripts/benchmark-publication.mjs runtime/dist/src src/brainwiki/resources 21000
node scripts/smoke-npm.mjs "$CANDIDATE_TGZ" "$PREVIOUS_TGZ"
```

Run each engine with its own output directory. The checks cover desktop
and touch interactions, focus restoration after delayed responses and
nested navigation, and long text at widths of 320, 390, 768 and 1440 px.
Firefox uses a narrow touch viewport without Playwright mobile emulation.
Report browser startup failures separately from application failures.

Use the same generated corpus for both binaries. Retain failed queries in
the denominator and report the first call, median, P95, full and compact
byte counts. Compare every required page, its source pointers, conflicts
and dependencies as well as topical ranking. Complete the same checks on
private SQLite backups before comparing active installations. Never commit
a private corpus, a query trace or a machine receipt.

`npm run test:prompts` validates the role fixtures locally. The explicit
`--run-traex` option invokes TraeX on synthetic inputs. Keep live model
results separate from deterministic gates. A rollout also needs the running
launcher, actual UI assets, scheduler ownership, provider policy, progress
over a full day and a comparison with equivalent prior activity.

## Regression checklist

Use disposable workspaces and run the full suite with `npm run verify`.
Cover checkout renames, linked worktrees, equal repository names in separate namespaces, and a workspace without Git. Check action aliases, exclusions, dependencies, explicit subject overrides, multi-step queries and ambiguous project selection. A compact brief must keep both pagination cursors and surface gaps when the available budget is too small.

For a separate model run, create a synthetic project with two conflicting release notes. Check each assertion against the original passage and the date on which it took effect. Record adapter and model versions, redacted result counts and failures privately. Never count replay fixtures as a live model assessment.
