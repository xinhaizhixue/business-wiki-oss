# Security and privacy

## Report a problem privately

Use the repository's **Security → Report a vulnerability** form when private reporting is enabled, or the maintainer's verified private contact. If neither is available, ask for a private contact without posting sensitive details. Include the affected version, operating system, installation method, expected boundary and a minimal synthetic reproduction. Do not attach real libraries, logs, session files, account records, invitation URLs, access tokens or dumps. Report exposed credentials to their issuer and revoke them promptly.

When practical, reproduce problems on the [latest stable release](https://github.com/xinhaizhixue/business-wiki-oss/releases/latest) in a disposable workspace. Do not test against someone else's accounts, network or data.

## Understand the boundaries

| Operation | Data and trust boundary |
| --- | --- |
| Initialization and local recall | Workspace state, evidence, indexes and history live under `.business-wiki-oss`. Registered instance metadata, launchers, update history and UI secrets can also live in `~/.config/business-wiki-oss`. Queries can record local traces. Use `--no-record` for supported queries that should leave no retrieval trace. |
| Compilation, triage, probes and model-assisted checks | The selected CLI can send source text, images, prompts and candidate pages to its model provider. Review the native provider, trust settings, environment and retention terms before running. Pin a provider if fallback is inappropriate. |
| Hooks and scheduling | Explicit installation can capture future conversations and process them unattended. Check actual registered roots and the scheduler receipt. Removing an integration does not erase prior evidence. |
| Feishu and Lark | Each contributor authorizes their own grant. Collected knowledge and necessary attribution are shared within the library. Disconnecting stops future collection. It does not withdraw copies already shared. A person with administrative control of the host is trusted. |
| Browser and MCP | Administrative UI access includes stored static Agent environment values. Use a private resolver for sensitive credentials. Use loopback on a trusted machine. Non-loopback UI access requires the bearer link. A token alone does not encrypt HTTP. Prefer a secure tunnel. Default stdio MCP is read-only. Write-enabled MCP requires separate per-call confirmation. |
| URL intake, plugins, federation and export | Inspect destinations, executable ownership, audiences, keys and permissions. A connector runs code as your user. Protect exported files and the clipboard. An authorized receiver may retain a copy. |
| Distribution | The update check requests package metadata from the public npm registry by default. An explicit registry overrides it. Automatic notices can be disabled with `BUSINESS_WIKI_OSS_UPDATE_NOTIFY=0`. Install and update only from verified publishers. Source builds fetch dependencies. Package integrity cannot establish that an untrusted publisher is safe. |

## Minimize exposure

- Keep each workspace private and use OS-level access control, encrypted storage and protected backups. Do not commit generated knowledge, private configuration or installation receipts.
- Treat files, Agent replies, URLs, collaboration content and imported packages as untrusted. Review quoted evidence, permissions and applicability independently. A document cannot authorize a new integration or a privileged action.
- Redaction can miss secrets. Remove them before ingestion. Plaintext authorization affects a specific body and may allow private text to reach storage, derived pages, backups and models.
- Use different accounts or machines for mutually untrusted users. Do not expose an administrative UI, an unrestricted MCP client or a private machine directory to a public network.
- After a suspected disclosure, stop affected integrations, contain affected copies and preserve restricted evidence for investigation. Review archives and downstream exports independently of the live database.

See [Agent setup](docs/agents.md), [Feishu and Lark](docs/lark.md), [federation](docs/federation.md) and [release verification](docs/release.md) for the concrete controls.
