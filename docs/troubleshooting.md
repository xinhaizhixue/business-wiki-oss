# Troubleshooting · 常见问题

## I have a source ID but no knowledge page

An incomplete analysis, missing decision or invalid review is a failed attempt. Check the selected compiler and the validation error before retrying. An explicit `noop` with a reason and no proposed pages is a valid result. If an older version recorded a source as complete unexpectedly, inspect the source and its history before choosing whether to reprocess it. Upgrading does not replay previously completed material automatically.

如果回复缺少分析、提案决定或审查结论，请先查看编译器状态和校验错误。合法的 `noop` 必须明确说明理由且不含页面变更。旧版已记为完成的资料不会在升级时自动重放，请核对原始资料和历史后再决定是否需要重新处理。

Check `search --json --no-record` and `context source` first. Inspect the queue and coverage in `status`. A manual scheduler needs an explicit `work --receipt`. Review any model error, cooldown, unresolved issue or rejected proposal. A completed review can legitimately decline to publish. Verify the page and its sources before concluding that compilation succeeded.

资料入库、模型编译、复核和发布是不同步骤。先查原文，再看“AI 工作状态”里的积压、冷却和失败原因。不要用反复重试覆盖授权或模型配置问题。

## A correction is pending or the answer is still unknown

Check the source receipt, page revision and worker status. A saved correction waits for normal review. Reopen a changed page before retrying. A task can finish with no verifiable result in the same session. Keep `unknown` unless you have direct feedback. Searches with `--no-record` leave no outcome to assess.

请按来源编号核对处理状态，再打开当前版本。新证据已登记时无需重复提交。复核暂缺原文的页面仍计入积压，相关依据变化后恢复检查。只看到采用、会话中断或后续日志缺失时，结果保持未知。手动调度的知识库不会自行处理队列。

## A source has no preview or extracted text

