# Installation and first run

[English guide](guide.md) · [中文手册](guide.zh-CN.md) · [Agents](agents.md) · [Updates](manual-upgrade.md)

Use macOS or Linux with Node.js 22.17 or later and npm. Run as your regular user. A system-wide installer, Python, a Git repository and collaboration accounts are unnecessary for a private local library. Source development requires Git and access to public npm dependencies.

## Choose one installation source

**Public npm package.** Use the latest stable version of [business-wiki-oss](https://www.npmjs.com/package/business-wiki-oss). For a reproducible installation, replace `@latest` with the exact version, such as `@0.9.16`.

```sh
npm install -g --ignore-scripts business-wiki-oss@latest --registry=https://registry.npmjs.org
business-wiki-oss version
```

**Reviewed archive.** Choose the npm tarball named `business-wiki-oss-0.9.16.tgz` from [the matching release](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v0.9.16) and set `VERIFIED_TARBALL` to the absolute path of the downloaded file. Compare its SHA-256 with a digest obtained through a trusted channel. Inspect the contents before running a new build. Use `shasum -a 256` on macOS or `sha256sum` on Linux.

```sh
tar -tzf "$VERIFIED_TARBALL"
npm install -g --ignore-scripts "$VERIFIED_TARBALL"
command -v business-wiki-oss
business-wiki-oss version
```

**Private npm prefix.** To try a release without changing your global prefix, replace the install command with the following commands. This changes the binary location only. Use a separate OS user or disposable home too if you want to isolate machine state from other installations of this distribution.

```sh
PREFIX="$(mktemp -d)"
npm install -g --prefix "$PREFIX" --offline --ignore-scripts "$VERIFIED_TARBALL"
export PATH="$PREFIX/bin:$PATH"
business-wiki-oss version
```

**Git checkout.** See [Git installation](manual-upgrade.md#git-installation-and-updates) for the prebuilt release tree and npm 10 compatibility. To build the source yourself instead, start in the root of a clean, trusted checkout. Review the revision, build the generated files and run the release checks outside the checkout. Install the file the checks audited.

```sh
npm ci --ignore-scripts
npm run check
npm run build
npm run demo
OUT="$(mktemp -d)"
npm run verify:release -- --revision HEAD --output-dir "$OUT"
npm install -g --ignore-scripts "$OUT"/*.tgz
```

All four paths install the same command. Run `command -v business-wiki-oss` to check which executable your shell found. To run an offline demo from the default global install, use `node "$(npm root -g)/business-wiki-oss/examples/night-garden/run.mjs"`. With a private prefix, use `npm root -g --prefix "$PREFIX"` inside the command substitution.

## Create the library

Choose a new private directory. Use `--repos none` for a writing project. For code, use `--repos auto` or give one or more `--root PATH` values. Inspect the reported roots before enabling automatic capture. Existing instances using `repositories` remain readable. New configurations use `roots`.

```sh
mkdir -p "$HOME/print-room"
cd "$HOME/print-room"
business-wiki-oss init --workspace . --repos none --name "Print room"
business-wiki-oss status
business-wiki-oss --brain-home "$PWD/.business-wiki-oss" ui --host 127.0.0.1 --open
```

In a Git checkout, initialization can add the local evidence directory to `.gitignore`. An ignore rule cannot untrack files already committed. Package installation, module import and `init` leave Hooks and scheduling alone. An explicit UI selection works without registration and lasts for this process. Ctrl+C stops the UI.

## Select integrations

Run only the choice you want, from the initialized workspace. Check the returned installation receipt. This is the point at which the machine launcher, registry and optional external integrations are installed.

| Command | Result |
| --- | --- |
| `business-wiki-oss install --frontends none --manual-scheduler` | Register an instance without native capture or a scheduler. |
| `business-wiki-oss install --frontends none` | Install a managed Worker schedule without native Agent Hooks. |
| `business-wiki-oss install --frontends codex --manual-scheduler` | Connect the selected frontend and run the Worker yourself. |
| `business-wiki-oss install --frontends traex,codex,claude` | Connect all named frontends and install managed scheduling. |
| `business-wiki-oss install --frontends auto` | Discover installed native frontends and use managed scheduling. |

A managed install needs an available user launchd session on macOS or systemd user manager on Linux. Manual mode requires you to run `business-wiki-oss work --receipt` yourself. A new schedule can process pending sources through your configured model, so review the [Agent and data boundaries](agents.md) first. To move from managed to manual scheduling, uninstall the integration in this workspace before installing with `--manual-scheduler`.

Follow any native trust prompts only after checking the absolute command and the intended workspace. See [portable Skills and MCP](agents.md) for other clients. Feishu and Lark require [separate opt-in](lark.md).

## Select the correct workspace

```sh
business-wiki-oss instances
business-wiki-oss --registered-cwd "$PWD" brief "Which proof belongs on the wall?" --no-record --json
business-wiki-oss --brain-home "$PWD/.business-wiki-oss" status
```

Put selectors before the command. Registered paths use the deepest matching active root. Linked worktrees can resolve supported read queries without registering a new writable library. An explicit home and directory can qualify a scoped search or brief together if they agree. A conflicting registered library is rejected. Do not point an instance at another distribution's state.

## Update your installation

Run `business-wiki-oss instances` first. If you only used `init` and have no active registrations, reinstall `business-wiki-oss@latest` with the same npm prefix. If you used `install`, review `business-wiki-oss update --check` and apply `business-wiki-oss update` when ready to update every active instance on this machine for this user and distribution. The transaction updates the managed runtime and integrations. It leaves the global npm package in place. See [version selection, Git updates and rollback](manual-upgrade.md).

## Remove or reinstall

Run `business-wiki-oss uninstall` in each registered workspace you want to disconnect. Inspect `instances` before removing the npm package. Uninstall keeps the workspace's evidence and configuration. User-created schedules and standalone copies of Skills remain yours to review. Shared native integrations remain while another installation still needs them.

```sh
business-wiki-oss uninstall
business-wiki-oss instances
npm uninstall -g business-wiki-oss
# With the private prefix use this last command instead
# npm uninstall -g --prefix "$PREFIX" business-wiki-oss
```

To return, reinstall the npm package or a verified archive and run your chosen `install` in the preserved workspace. Keep a protected backup before any migration. [Recovery steps](troubleshooting.md) cover stale links, conflicting registrations and interrupted upgrades.
