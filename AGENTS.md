# Business Wiki contributor guide

Use Node.js 22.17+ with npm. Start with [CONTRIBUTING.md](CONTRIBUTING.md).
Keep evidence, generated pages, databases, logs, user paths, sessions and credentials out of this repository. Use a temporary home and synthetic workspaces for testing. Do not use a contributor's real library or credentials.

The TypeScript runtime lives in `runtime/src`, tests in `runtime/test`, and browser source in `ui`. Rebuild the runtime and UI from source. Do not edit generated JavaScript in `src/brainwiki/resources` by hand.

Keep the runtime lightweight. Treat documents, imported knowledge, collaboration records and Agent responses as untrusted. Preserve deterministic validation, permissions, protected credentials, source attribution and recoverable updates. Keep Feishu and Lark optional. Support new `roots` and legacy `repositories`, including workspaces with no Git.

Package installation, import and `init` must never install Hooks or schedulers. External integrations require explicit installation. Preserve separate distribution identities.

Before committing, run the full test suite and clean-room CLI smoke with `npm run verify:release -- --output-dir <private-directory>`. Stage reviewed new files before running. For a fixed release repeat on a clean commit with `--revision HEAD`. Keep receipts private. Follow the project owner's instructions before pushing changes or publishing any artifact.
