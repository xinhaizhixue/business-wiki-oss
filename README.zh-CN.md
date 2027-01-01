# Business Wiki

[English](README.md) · [安装指南](docs/installation.md) · [完整使用手册](docs/guide.zh-CN.md) · [Agent 接入](docs/agents.md) · [飞书和 Lark](docs/lark.md) · [故障排查](docs/troubleshooting.md)

**下次换一个 Agent，它也能查到你上次为什么这么做。** Business Wiki 保留原始资料，把经过复核的结论整理成知识页。执行任务前，Agent 可以查适用条件、前置操作和例外，沿着引用找到原文。

例如，工作室把纸质样张从东墙移到北墙，但旧布展图还在。搜索“样张”应该能找到两份资料。准备布展时，还需要确认哪条指令更新，透明片是否适用，谁在什么资料里提出了改动。你可以用[夜间花园示例](examples/night-garden/README.md)亲手验证两版原始证据如何保留。

[1.0.25 版](CHANGELOG.md)减少后台审核的重复输入。原页和草稿中完全一致的已核验主张，在最终裁决时可以共用一份完整记录，所有证据和异议都会保留。巡检连续拆批时，原批次剩余页面仍能在五分钟后继续参加调度。可以在[知识价值](docs/guide.zh-CN.md#智能体检索与知识价值)查看哪些问题已经解决、哪些仍缺依据。从 0.9.16 或更早版本升级时，请先[检查历史保留设置](docs/guide.zh-CN.md#压缩派生的知识代次历史)。

重装 Agent 集成时会保留已禁用的 Hook 和已有信任设置。若回执提示需要复核，请在[客户端中核对命令](docs/troubleshooting.md#hooks-or-scheduling-are-inactive)。Git 读取失败时，按项目检索会暂停，以免把知识归入错误的项目。

## 安装与试用

需要 macOS 或 Linux、Node.js 22.17 及以上版本和 npm。保存和搜索本地资料无需 Git 仓库、模型账号或飞书授权。

从 [npm 公共仓库](https://www.npmjs.com/package/business-wiki-oss) 安装并核对运行版本。要固定安装 [v1.0.25](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.25)，将 `@latest` 替换成 `@1.0.25`。

```sh
npm install -g --ignore-scripts business-wiki-oss@latest --registry=https://registry.npmjs.org
business-wiki-oss version
```

只想体验时，运行 `node "$(npm root -g)/business-wiki-oss/examples/night-garden/run.mjs"`。示例会核对两版原文、去重、导入预览和只读 MCP 工具，退出时自动清理两个临时工作区。

需要保留自己的笔记时，在新目录里建立知识库。

```sh
mkdir print-room && cd print-room
business-wiki-oss init --repos none
printf '%s\n' '纸质样张先印蓝色，晾八小时再印金色。' |
  business-wiki-oss remember --stdin --title "样张印刷顺序"
business-wiki-oss search "样张" --json --no-record
business-wiki-oss --brain-home "$PWD/.business-wiki-oss" ui --host 127.0.0.1 --open
```

搜索结果里可以看到原始证据编号。打开“全局搜索”看原文，到“AI 工作状态”看队列。编译完成后，在“我的知识”查看知识页和引用。按 Ctrl+C 停止本次网页服务。

## 设置后台编译

每个知识库可以单独选择。打开 **管理与设置 → 编译 Agent 与模型 → 后台编译 Agent**，选择后点击 **保存选择**。前台可以继续用另一款工具。

默认 `auto` 依次尝试 TraeX、Codex、Claude Code，跳过不可用或冷却中的工具。同一份资料可能交给下一个工具。资料只允许交给一家服务时，请在首次运行 Worker 前固定选择。指定工具不可用时任务会保留，等待恢复。

Worker 会先校验每一步回复，再记录处理进度。回复缺失必要字段时会按策略重试或切换编译器。只有明确给出无需更新的结论，资料才会按此结论完成处理。

也可在命令行运行 `business-wiki-oss agent --provider codex`。将 `codex` 替换成 `claude`、`traex` 或 `auto` 即可切换。运行 `business-wiki-oss agent` 查看保存的策略和当前可用的工具。

## 选择需要的能力

| 想做的事 | 入口和影响 |
| --- | --- |
| 记录和查找资料 | `init`、`remember`、`add`、`search`。可导入文件、网址、图片、PDF、Office 和长文。初始化不会写入 Hook 或调度器。 |
| 让 Agent 整理知识 | [选择后台适配器](docs/agents.md)，再执行 `work --max-rounds 1 --receipt`。运行时会向选定的模型服务发送必要资料，编译、复核和发布各有独立结果。 |
| 在新对话里召回 | 通过 [Skill、CLI 或 MCP](docs/agents.md) 查询任务简报、适用范围、前置依赖和证据。MCP 默认只读。 |
| 自动采集和后台执行 | 通过 [install](docs/installation.md#select-integrations) 选择接入的 Agent 和调度方式。可以只注册实例，保留手动执行。 |
| 多人共同积累知识 | [飞书和国际版 Lark](docs/lark.md) 支持文档、私聊、群聊与会议。个人凭据分别管理，选择贡献的内容进入同一个库。 |
| 在实例之间交换资料 | [导入导出](docs/guide.zh-CN.md) 先预览再应用。也可通过[联邦共享和连接器](docs/federation.md)使用目录或自托管 HTTPS 服务。 |
| 日常维护 | [手册](docs/guide.zh-CN.md)说明纠错、冲突处理、引用核验、反馈、历史代次、存储分层、队列回放、恢复和巡检。[升级指南](docs/manual-upgrade.md)说明指定版本、事务更新和回滚。 |

## 升级和回滚

**只用过 `init`**，且 `business-wiki-oss instances` 没有列出活动实例时，重新运行上面的 npm 安装命令即可更新全局 CLI。知识仍保存在工作区中。安装 npm 包和 `init` 都不会启用 Hook 或调度器。

**需要统一管理升级** 时，在刚初始化的工作区运行 `business-wiki-oss install --frontends none --manual-scheduler`，即可注册实例并保持手动运行，无需启用自动采集。已经执行过 `install` 的用户沿用原来的配置即可。

```sh
business-wiki-oss instances
business-wiki-oss update --check
```

核对目标版本和工作区后，运行 `business-wiki-oss update`。这会更新**本机当前用户在此发行版注册的所有活动实例**。从 1.0.24 升级到指定的 1.0.25 时，使用 `business-wiki-oss update --package-version 1.0.25`。重启已打开的网页服务，再用 `"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version` 核对受管启动器版本。

需要撤销上一次受管更新时，先查看[回滚步骤](docs/manual-upgrade.md#interrupted-updates-and-rollback)，再执行 `business-wiki-oss update --rollback`。另行安装的全局 npm 包仍会保留自己的版本。

从候选版升级、通过 Git 安装和处理更新中断，请参阅[中文手册](docs/guide.zh-CN.md#更新与恢复)和[升级指南](docs/manual-upgrade.md)。

## 数据边界

请保护工作区里的 `.business-wiki-oss`、机器级 `~/.config/business-wiki-oss`、备份、日志和导出文件。只处理自己有权保存和交给所选服务的资料。本机使用建议显式指定 `ui --host 127.0.0.1`。直接执行 `ui` 会监听网络接口并启用令牌保护，请勿公开终端输出的访问链接。

[安全说明](SECURITY.md) · [架构](docs/architecture.md) · [开发与测试](CONTRIBUTING.md) · [发布流程](docs/release.md) · [版本记录](CHANGELOG.md) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
