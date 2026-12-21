# Upgrades and recovery

Business Wiki uses a machine launcher and a private registry of active workspaces.
An update acts on every registered, active workspace in **this distribution**. A
package install alone does not register a workspace or change its integrations.

## Choose a trusted source

The review candidate has a provisional package name. It will not install a
package from an unconfirmed default channel. Use the reviewed tarball for first
installation, an explicitly trusted registry for transactional npm updates, or
the Git source below. Never install an unrelated package with the same name.

```sh
npm install -g --ignore-scripts "$VERIFIED_TARBALL"
business-wiki-oss version
business-wiki-oss instances

export BUSINESS_WIKI_OSS_NPM_REGISTRY="$TRUSTED_REGISTRY_URL"
business-wiki-oss update --check
business-wiki-oss update
```

You can supply `--registry "$TRUSTED_REGISTRY_URL"` on a single command.
Use HTTPS, or HTTP on loopback for a local registry. Keep credentials in the
native npm configuration. Credentials, query parameters and fragments are
rejected in registry URLs.

After the package and repository owners confirm the channel, maintainers set
the package identity, registry, dist-tag and Git URL in
`runtime/src/distribution.ts` and `runtime/src/release-channel.ts`, keep the
manifest, locks and launchers consistent, then rebuild and validate the exact
release. The configured public registry is `https://registry.npmjs.org`. The
candidate follows `next`. A stable release should follow its published stable
tag. With a confirmed default, the same commands work without an override.

### Version checks and explicit selection

The terminal and Web UI share a daily metadata check for the selected npm
channel. The check does not send Wiki content or install a release. While
offline, a previously successful result expires after seven days. A registry
change invalidates results from the previous registry.

```sh
# Disable background notices. Explicit checks still work.
export BUSINESS_WIKI_OSS_UPDATE_NOTIFY=0
business-wiki-oss update --check
business-wiki-oss update --check --package-version "$VERSION"
business-wiki-oss update --package-version "$VERSION" --keep-update-history
unset BUSINESS_WIKI_OSS_UPDATE_NOTIFY
```

A selector is an exact version or a dist-tag. A default update refuses a
downgrade. Select an older release explicitly only after reviewing data
compatibility. When possible use the matching rollback snapshot.

Prebuilt npm updates use a private staging directory. npm verifies the
download against the registry metadata with lifecycle scripts disabled.
Business Wiki checks the package name, selected version, SHA-512 integrity,
distribution marker, bundle SHA-256 and the runtime's own version response.
These checks catch mismatches. **They cannot establish the publisher's identity
if the registry or the upstream source itself is untrusted.**

### Git installation and updates

Choose a trusted Git repository and preferably pin the full commit ID. The
release tree must include the matching generated runtime and UI for a direct
npm install.

```sh
npm install -g --install-links=true --ignore-scripts "git+https://${REPO_HOST_AND_PATH}.git#${REVISION}"
business-wiki-oss update --check --remote "$TRUSTED_GIT_URL" --revision "$REVISION"
business-wiki-oss update --remote "$TRUSTED_GIT_URL" --revision "$REVISION"
```

For example, `REPO_HOST_AND_PATH` has the form
`git.example.org/maintainer/project`, without the protocol or final `.git`.
The Git updater also accepts SSH, a local file URL and an absolute checkout
path. Git authentication uses the user's normal Git configuration.

A Git update checks out a temporary tree, verifies the distribution name,
installs locked dependencies with lifecycle scripts disabled, checks types,
builds, runs the runtime tests and verifies the actual bundle. The build and
tests **execute code** from that revision. Inspect the source before trusting it.
Set `BUSINESS_WIKI_OSS_UPDATE_REMOTE` to use Git repeatedly. The default
revision for an explicit Git source is `main`. Unset that variable before
choosing npm. Git and npm selectors cannot be combined. With no confirmed Git
URL, `--revision` requires an explicit source.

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
if a newer global package was installed separately.

```sh
business-wiki-oss version
business-wiki-oss instances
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
