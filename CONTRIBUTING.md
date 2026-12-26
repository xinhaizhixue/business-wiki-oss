# Contributing to Business Wiki

Use a new branch and a disposable workspace. Describe the user-visible behavior, expected result, affected data and a reproduction with synthetic inputs. For security reports use the [private reporting process](SECURITY.md).

## Develop locally

Install Git, Node.js 22.17+ and npm on macOS or Linux. Start at the repository root.

```sh
npm ci --ignore-scripts
npm run check
npm run build
npm run demo
npm test
```

- `runtime/src` contains the TypeScript implementation. Add deterministic regression coverage under `runtime/test`. Tests should cover the failure as well as recovery and preserve existing assertions.
- Edit browser source under `ui`. Vite rebuilds the assets in `src/brainwiki/resources/ui`. The runtime bundle is generated under `src/brainwiki/resources/runtime-ts`. Keep the generated files synchronized.
- Default configuration, prompts, schemas, automation templates and the portable Skill in `src/brainwiki/resources` are part of the product. Verify changes against copied workspace resources.
- Preserve native login, provider choice, explicit integration installation, safe previews, write confirmations, rollback, legacy configurations and support for workspaces without Git.
- Keep fixtures fictional. Do not include personal identifiers, account grants, generated Wiki material, home paths, npm configuration, private services, screenshots containing real data or model transcripts.
- For dependency changes inspect the public lockfiles and the bundle input graph. Review upstream license changes before `npm run notices`. Never approve new license terms solely because a generator succeeds.

## Check the actual package

Stage reviewed changes, including newly generated files, before the release check. Keep the output outside the repository. Use a clean scratch account or isolated HOME with no live integrations.

```sh
OUT="$(mktemp -d)"
npm run verify:release -- --output-dir "$OUT"
node scripts/rehearse-federation.mjs --tarball "$OUT"/*.tgz
```

The receipt must show a complete test run, matching generated assets, the audited archive, a clean install and CLI smoke. Run the same check with `--revision HEAD` and a fresh output directory on the clean commit. For UI changes install the Playwright browser with `npx playwright install chromium` and run `npm run test:browser -- "$OUT/browser"`. To use a preinstalled Chromium or Chrome executable, set `PW_EXECUTABLE` to its absolute path.

For retrieval changes compare the same question, scope and required prerequisites through CLI, MCP and the browser. Keep held-out questions separate. Verify that a read-only replay adds no trace. Exercise stale corrections, unverified outcomes and provider recovery in disposable workspaces. See [the release checklist](docs/release.md) for the main-only trusted publishing workflow.

Include test counts, platform, version, artifact digest, untested scenarios and relevant screenshots from synthetic fixtures in the review. Distinguish native CLI verification, simulated services and live account tests. Never publish artifacts or reports from a contributor test. See [the release checklist](docs/release.md).
