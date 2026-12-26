# Preparing a release

A build, a locally validated package, a public release and an installation on a user's machine are separate outcomes. `verify.yml` runs with read-only repository permissions. On a push to `main` the Linux Node 22.17 job saves only the checked npm archive for seven days. A separate `publish.yml` job can publish that archive after the entire verification run succeeds.

## Before building

1. Confirm the project name, public repository owner, npm publisher and package name. Verify the trusted repository URL, package access and private security contact. Check the code and asset distribution rights, license text, individual attributions and third-party notices.
2. Review `runtime/src/distribution.ts` and `runtime/src/release-channel.ts`. An unconfirmed channel needs an explicitly trusted registry or Git source for updates. Only after ownership is established, set the trusted URL, tag and confirmation flag. Set repository, homepage and issue metadata in the package manifest for the confirmed repository. Check launchers, environment variables, documentation and isolation tests if the identity changes.
3. Synchronize the root, runtime and UI versions, both lockfiles and `runtime/src/version.ts`. Choose the release tag explicitly. Use `latest` for a stable version and `next` for a public prerelease. Match the manifest and the runtime release channel. Review the release notes. Use a new package version for any changed artifact.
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

For the release rehearsal, set `PREVIOUS_TARBALL` to the previous verified archive. The CI workflow also exercises the upgrade path using a synthetic earlier version built from the same source. Record which pair you used in each run.

```sh
node scripts/rehearse-upgrades.mjs "$ARCHIVE" --with-git --previous "$PREVIOUS_TARBALL"
```

Check the browser, all enabled adapters, explicit capture, managed and manual scheduling, federation, distribution isolation, interrupted update recovery, data retention and uninstall. Test user authorization, revocation, pagination and multi-member isolation on approved external Feishu and Lark test tenants. Report native clients with simulated upstream services separately from live model or tenant acceptance. Keep incomplete scenarios visible in the release decision.

## Publication by an authorized maintainer

Only continue after review and separate approval to publish. Rebuild and rerun the fixed-revision checks after any metadata, identity, license, source or channel change. Record the approved commit and archive digest together. Use that exact archive for registry publication. Do not run a second pack from a mutable directory.

### Trusted publishing for stable releases

The repository uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) on a GitHub-hosted runner. Restrict the `npm-production` deployment environment to **branch** `main` only. Configure the npm package with GitHub Actions, owner `xinhaizhixue`, repository `business-wiki-oss`, workflow `publish.yml` and environment `npm-production`. Grant npm publish only. The job sets `latest` during publication and needs no standalone dist-tag permission, long-lived token, local npm login or per-release environment reviewer. Set up a new npm connection just before the first real publication.

Confirm the remote `main` SHA and the successful **push** run of `verify.yml`. Compare its `verified-package` artifact byte for byte with your independent archive. Run the preview first. Replace `RUN` with that run's numeric ID.

```sh
REGISTRY=https://registry.npmjs.org/
VERSION="$(node -p "require('./package.json').version")"
SHA="$(shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)"
gh run download "$RUN" --name verified-package --dir "$OUT/ci"
cmp "$ARCHIVE" "$OUT/ci/$(basename "$ARCHIVE")"
gh workflow run publish.yml --ref main -f verify_run="$RUN" -f version="$VERSION" -f sha256="$SHA" -F publish=false
```

Review the successful preview, check that the connection is active and use the same inputs to publish. Each run checks the repository, workflow, revision, digest, manifest and registry version. The job with OIDC permission does not check out the repository or execute npm lifecycle scripts.

```sh
gh workflow run publish.yml --ref main -f verify_run="$RUN" -f version="$VERSION" -f sha256="$SHA" -F publish=true
```

If registry confirmation times out, check the exact version and wait for metadata propagation before considering another attempt. Never overwrite a release. The workflow accepts stable versions only.

Use an exact version to query the registry and verify the returned archive before creating the GitHub Release.

```sh
VERSION="$(node -p "require('./package.json').version")"
npm view "business-wiki-oss@$VERSION" version maintainers dist.integrity dist.tarball --registry "$REGISTRY"
npm dist-tag ls business-wiki-oss --registry "$REGISTRY"
mkdir "$OUT/download"
npm pack "business-wiki-oss@$VERSION" --ignore-scripts --registry "$REGISTRY" --pack-destination "$OUT/download"
cmp "$ARCHIVE" "$OUT/download/$(basename "$ARCHIVE")"
```

Tag the verified commit as `v<VERSION>`. Attach the same npm tarball and a SHA-256 checksum file using only asset basenames. Link to the package and the installation and upgrade guides. Mark preview versions as prereleases. Do not publish private test logs, account data or raw installation receipts.

Read back the remote revision, package owner, tag, version, integrity and file list. Download the public package into a fresh directory, compare its digest, install in a clean account and rerun the user workflow and update check. Record the actual version reported by the owned launcher. If the release is faulty, stop promotion, preserve evidence, notify affected users through the agreed channel and follow the [recovery procedure](manual-upgrade.md).
