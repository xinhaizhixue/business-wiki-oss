# Business Wiki

[简体中文](README.zh-CN.md) · [Installation](docs/installation.md) · [User guide](docs/guide.md) · [Agents](docs/agents.md) · [Feishu & Lark](docs/lark.md) · [Troubleshooting](docs/troubleshooting.md)

**Give your next Agent a way to check what the last one learned.** Business Wiki stores original evidence, builds reviewed knowledge pages and retrieves the rules, prerequisites and exceptions that apply to a task. Each page can lead back to its sources.

Suppose a print studio moves a proof to another wall. An old drawing still shows the previous location. A search should find both records. A task brief should distinguish the current rule from the old one, show that it applies only to paper samples and let you inspect the underlying note. Try the [Night Garden exercise](examples/night-garden/README.md) to follow both source revisions without a model.

## Try it in a minute

Use **macOS or Linux, Node.js 22.17+ and npm**. A workspace can be an empty directory. No Git repository, model subscription or collaboration account is required to store and search source material.

This tree is a release candidate. The provisional npm and CLI name is `business-wiki-oss`. Install a verified local archive or use this checkout. The candidate has no trusted default update feed until the publisher is confirmed.

```sh
# From the repository root or an unpacked release archive
node examples/night-garden/run.mjs
```

The example creates and removes a disposable home with two workspaces. It checks duplicate detection, independent search results, the original and revised evidence, import previews, idempotent transfer and read-only MCP discovery.

To keep your own notes, set `VERIFIED_TARBALL` to the absolute path of a reviewed release file. Use a new directory for the first run.

```sh
npm install -g --ignore-scripts "$VERIFIED_TARBALL"
business-wiki-oss version
mkdir print-room && cd print-room
business-wiki-oss init --repos none
printf '%s\n' 'Dry the blue layer for eight hours before printing gold.' |
  business-wiki-oss remember --stdin --title "Risograph proof"
business-wiki-oss search "blue layer" --json --no-record
business-wiki-oss --brain-home "$PWD/.business-wiki-oss" ui --host 127.0.0.1 --open
```

Look for a source ID in the search results. The browser UI uses Chinese navigation. **全局搜索** opens search, **我的知识** opens the library, and **AI 工作状态** shows queues and compilation decisions. Stop the server with Ctrl+C.

## Choose the background compiler

Each library has its own policy. Run `business-wiki-oss agent --provider codex` to pin Codex, or use `claude`, `traex` or `auto`. Run `business-wiki-oss agent` to check the saved choice. In the browser, open **管理与设置 → 编译 Agent 与模型**, choose a compiler and select **保存选择**.

The default `auto` policy tries TraeX, Codex and Claude Code in order, skipping unavailable clients and those in cooldown. The same material may reach more than one provider. If only one is approved, pin it before starting a Worker. A pinned client keeps pending work queued on failure. You can keep using a different frontend.

## Choose how much to automate

| Goal | Start with | What changes |
| --- | --- | --- |
| Store, search and inspect sources | `init`, `remember`, `add`, `search` | Creates a private workspace database. No Hooks or scheduled jobs. |
| Compile and review knowledge | [Choose a background Agent](docs/agents.md), then `work --max-rounds 1 --receipt` | Selected material can reach your model provider. Inspect the result before relying on it. |
| Use another Agent as a reader | [MCP or the portable Skill](docs/agents.md) | Read-only MCP by default. Writing requires two explicit choices. |
| Capture conversations or run unattended | [Install integrations](docs/installation.md#select-integrations) | Explicit `install` can write native Hooks and a user scheduler. |
| Collect from a collaboration account | [Feishu and Lark](docs/lark.md) | Each member selects their own scope and authorizes independently. Collected knowledge is shared in this instance. |
| Share with another installation | [Export and import](docs/guide.md#move-a-library) or [federation](docs/federation.md) | Preview imports, review conflicts and select the audience before sharing. |

## What you can inspect

- **Evidence** from files, web addresses, documents, images, PDF, Office files and Agent events. Long documents retain coverage information.
- **Compilation** through triage, proposal, independent review, validation and publication. Check conflicts, corrections, prior generations and recovery state.
- **Recall** with search, task briefs, applicability rules, dependencies, backlinks, exact quote checks and feedback.
- **Operations** with multiple roots and workspaces, storage tiers, archival and recovery, queue replay, health checks and transactional [updates and rollback](docs/manual-upgrade.md).

## Privacy and distribution

Treat the workspace directory `.business-wiki-oss`, machine state under `~/.config/business-wiki-oss`, exports and logs as private. Only use evidence you may store and send to the chosen providers. Use `ui --host 127.0.0.1` for local access. A plain `ui` listens on network interfaces and requires a token. Keep the printed URL private. See [Security](SECURITY.md) for data flows and limitations.

[Architecture](docs/architecture.md) · [Develop and test](CONTRIBUTING.md) · [Release procedure](docs/release.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
