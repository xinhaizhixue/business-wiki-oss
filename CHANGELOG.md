# Changelog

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
