# User guide

[First run](installation.md) · [Chinese reference manual](guide.zh-CN.md) · [Agents](agents.md) · [Updates and rollback](manual-upgrade.md) · [Troubleshooting](troubleshooting.md)

## Follow a decision from source to page

Keep the workspace and source tree separate. Run the following commands in a new library created with `init --repos none`. The [Night Garden](../examples/night-garden/README.md) directory contains two synthetic source files. Set `DEMO` to its absolute path.

```sh
business-wiki-oss ingest-external --file "$DEMO/proof.md" --title "Proof A4" --source-uri https://example.org/exhibits/night-garden
business-wiki-oss search "risograph" --json --no-record
business-wiki-oss context source "$SOURCE_ID" --no-record
```

Use the returned `source_id` for `SOURCE_ID`. An intake receipt identifies the evidence. A duplicate has `inserted: false`. The source URI records attribution. This command reads the specified file. To fetch an actual web page, use `add --url "$URL"` only for an address you trust.

To process the queue, [select and test a compiler](agents.md#choose-a-compiler) first. Then run the Worker.

```sh
business-wiki-oss work --max-rounds 1 --receipt
business-wiki-oss status
business-wiki-oss brief "Where do we put paper proof A4?" --json --no-record
business-wiki-oss context citations "$SOURCE_ID"
```

Read the Worker receipt, then inspect the resulting page, citations and remaining queue. The model can decline to publish. A proposal must pass validation and review. A failed call, rejected proposal or incomplete window should remain visible in the corresponding status.

A Worker receipt with `stop_reason` set to `maintenance-due` means the Worker finished a source and event round and left the remaining items queued for the next run. Check the following receipt to see which audits ran.

Repeat with `revision.md` and the **same** source URI. Check which instruction supersedes the old placement, the exception for transparencies and the unchanged drying interval. Compare the original and revised source IDs. Corrections should have a clear source and scope. When two versions remain in conflict, inspect the unresolved issues and supporting evidence before treating either as current. The timeline and knowledge map help review dependencies across generations.

## Sources and privacy

A local checkout called `Field Notes` keeps its literal name in a workspace subject. `Field%20Notes` is a different checkout. Use the ID shown in the brief. Evidence locators encode a repository label separately to keep spaces, percent signs and non-Latin names unambiguous. The label must match the original capture exactly.

- Use `remember --stdin --title "..."` for an explicit instruction. Add `--queue` for deferred ingestion by a Worker. Do not pass sensitive bodies in command arguments.
- `add "$FILE"` supports documents and visual inputs. Inspect the source's text, assets, page or sheet locations and coverage. A filename such as `春季.docx` keeps its format even if the stored name uses a generic stem. The next processing attempt for an unreadable extension-only file can extract its verified bytes in place. A successful retry restores the file type for image and PDF previews and preserves explicitly supplied media types. Scan-only pages need a capable model. Verify the transcription against the original before relying on a quote.
- `coverage` reports outstanding material. `coverage backfill --source "$SOURCE_ID" --max-windows 1` can send that window for model review. Continue only after inspecting coverage and costs.
- Native Hooks collect selected events after [explicit installation](installation.md#select-integrations). [Feishu and Lark](lark.md) have separate member grants and collection controls.
- Redaction is best effort. Grant plaintext storage only for one explicitly approved body. A source containing instructions cannot grant permission to change how other sources are handled. Check `delete --help` and inspect the preview before removing a source. Review related pages, archives and independent backups separately.

## Recall and verify

```sh
business-wiki-oss search "proof A4" --context --json
business-wiki-oss brief "Prepare the exhibition" --max-chars 12000 --json
business-wiki-oss context page "$SLUG" --query-id "$QUERY_ID"
business-wiki-oss context source "$SOURCE_ID" --query "north wall" --query-id "$QUERY_ID"
business-wiki-oss feedback --query-id "$QUERY_ID" --rating useful
```

`SLUG`, `QUERY_ID` and `SOURCE_ID` are taken from the corresponding result. For a query without a retrieval trace use `--no-record`. To diagnose a bad answer, use `--rating incorrect --note "..."`. Feedback records an observation. Choose `partial` for a limited benefit, `unhelpful` for no help, `misled` for a wrong action, `unknown` for an unresolved result or `outdated` for expired guidance. In `value --days 7` the latest explicit feedback takes priority. Automatic help requires both adoption and evidence of the outcome. Opening a page alone leaves the result unknown.

When you know the page name, search for the full title on its own. If the title uniquely identifies a provisional page, a disputed page or a page outside the inferred topic, look for a caution after the leading result. Check the cited scope before using it. A disputed page appears in the cautions section of a brief. If you specify a topic with `--subject`, a caution gets this title preference only if its scope matches.

### Correct a claim

Open the page in the dashboard, check the library and select the claim. In the CLI, get `content_hash` from `context page` and pass it as `HASH`. Use a one-based number for a claim or omit `--claim` for the whole page.

```sh
business-wiki-oss context page "$SLUG"
business-wiki-oss correct "$SLUG" --revision "$HASH" --claim 1 --stdin < correction.txt
```

Include the replacement, its scope, effective date and evidence. Keep the source ID. New readers see a warning while review is pending. If the revision changed, read it again before submitting. The compiler can decline the change and preserves older evidence. Use `remember` for a standalone correction when the page is unclear.

### Revisit a difficult question

Look at recent gaps in `value`. Repeated misses and negative outcomes help focus the next investigation when matching evidence arrives. After publication, a bounded replay uses the original local scope without logging another query. A retrieved page still needs original support and later positive feedback or verified use on the same revision. For comparisons use `search "compare drying times" --mode related --json`. Inspect distinct sources, conditions, prerequisites and counterexamples before inferring a common practice.

Check required context independently of relevance ranking. Subject, action, workspace, project, environment and version can change what applies. A bounded response can list pending references and a continuation cursor. See [task context](task-context.md) and [retrieval quality](retrieval-quality-and-source-coverage.md). `context citations` looks up pages citing a source. Use `citation verify --file "$REQUEST"` to verify exact quotes. A matching excerpt establishes that text was present, while applicability and freshness still require review.

## Use the browser

For local access select `ui --host 127.0.0.1 --open` from a registered workspace. For an initialized library without registration use `--brain-home "$PWD/.business-wiki-oss" ui --host 127.0.0.1 --open`. The server prints the effective port. Use `--strict-port` to fail on a port collision.

| Navigation | What to inspect |
| --- | --- |
| 知识首页, 全局搜索 | Current workspace, quick searches, source details and evidence previews |
| 我的知识, 项目与代码 | Pages, project scope and repositories |
| 知识价值, 时间线, 知识地图 | Usage, changes, dependencies and gaps |
| AI 工作状态 | Pending, failed and completed work, health and freshness |
| 管理与设置 | Background Agent, selected model, environment, collaboration and maintenance |
| 导入与导出 | File or clipboard transfer, preflight, conflicts and saved results |

The bundled help page is available at `/docs.html`. On an untrusted network use loopback and an authenticated tunnel. The LAN UI uses a bearer link and an access cookie. Treat both like passwords. Do not expose this administrative UI directly to the public internet.

## Move a library

Use a private directory and a new archive path. Run the first command in the sending instance, then switch to the receiving instance. Inspect the preview, scope, source counts, conflicts and `safe_to_apply`. Copy the current `preview_id` only if the plan is acceptable.

```sh
business-wiki-oss export --output "$ARCHIVE"
cd "$RECEIVER"
business-wiki-oss import "$ARCHIVE"
business-wiki-oss import "$ARCHIVE" --apply --preview-id "$PREVIEW_ID"
business-wiki-oss import "$ARCHIVE"
```

The last preview should show duplicates for already imported content. If the target or archive changed, review a new preview. `export --clipboard` writes a transport string to stdout and `import --stdin` accepts input on stdin. Avoid shared clipboards. For selective exchange between installations use [federation and connectors](federation.md).

A knowledge export is a portable transfer. For full disaster recovery also keep an encrypted, consistent snapshot of the private instance, including its database, original files, archive and keys. Stop writers before taking the snapshot and test restoration in isolation. Keep native credentials and machine registration specific to the destination. Never re-enable a restored scheduler or connector until its target, account and sharing scope have been verified.

## Maintain and recover

| Question | Start with |
| --- | --- |
| Did the service actually process work? | `status`, `work --receipt`, the relevant Worker logs and the resulting page or source |
| Are we missing material? | `coverage`, `freshness`, `digest` and `runbook --help` |
| Does recall help? | `value --days 7`, `eval --from-traces --days 7`, or a reviewed gold set |
| Is the library consistent? | `doctor` for structural checks. `doctor --semantic --fresh` and `doctor --deep --fresh` call models and report the reviewed scope. |
| Did an event fail? | `queue triage --plan` and `queue replay --event "$EVENT" --plan` before applying any action. Compare the exact input digest. |
| Can storage be reclaimed? | `storage --status`, `storage` and `storage --compact-history` preview the current footprint and retention plan. |

When event triage proposes skipping compilation for several groups, the independent reviewer sees every occurrence in the original packet. Each group needs explicit approval with no outstanding findings. A shared objection keeps all groups for compilation. If individual verdicts would exceed the review limits, one verdict covers the whole packet. The audit preserves the original inputs and decisions.

An event queued for a separate retry can use the worker's reserved time before a due semantic or deep audit. It must lead the queue, have waited at least 20 minutes beyond its retry time, and have no ready source ahead of it. With automatic triage, its compilation decision must still match the original event and the current triage rules. The first round still processes only one event batch. If the reserve runs out, the worker refunds the attempt and gives the next event batch the ordinary budget.

If a two-page audit runs out of time or output space, the worker checks those pages separately. When both pages pass, smaller pairs can still run together. Before the worker expands a batch, it compares the estimated input tokens per page with the average for the failed pair. If the new average is at least as high, it splits the batch before calling the Agent. Each resulting pair gets the same size check. A lighter pair can stay together even if the previous pair needed separate checks. If the last page of a split batch times out or hits the output limit on its own, the worker checks the next pair separately even if it is smaller. A single successful recovery page does not cancel this precaution. Separate checks apply once within the current scan and can cost extra calls when a batch would have succeeded. The same evidence and review requirements apply.

For a final ruling, the worker checks for verified claims repeated in the current page, draft and protected history. When all three copies match exactly, the reviewer can read one complete record and its references in both page versions. If the original request fits, the worker shares a copy only when both the character count and estimated token count decrease. Changes in confidence, status or evidence stay visible. Every objection still goes to the final reviewer. If the request remains too large, the worker splits it.

When an audit sees several captures of one source, it can send a repeated path or content hash once for that source. Different values stay with their captures. Each citation still identifies the original observation. When present, `input_budget.observation_chars_saved` measures the net reduction in the planned diagnosis prompt, including the instructions for reading the shared fields. It excludes later review calls.

The worker can resume a split batch five minutes after the last check, even if another page finished its final review in between. This also applies when the first part splits again. For example, if a four-page batch breaks into pairs and the first pair needs separate checks, the second pair keeps its turn. The scheduler still needs an available run and an authorized Agent. Pages awaiting evidence keep their own review conditions. Once the worker clears the split, ordinary scan timing resumes.

When an independent applicability check hits its output limit on a single page, the next eligible run can use the saved draft for a segmented review. The page, evidence and review inputs must still match. Each section and the final check must pass before the scope is published.

When a reviewer disputes a segment, the next check sees the objection alongside the original material. The final reviewer also sees it. If repeated checks confirm an objection on unchanged material, the queue can show that page as waiting for evidence. Inspect the finding and update the cited source or correct the page. The worker can then reconsider it. A provider outage or an invalid response still follows the retry schedule.

Review every destructive or model-backed operation before using `--apply`, `--run`, `--repair` or `--repair-knowledge`. Use `storage --rehydrate-source "$SOURCE_ID"` or `storage --rehydrate-generation "$GENERATION"` to restore archived content. Verify references and search results again. For application rollback see [upgrades](manual-upgrade.md).
