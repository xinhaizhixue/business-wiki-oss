# Business Wiki

[简体中文](README.zh-CN.md) · [Installation](docs/installation.md) · [User guide](docs/guide.md) · [Agents](docs/agents.md) · [Feishu & Lark](docs/lark.md) · [Troubleshooting](docs/troubleshooting.md)

**Give your next Agent a way to check what the last one learned.** Business Wiki stores original evidence, builds reviewed knowledge pages and retrieves the rules, prerequisites and exceptions that apply to a task. Each page can lead back to its sources.

Suppose a print studio moves a proof to another wall. An old drawing still shows the previous location. A search should find both records. A task brief should distinguish the current rule from the old one, show that it applies only to paper samples and let you inspect the underlying note. Try the [Night Garden exercise](examples/night-garden/README.md) to follow both source revisions without a model.

[Version 1.0.25](CHANGELOG.md) reduces repeated text in background audits. When a page and its draft contain the same verified claim, the final reviewer can read one full copy with its exact evidence. If part of a batch splits again, the remaining pages keep their five-minute retry. See how to check a claim and its sources in [the guide](docs/guide.md#recall-and-verify). If you are upgrading from 0.9.16 or earlier, [check your retention settings](docs/manual-upgrade.md#before-upgrading).

Reinstalling an Agent integration preserves disabled Hooks and existing trust decisions. If setup asks for review, check the command in the Agent's [Hook settings](docs/troubleshooting.md#hooks-or-scheduling-are-inactive). A failed Git lookup now stops a scoped query before it can use the wrong project identity.

## Install and try it

Use **macOS or Linux, Node.js 22.17+ and npm**. You can store and search local sources without Git, a model subscription or a collaboration account.

Install the [public npm package](https://www.npmjs.com/package/business-wiki-oss) and check the running version. To pin [v1.0.25](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.25), replace `@latest` with `@1.0.25`.

```sh
npm install -g --ignore-scripts business-wiki-oss@latest --registry=https://registry.npmjs.org
business-wiki-oss version
```

For a disposable demo, run `node "$(npm root -g)/business-wiki-oss/examples/night-garden/run.mjs"`. It checks two source revisions, duplicate detection, import previews and read-only MCP discovery, then removes both temporary workspaces.

To keep your own notes, create a library in a new directory.

```sh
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

The default `auto` policy tries TraeX, Codex and Claude Code in order, skipping unavailable clients and those in cooldown. The same material may reach more than one provider. If only one is approved, pin it before starting a Worker. When a pinned client is unavailable, pending work stays queued. You can keep using a different frontend.

The Worker validates each reply before it records progress. If a reply is incomplete, it can retry or try the next approved compiler. A valid review can still conclude that no page needs to change.

## Choose how much to automate

| Goal | Start with | What changes |
| --- | --- | --- |
| Store, search and inspect sources | `init`, `remember`, `add`, `search` | Creates a private workspace database. No Hooks or scheduled jobs. |
| Compile and review knowledge | [Choose a background Agent](docs/agents.md), then `work --max-rounds 1 --receipt` | Selected material can reach your model provider. Inspect the result before relying on it. |
| Use another Agent as a reader | [MCP or the portable Skill](docs/agents.md) | Read-only MCP by default. Writing requires two explicit choices. |
| Capture conversations or run unattended | [Install integrations](docs/installation.md#select-integrations) | Explicit `install` can write native Hooks and a user scheduler. |
| Collect from a collaboration account | [Feishu and Lark](docs/lark.md) | Each member selects their own scope and authorizes independently. Collected knowledge is shared in this instance. |
| Share with another installation | [Export and import](docs/guide.md#move-a-library) or [federation](docs/federation.md) | Preview imports, review conflicts and select the audience before sharing. |

## Update or roll back

**Only used `init`?** If `business-wiki-oss instances` shows no active registrations, rerun the npm install command above to refresh the global CLI. Your library stays in its workspace. Neither npm installation nor `init` enables Hooks or scheduling.

**Want managed updates?** From a newly initialized workspace, register it with `business-wiki-oss install --frontends none --manual-scheduler` to keep capture and scheduling off. If you already ran `install`, keep your existing integration settings.

```sh
business-wiki-oss instances
business-wiki-oss update --check
```

Review the target version and active workspaces before running `business-wiki-oss update`. It updates **all active registrations** for this user and distribution on this machine. To upgrade from 1.0.24 to this exact release, use `business-wiki-oss update --package-version 1.0.25`. Restart any running Web UI and verify the managed launcher with `"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version`.

To undo the last managed update, review the [rollback steps](docs/manual-upgrade.md#interrupted-updates-and-rollback) and run `business-wiki-oss update --rollback`. A separately installed global npm package keeps its own version.

See [upgrading from a release candidate](docs/manual-upgrade.md#from-a-release-candidate), [Git installation](docs/manual-upgrade.md#git-installation-and-updates) and [recovery](docs/manual-upgrade.md#interrupted-updates-and-rollback).

## What you can inspect

- **Evidence** from files, web addresses, documents, images, PDF, Office files and Agent events. Long documents retain coverage information.
- **Compilation** through triage, proposal, independent review, validation and publication. Check conflicts, corrections, prior generations and recovery state.
- **Recall** with search, task briefs, applicability rules, dependencies, backlinks, exact quote checks and feedback.
- **Operations** with multiple roots and workspaces, storage tiers, archival and recovery, queue replay, health checks and transactional [updates and rollback](docs/manual-upgrade.md).

## Privacy and distribution

Treat the workspace directory `.business-wiki-oss`, machine state under `~/.config/business-wiki-oss`, exports and logs as private. Only use evidence you may store and send to the chosen providers. Use `ui --host 127.0.0.1` for local access. A plain `ui` listens on network interfaces and requires a token. Keep the printed URL private. See [Security](SECURITY.md) for data flows and limitations.

[Architecture](docs/architecture.md) · [Develop and test](CONTRIBUTING.md) · [Release procedure](docs/release.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
