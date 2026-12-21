# Business Wiki

[English](README.md) · [安装指南](docs/installation.md) · [完整使用手册](docs/guide.zh-CN.md) · [Agent 接入](docs/agents.md) · [飞书和 Lark](docs/lark.md) · [故障排查](docs/troubleshooting.md)

**下次换一个 Agent，它也能查到你上次为什么这么做。** Business Wiki 保留原始资料，把经过复核的结论整理成知识页。执行任务前，Agent 可以查适用条件、前置操作和例外，沿着引用找到原文。

例如，工作室把纸质样张从东墙移到北墙，但旧布展图还在。搜索“样张”应该能找到两份资料。准备布展时，还需要确认哪条指令更新，透明片是否适用，谁在什么资料里提出了改动。你可以用[夜间花园示例](examples/night-garden/README.md)亲手验证两版原始证据如何保留。

## 先跑一次示例

需要 macOS 或 Linux、Node.js 22.17 及以上版本和 npm。保存和搜索本地资料无需 Git 仓库、模型账号或飞书授权。

当前为候选版本，包名和命令暂用 `business-wiki-oss`。在发布身份确定前，请用核验过的本地安装包或源码，默认更新源暂未启用。

```sh
# 在源码根目录或解包后的 package 目录运行
node examples/night-garden/run.mjs
```

示例在临时目录创建两个互相隔离的工作区，核对去重、新旧原文、导入预览、重复导入和只读 MCP 工具。退出时自动清理，整个过程无需调用模型。

## 建立自己的知识库

先将 `VERIFIED_TARBALL` 设为已核验安装包的绝对路径。在一个新目录中试用。

```sh
npm install -g --ignore-scripts "$VERIFIED_TARBALL"
business-wiki-oss version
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

## 数据边界

请保护工作区里的 `.business-wiki-oss`、机器级 `~/.config/business-wiki-oss`、备份、日志和导出文件。只处理自己有权保存和交给所选服务的资料。本机使用建议显式指定 `ui --host 127.0.0.1`。直接执行 `ui` 会监听网络接口并启用令牌保护，请勿公开终端输出的访问链接。

[安全说明](SECURITY.md) · [架构](docs/architecture.md) · [开发与测试](CONTRIBUTING.md) · [发布流程](docs/release.md) · [版本记录](CHANGELOG.md) · [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
