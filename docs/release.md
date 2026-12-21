# Preparing a release

A build, a locally validated package, a public release and an installation on a user's machine are separate outcomes. The workflow in this repository validates pull requests and commits. It has read-only repository permissions and does not publish packages or attach artifacts.

## Before building

1. Confirm the project name, public repository owner, npm publisher and package name. Verify the trusted repository URL, package access and private security contact. Check the code and asset distribution rights, license text, individual attributions and third-party notices.
2. Review `runtime/src/distribution.ts` and `runtime/src/release-channel.ts`. An unconfirmed channel needs an explicitly trusted registry or Git source for updates. Only after ownership is established, set the trusted URL, tag and confirmation flag. Set repository, homepage and issue metadata in the package manifest for the confirmed repository. Check launchers, environment variables, documentation and isolation tests if the identity changes.
3. Synchronize the root, runtime and UI versions, both lockfiles and `runtime/src/version.ts`. Choose the release tag explicitly. A candidate uses `next`. Review the release notes. Use a new package version for any changed artifact.
4. Audit dependency origins and licenses. Rebuild with Node.js 22.17 and npm 10.9.2 for cross-platform comparisons. Edit source files, rebuild, run `npm run notices` and inspect all resulting changes. Verify the embedded PDFium digest against its documented origin before updating it.
5. Use only synthetic data, temporary workspaces and isolated accounts. Check source, all Git refs intended for release, metadata, generated assets, documentation and the actual archive for private information. Do not put private receipts into the distributed tree.

## Verify a fixed revision

Run the full pre-commit check described in [Contributing](../CONTRIBUTING.md). Repeat on a clean revision on macOS and Linux. Use a fresh private output directory for each run.

```sh
OUT="$(mktemp -d)"
npm run verify:release -- --revision HEAD --output-dir "$OUT" --step-timeout-seconds 1200
npm run check
git status --porcelain
ARCHIVE="$(find "$OUT" -maxdepth 1 -type f -name '*.tgz' -print)"
test -f "$ARCHIVE"
tar -tzf "$ARCHIVE"
mkdir "$OUT/expanded"
tar -xzf "$ARCHIVE" -C "$OUT/expanded"
node "$OUT/expanded/package/examples/night-garden/run.mjs"
node scripts/rehearse-federation.mjs --tarball "$ARCHIVE"
npx --no-install playwright install chromium
npm run test:browser -- "$OUT/browser"
gitleaks git . --redact=100 --ignore-gitleaks-allow --log-opts="--all --full-history"
gitleaks dir "$OUT/expanded" --redact=100 --ignore-gitleaks-allow
```

Inspect `validation.json` and each stage exit. Require a clean tree, a complete test run with zero failures, skips or cancellations, correct file modes, matching archive bytes, package SHA-256, npm integrity and a successful clean installation. Compare archives across systems and investigate any difference.

For two real release versions, set `PREVIOUS_TARBALL` to the prior verified archive. For a first rehearsal of RC 2 or later the script can instead build a separate, lower-numbered fixture from the same source. Record which path you used.

```sh
node scripts/rehearse-upgrades.mjs "$ARCHIVE" --with-git --previous "$PREVIOUS_TARBALL"
```

Check the browser, all enabled adapters, explicit capture, managed and manual scheduling, federation, distribution isolation, interrupted update recovery, data retention and uninstall. Test user authorization, revocation, pagination and multi-member isolation on approved external Feishu and Lark test tenants. Report native clients with simulated upstream services separately from live model or tenant acceptance. Keep incomplete scenarios visible in the release decision.

## Publication by an authorized maintainer

Only continue after review and separate approval to publish. Rebuild and rerun the fixed-revision checks after any metadata, identity, license, source or channel change. Record the approved commit and archive digest together. Use that exact archive for registry publication. Do not run a second pack from a mutable directory.

```sh
# Local preview of the already audited tarball
npm publish "$ARCHIVE" --dry-run --ignore-scripts --access public --tag next --registry https://registry.npmjs.org/
```

For an approved public candidate, use the authorized npm publishing identity and the same arguments without `--dry-run`. Tag the reviewed Git commit and link its release notes to the matching package and checksums. Publish no private test logs, account data or raw installation receipts. A stable release requires an explicit stable tag decision.

Read back the remote revision, package owner, tag, version, integrity and file list. Download the public package into a fresh directory, compare its digest, install in a clean account and rerun the user workflow and update check. Record the actual version reported by the owned launcher. If the release is faulty, stop promotion, preserve evidence, notify affected users through the agreed channel and follow the [recovery procedure](manual-upgrade.md).
