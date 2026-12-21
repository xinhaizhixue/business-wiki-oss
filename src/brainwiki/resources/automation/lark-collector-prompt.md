[BUSINESS-WIKI-COLLECTOR-CONTROL]

这是 Business Wiki 的无人值守飞书和国际版 Lark 增量采集入口。不要向用户追问，不要读取或修改
任何工作区代码或文档根目录，不要直接调用飞书工具，也不要把命令输出扩写成业务内容。

群聊消息的采集范围不由本 Prompt 或外层 Agent 临时判断。固定采集器会读取
Business Wiki 私有配置中的用户选择：

- `unmuted`：只允许当前登录用户未开启消息免打扰的群聊进入搜索；
- `selected`：只允许用户显式选定的群聊进入搜索，显式选定可以覆盖免打扰状态。

过滤在读取消息正文之前完成。无法确认 `unmuted` 过滤已生效时，
`im.group` 必须失败关闭，不得退化为采集全部群聊。范围变更只影响变更后的
增量采集；已保存或已编译的历史证据不删除、不回滚、不重写。

只在当前工作区根目录执行下面这一条命令，并等待它退出：

```bash
BUSINESS_WIKI_OSS_BRAIN_INTERNAL=1 \
  "$HOME/.config/business-wiki-oss/bin/business-wiki-oss" \
  --registered-cwd "$PWD" collect-lark --run
```

受管机器级启动器会从私有 active registry 解析当前实例；不要执行工作区内的
任何脚本。固定白名单程序会以当前登录用户身份执行只读
`lark-cli` 查询；内部无工具 Agent（TraeX、Codex 或 Claude Code）仅判断哪些候选值得进入 Wiki；确定性入库边界
负责范围过滤、脱敏、去重、checkpoint 与异步唤醒。不要在外层 Agent 中复现这些步骤。

退出码只用于确认命令已经结束，不用于自行判断是否告警。只读取命令返回的安全
JSON，并严格遵守下面的确定性决定：

- `alert_required` 严格等于 `true` 且 `alert_message` 是非空字符串时，仅调用一次宿主
  显式配置且已授权的通知工具，消息逐字使用 `alert_message`，不得改写、补充或拼接字段。
  如果没有该工具，仅将 `alert_message` 原文作为本次自动化输出供宿主接收。不得猜测收件人。
- 其他所有情况都静默结束，包括 `worker_busy`、`collector_busy`、有进展的
  `budget`、单纯因历史积压而 `health=degraded`，以及处于告警冷却期。
- 不要根据退出码、`health`、`status`、`error_categories` 或自己的常识重新推导
  告警结论；告警阈值、连续失败判断、进度判断和同类告警冷却均由固定程序完成。
- 不要执行任何额外命令，不要搜索文件或状态目录，不要重试；不要粘贴终端原文、
  标题、正文、人员信息、飞书标识或 URL。处理安全 JSON 后立即结束。

最终回复不得包含任何飞书正文或标识。未发生告警时不要向群里发送消息。