Check the original file and its recorded hash. A previous import of a non-Latin filename may have stored just an extension such as `.pdf`. In 0.9.17, the next processing attempt can retry a failed extraction with no text after checking the stored bytes. Keep the original file in place. Review [coverage and provider access](guide.md#sources-and-privacy) before allowing model calls. A checksum error requires an intact backup.

如果带中文名的文件缺少预览或正文，先核对原件和摘要。早期版本有时只保留下 `.pdf` 等扩展名。升级到 0.9.17 后，下次处理提取失败且正文为空的资料时会核验原件并重试。请保留原件路径，调用模型前先确认资料范围和授权。摘要不符时请查找完好的备份。

## Which workspace did I open?

Run `instances` and compare `workspace_root` with the intended directory. Use `--registered-cwd "$PWD" status` before the command. An initialized directory can use `--brain-home "$PWD/.business-wiki-oss" status` directly. A bound or foreign installation must remain separate. Use a reviewed export if you need to move knowledge.

连接了错误的实例时请先停止写入。显式选择器要放在命令前。刚初始化还未注册时，使用 `--brain-home` 直接打开本地实例。

If you see a repository identity error, run `git -C "$PWD" status --short` in that checkout. Check that the process running the query can read the repository, Git is on its path and the worktree is valid. A timeout triggers one retry. Fix the checkout or its permissions and repeat the query. A genuine directory without Git and an initialized repository without a remote both work. Keep repository URLs and diagnostics private.

若提示无法确认仓库身份，请核对当前目录的 Git 状态、权限和工作树连接。超时后程序会重试一次。修复后请重新查询。普通目录和没有远端的本地 Git 仓库仍可使用。

## The Agent is missing or uses another model

If TraeX reports that model metadata could not be resolved during thread startup, compare `traex models --json` with `business-wiki-oss agent` in the Worker's environment. Keep the output private. In inherited mode, `models.traex.effective_model` retains your configured name. When the native catalog identifies a unique invocation ID for that exact qualified alias and provider, `models.traex.catalog_model` shows the ID used for the request.

If the catalog is missing or ambiguous, TraeX resolves its own default. Check the active profile and refresh the catalog with the native client. Your explicit Wiki model or per-role selection still takes precedence. Failed work stays in the queue during the provider cooldown. After the next Worker run, check the validation result, publication and queue status separately.

Check the actual executable and version in the same environment that runs the Worker. A graphical application and a user service may have different paths. Inspect `agent`, `agent env status` and the active native profile. Pin a provider before a real probe. Check the failed role and exact provider in `probe-models`, even if some roles work. Keep endpoints and credentials out of issue reports. See [Agents](agents.md).

后台进程可能找不到交互终端的命令或代理。请核对适配器、前后台环境、原生授权和实际模型。自定义 Codex 服务优先使用 `env_key` 或 `env_http_headers`。服务配置不受支持时请修正选路后再探测。

## Hooks or scheduling are inactive

Check that `install` was requested in that workspace and inspect its receipt. Review native Hook trust, restart the Agent and submit a new synthetic event. On Linux, check the recorded user timer and path units with `systemctl --user status`. On macOS inspect the recorded launchd label in the logged-in user's session. Do not remove unrelated jobs. For hosts without a user service manager select [manual scheduling](installation.md#select-integrations).

安装 npm 包和 `init` 不会自动注册 Hook 或调度任务。人工调度请亲自执行 `work --receipt`，并检查是否产生了预期的证据与知识。

Trust and enablement are separate. If the receipt reports `enabled: false` or requests review, open the client's Hook settings and inspect each command, event and source before deciding whether to enable it. A reinstall preserves existing decisions. If you removed a Hook yourself, an update leaves it absent. Choose an explicit install to add it again. If uninstall reports a shared group, back up the file and review the commands in the native client before changing their positions. The client may associate trust with the group and handler indices.

已信任的 Hook 仍然可能被禁用。请在客户端逐条检查来源、事件和命令，再决定是否启用。自动升级会保留手动移除的状态。若要重新接入，请显式执行 `install`。卸载时若提示与其他命令共用分组，请先备份并核对顺序。某些客户端通过组号和命令位置关联已有授权。

If a scheduler file has changed, save a copy and check the workspace, job name and path against `state/scheduler.json` inside the library. The installer protects unrelated jobs and edited files. Restore the verified original only if you own the job, then retry. Do not edit the receipt to force a match.

调度配置有本地改动时，先保留副本。核实作业归属、路径和内容，确认属于当前实例后再恢复原文件并重试。不要手改回执或覆盖其他任务。

## A captured event reports an identity mismatch

Keep the pending file and back up your library. Do not edit the event ID, timestamp, payload or file name. In 0.9.17, new Hooks and the Worker use the same key order. When checking earlier v2 Hook events, the Worker tries a fixed set of key orders used in English, Simplified and Traditional Chinese, Japanese and Korean, independent of its current language. Unrecognized events stay pending. If the mismatch persists, retain both the original file and the database for investigation. Share only a synthetic reproduction.

## Browser, network or authorization errors

Use `ui --host 127.0.0.1` and the printed port. If `--strict-port` failed, choose another port. A non-loopback listener requires its own current access link. Keep it private. A stale cookie or a token for a different distribution must fail. For Feishu or Lark check the brand, native profile, selected account, granted scopes, application approval and resource permissions independently. Reauthorize only the affected member. See [Feishu and Lark](lark.md).

端口冲突时查看启动输出中的实际端口。跨设备请优先通过受保护的隧道访问。飞书缺权限时，核对品牌、应用、本人授权范围和资源可见性，保留其他成员的独立授权。

An invalid `ui-token` file prevents LAN startup. Stop that instance, preserve the file privately and verify its ownership and permissions. To rotate a damaged token, move your own file out of the machine directory and restart. Earlier access links will expire. Loopback access remains available.

局域网令牌文件异常时，先用回环地址访问。停掉对应进程，核对并私下保管旧文件。需要换发令牌时，只移走自己机器目录下的 `ui-token`，再重启。旧链接随即失效。

## Which upgrade source should I use?

Check `business-wiki-oss instances`. With only `init` and no active registrations, rerun the [npm install command](installation.md#choose-one-installation-source). Registered stable installations use `business-wiki-oss update --check`. If an earlier candidate reports a missing channel, [specify the registry and stable version](manual-upgrade.md#from-a-release-candidate). With npm 10.9.2, a GitHub URL install can fail with `ENOTEMPTY`. Use a [local checkout](manual-upgrade.md#git-installation-and-updates) or install directly with npm 11.21.3.

先用 `business-wiki-oss instances` 检查活动实例。只用过 `init` 且没有活动实例时，重新执行 npm 安装命令即可。已注册的正式版可用 `business-wiki-oss update --check`。旧候选版提示缺少更新源时，指定 npm 仓库和正式版本号。npm 10.9.2 从 GitHub 直装报 `ENOTEMPTY` 时，请[先克隆再安装](guide.zh-CN.md#通过-git-安装与更新)，也可使用 npm 11.21.3 直装。

## An update reports a locally modified Skill file

Keep a copy of your edits outside the Skill directory. Compare the reported file with the version you installed. Restore that managed file from a trusted copy of the same version, then retry. Put personal instructions in a separate file. Deleting the ownership marker can prevent future updates.

更新提示通用 Skill 文件有本地改动时，先在目录外备份改动。对照原安装版本，从可信的同版本副本恢复报错的受管文件，再重试更新。个人说明可另存为独立文件。请保留归属标记，避免后续更新无法识别目录。

## Upgrade or recovery failed

Stop competing updates. Preserve the original receipt, rollback directory, configuration and evidence. Use [the recovery sequence](manual-upgrade.md). A database backup and a program rollback serve different purposes.

更新中断时请保留恢复现场，先检查事务状态。不要直接删锁、改写注册表或删除知识库。报告问题时只提供版本、平台、命令形状和经过脱敏的错误类别。
