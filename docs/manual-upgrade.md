# Upgrades and recovery

## Before upgrading

Use the [upgrade steps](#upgrade-to-a-specific-release) to update a registered installation. Keep queued events, saved reviews and the current audit cursor in place. If a previous audit split a batch, the next eligible worker run can pick up the remaining pages without a manual replay.

After an update, check the active workspace with `business-wiki-oss agent`. TraeX can match a default alias to a unique ID in the same provider’s local catalog. If the alias is missing or ambiguous, check the native model list before retrying.

**Upgrading from 0.9.16 or earlier.** Back up each library and pause scheduled maintenance. Starting in 0.9.17, history and event batches measure the bytes of the serialized payload. Libraries with non-ASCII text may reach a byte limit sooner. In the upgraded workspace, run `business-wiki-oss storage --compact-history` without `--apply`. Review the retained and pruned counts before restarting maintenance. Adjust both `storage.generation_history_limit` and `storage.generation_history_max_bytes` if the preview would shorten a required rollback window. Each retained generation counts its logical page payload, including shared objects. The on-disk database can be smaller.

A software rollback cannot recreate history that has already been compacted. Keep your backup until you have verified the retained revisions.

Business Wiki uses a machine launcher and a private registry of active workspaces.
An update acts on every registered, active workspace in **this distribution**. A
package install alone does not register a workspace or change its integrations.

## Choose the right update path

Run `business-wiki-oss instances` to see which libraries are registered. The global npm package and the managed runtime have distinct upgrade paths.

### Local use without registration

If you only ran `init` and the list is empty, reinstall [business-wiki-oss](https://www.npmjs.com/package/business-wiki-oss) using your original npm prefix. There is no need to recreate your library.

```sh
npm install -g --ignore-scripts business-wiki-oss@latest --registry=https://registry.npmjs.org
business-wiki-oss version
```

To return to a previous CLI version, reinstall that exact compatible package version. The managed rollback command restores a transaction snapshot, so it cannot undo a standalone npm install. Before a downgrade, check data compatibility and keep a consistent backup.

### Registered installations

For a stable installation, the default source is `business-wiki-oss@latest` at `https://registry.npmjs.org`. Check the active workspaces and the available release first.

```sh
business-wiki-oss instances
business-wiki-oss update --check
```

When ready, run `business-wiki-oss update` **once for the machine account**. This refreshes the managed launcher, resources and owned integrations for all active instances. It leaves the npm prefix intact. Check the launcher version and each library's [status](#transaction-and-verification). Restart any UI you launched separately.

For a trusted mirror, pass `--registry "$TRUSTED_REGISTRY_URL"` to both commands that query or install the release, or set `BUSINESS_WIKI_OSS_NPM_REGISTRY`. Use HTTPS, or HTTP on loopback for a local registry. Keep credentials in the native npm configuration. Credentials, query parameters and fragments are rejected in registry URLs.

### Upgrade to a specific release

Upgrading from 1.0.25 to 1.0.26 needs no migration or manual replay. Existing pages, sources and saved audit positions remain in place. The worker uses the saved input size of a failed pair to check the next larger audit batch. Keep existing review holds and retry times in place.

Repeated login failures on a pinned Agent share the queue's default backoff across roles, up to an hour. After signing in again, you can wait for the next attempt or run `business-wiki-oss probe-models` to check the login. This command sends real model requests. It respects custom cooldowns. If a model keeps returning invalid answers for one record, check the retry time. Once the worker uses the configured correction attempts, it counts one failure for the record. At the attempt limit the worker sets that record aside and rechecks it later. An unavailable pinned client still leaves work queued without spending an attempt.

Keep a consistent backup and review every active registration before updating. If you have a portable Skill in a shared or frontend directory, save any changes to managed files separately. The updater preserves extra files but refuses to replace edited managed files.

```sh
business-wiki-oss instances
business-wiki-oss update --check --package-version 1.0.26
```

After reviewing the source and version, run the update once, then check each registered workspace.

```sh
business-wiki-oss update --package-version 1.0.26
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" status
```

Check a familiar task brief in the selected project. It should still include workspace rules and dependencies. For a source with a previous extraction error, inspect the original bytes and the [coverage guidance](guide.md#sources-and-privacy) before scheduling a retry.

### From a release candidate

Earlier standalone builds such as `0.9.16-rc.5` used the `next` tag and had no default registry. For **registered** instances of `business-wiki-oss`, select the stable release explicitly. Unset `BUSINESS_WIKI_OSS_UPDATE_REMOTE` in this shell first if you previously configured Git updates.

```sh
business-wiki-oss instances
business-wiki-oss update --check --registry https://registry.npmjs.org --package-version 1.0.26
```

Confirm the returned package, version and registry before running the transaction.

```sh
business-wiki-oss update --registry https://registry.npmjs.org --package-version 1.0.26
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version
```

An unregistered candidate can follow the [standalone npm path](#local-use-without-registration). These instructions apply only to the same distribution. To move knowledge between different distributions, first review the [transfer and backup options](guide.md#move-a-library).

### Version checks and explicit selection

The terminal and Web UI share a daily metadata check for the selected npm
channel. The check does not send Wiki content or install a release. While
offline, a previously successful result expires after seven days. A registry
change invalidates results from the previous registry.

```sh
# Disable background notices. Explicit checks still work.
export BUSINESS_WIKI_OSS_UPDATE_NOTIFY=0
business-wiki-oss update --check
VERSION=1.0.26
business-wiki-oss update --check --package-version "$VERSION"
unset BUSINESS_WIKI_OSS_UPDATE_NOTIFY
```

After inspecting the result, use `business-wiki-oss update --package-version "$VERSION" --keep-update-history` to apply that release and keep older snapshots. A selector is an exact version or a dist-tag. A default update refuses a
downgrade. Select an older release explicitly only after reviewing data
compatibility. When possible use the matching rollback snapshot.

Prebuilt npm updates use a private staging directory. npm verifies the
download against the registry metadata with lifecycle scripts disabled.
Business Wiki checks the package name, selected version, SHA-512 integrity,
distribution marker, bundle SHA-256 and the runtime's own version response.
These checks catch mismatches. **They cannot establish the publisher's identity
if the registry or the upstream source itself is untrusted.**

### Git installation and updates

The [official release tree](https://github.com/xinhaizhixue/business-wiki-oss/tree/v1.0.26) includes the generated runtime and UI. With npm 10.9.2, a global install from a GitHub URL can fail during Git dependency preparation with `ENOTEMPTY`, even in an empty prefix. Clone the release, compare the commit with the [release record](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.26) and install the checked-out files locally.

```sh
git clone --branch v1.0.26 --single-branch https://github.com/xinhaizhixue/business-wiki-oss.git
cd business-wiki-oss
git rev-parse HEAD
npm install -g --install-links=true --ignore-scripts --offline .
business-wiki-oss version
```

`--install-links=true` copies the package into the npm prefix so the installed command can run after the checkout moves. The install step can run offline. With npm 11.21.3, you can also install directly from GitHub.

```sh
npm install -g --install-links=true --ignore-scripts "git+https://github.com/xinhaizhixue/business-wiki-oss.git#v1.0.26"
```

For **managed Git updates**, use the following check. For a stronger pin, replace the tag with a reviewed full commit ID.

```sh
REMOTE=https://github.com/xinhaizhixue/business-wiki-oss.git
REVISION=v1.0.26
business-wiki-oss update --check --remote "$REMOTE" --revision "$REVISION"
```

Compare `candidate_commit` with the trusted commit. The update flag compares version strings, so two different commits can show the same version. To apply the checked commit, set `REVISION` to that full ID and run `business-wiki-oss update --remote "$REMOTE" --revision "$REVISION"`.

A Git update checks out a temporary tree, verifies the distribution name, installs locked dependencies with lifecycle scripts disabled, checks types, builds, runs the runtime tests and verifies the actual bundle. The build and tests **execute code** from that revision. Inspect the source before trusting it.

The updater also accepts SSH, a local file URL and an absolute checkout path. Git uses your normal authentication. Set `BUSINESS_WIKI_OSS_UPDATE_REMOTE` to use Git repeatedly. An explicit Git source defaults to `main`. For this stable version, `--revision` alone selects the official Git repository unless you set a remote override. Unset the Git override before choosing npm. Git and npm selectors cannot be combined.

## Transaction and verification

Software validation precedes the update intent. Running workers yield, claimed
work returns to the queue and the coordinator waits for the worker and Lark
collector leases. The updater records a rollback snapshot, refreshes the
launcher, resources and each owned integration, then checks structural health
and the actual managed launcher for each workspace. A manual scheduler stays
manual. Existing settings and Agent choices are retained.

To pin the background adapter of one active instance during the transaction,
select its exact home. Other registered workspaces keep their own provider.

```sh
business-wiki-oss --brain-home "$WIKI_HOME" update --pin-provider traex --keep-update-history
business-wiki-oss --brain-home "$WIKI_HOME" agent
business-wiki-oss --brain-home "$WIKI_HOME" status
```

The pin is recorded under the worker lease before the snapshot and survives
rollback. A previously registered frontend that is currently unavailable is
reported in `installation.manifest.deferred_frontends` and
`installation.frontend_status.unavailable`. The updater does not install it
or recreate its missing settings. When it returns, `refresh_required` marks
the need for an explicit install with the intended frontend list and scheduler
mode. An initial install still rejects missing requested tools.

Restart a separately launched Web UI after an update. Check its actual process,
port and version. Compare the npm command with the managed command, especially
if a newer global package was installed separately. The npm entry point can select a newer, verified managed runtime. After rollback, a newer npm package may still run its own bundled version. Check both entry points.

```sh
business-wiki-oss version
business-wiki-oss instances
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" status
business-wiki-oss doctor
business-wiki-oss collect-lark --health  # when Lark collection is configured
```

## Interrupted updates and rollback

```sh
business-wiki-oss update --rollback
```

An ordinary installation error attempts immediate restoration. A power loss
or terminated coordinator can leave an active journal in
`~/.config/business-wiki-oss/update/`. With a pending journal, rollback
recovers only that transaction. Before installation it restores interrupted
scheduling and claimed work. After installation begins it restores the
matching snapshot. New updates and cleanup refuse to overwrite a pending
transaction. If the managed command is damaged, invoke the same verified npm
package from a separate prefix and use its `update --rollback` command.

Without a pending journal, rollback selects the latest completed update that
has not already been rolled back. It validates distribution ownership, active
registrations and snapshot paths first. It restores the managed runtime and
private settings. Host files that were unchanged by the update keep subsequent
edits. If the update and the user both changed one integration, preserve the
new edits and reconcile the conflict before retrying. Do not edit
`active.json`, copy a snapshot from another machine or partially replace
runtime files.

For additive-compatible upgrades, rollback preserves the live database,
including newer evidence. The optional SQLite checkpoint includes committed
WAL frames. A large compatible database may use the live database without an
extra copy. Incompatible releases can require restoring the older database.
Back up newer evidence before reverting such a change. A rollback snapshot
does not replace a separate backup.

Three completed snapshots are retained by default. `--keep-update-history`
suppresses rotation for one transaction. Inspect cleanup before applying it.

```sh
business-wiki-oss update --prune-history --keep 2
business-wiki-oss update --prune-history --keep 2 --apply
```

## Repair a damaged global npm entry

Check `node -v` and `npm prefix -g` in the shell that produced the error.
Global prefixes may differ between Node installations. For an ordinary
missing command, reinstall the verified tarball. A trusted local checkout
can also be installed with `npm install -g --install-links=true --ignore-scripts .`
after building and verifying it.

An older Git install can leave a dangling package link that causes
`ENOTDIR` during npm's rename step. Preview the repair from a trusted checkout.

```sh
node scripts/repair-global-install.mjs
# Review the exact prefix and removals. Continue only when safe_to_apply is true.
node scripts/repair-global-install.mjs --apply
npm install -g --ignore-scripts "$VERIFIED_TARBALL"
```

The repair removes only a dangling package symlink and its exact matching
command link. Real directories, unrelated commands and unsafe parent links
remain untouched. Never use destructive Git cleanup to repair global npm.

If workspace integrations need refreshing, inspect `status` first. Reapply
the recorded frontends, portable Skill, Desktop option and scheduler mode. A
CLI-only, manually scheduled example is shown below.

```sh
business-wiki-oss install --manual-scheduler --frontends none
```

## Reproduce the upgrade rehearsal

Run from a clean checkout with Node.js 22.17+, npm, Git and `script`
(the pseudo-terminal utility supplied by macOS or Linux util-linux).
Use only reviewed local artifacts.

```sh
node scripts/rehearse-upgrades.mjs "$CANDIDATE_TARBALL" --previous "$PREVIOUS_TARBALL" --with-git
```

For an RC numbered 2 or later, omitting `--previous` builds a complete earlier
RC from the same source with its own version and bundle. That fixture tests
release transitions and does not establish compatibility with every historical
version. The harness creates a temporary home, two workspaces, an npm prefix
and a loopback package registry. It checks daily notices, wrong and damaged
packages, an offline registry, a failed second install, actual process
interruption, recovery, rollback and retained evidence. The optional Git
stage installs and updates from the current clean local commit, including the
candidate's tests. Dependency installation uses the public npm registry.
Progress goes to stderr and the JSON receipt goes to stdout.
