# Business Wiki 使用手册

[快速开始](../README.zh-CN.md) · [安装与卸载](installation.md) · [飞书和 Lark](lark.md) · [联邦与连接器](federation.md) · [故障排查](troubleshooting.md)

本手册的资料和项目名称均为演示用途。请先在独立目录运行示例，再决定要授权哪些工作区和数据来源。安装 npm 包、导入模块和初始化均不会安装系统任务或修改 Agent 的 Hook。

## 环境要求

- macOS 或 Linux
- Node.js 22.17 或更新版本，以及 npm
- 知识库宿主的后台编译使用 TraeX、Codex 或 Claude Code（可同时安装；Claude Code 需 2.1.266+）；前台使用者可以是任意支持 Skill 和 CLI 的 Agent
- TraeX 路由变量由用户在“管理与设置 → 编译 Agent 启动环境”中配置；Business Wiki 不会自动设置
- 可选：已认证的 `lark-cli`，用于无人值守的飞书采集

命令行、SQLite 存储、工作进程、编译器、智能体适配器、网页服务、飞书采集器、调度器
和事务更新器均使用 TypeScript 实现。运行时依赖已打包进安装后的 Node 入口文件；
运行、安装和发布测试都不依赖 Python。

Business Wiki 会检查当前 `PATH` 及各智能体常用的稳定用户目录。
TraeX 的检查范围包括 `~/.local/bin`、`~/.trae/bin` 和 `~/.local/share/traex/current`；
macOS 上的 Codex 桌面应用还在 `/Applications/Codex.app/Contents/Resources` 提供内置命令行。
这对 systemd、launchd 和 SSH 任务很重要，因为它们的非交互式 `PATH` 通常与交互式终端不同。
也可以在私有的 `.business-wiki-oss/config.json` 中指定可执行文件的绝对路径。

## 安装

使用 macOS 或 Linux、Node.js 22.17 及以上版本和 npm。安装[公开 npm 包](https://www.npmjs.com/package/business-wiki-oss)的最新正式版。如需固定到 [v1.0.26](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.26)，把 `@latest` 换成 `@1.0.26`。

```sh
npm install -g --ignore-scripts business-wiki-oss@latest --registry=https://registry.npmjs.org
business-wiki-oss version
```

在自己的工作区中初始化。没有 Git 仓库时可以直接使用下面的命令。需要自动发现仓库时，把 `--repos none` 换成 `--repos auto`。

```sh
business-wiki-oss init --workspace . --repos none
business-wiki-oss status
```

安装 npm 包和初始化都不会修改 Hook 或调度器。此时就可以入库、搜索原始证据和使用管理页面。要让系统自动整理知识页，先选择和测试后台编译工具，再按[安装指南](installation.md#select-integrations)显式执行 `install`。新工作区如果只想注册实例、保留手动执行，可用 `business-wiki-oss install --frontends none --manual-scheduler`，不启用会话采集或调度器。

当初始化目录位于 Git 仓库内（包括链接工作树）时，`init` 会在创建知识文件前，向该目录的
`.gitignore` 追加 `/.business-wiki-oss/`。已有规则和换行格式保持不变；重复执行 `init` 也会保留保护。
非 Git 工作区不受影响。Git 忽略规则不会取消对已提交或已暂存文件的跟踪；
如果知识库之前已被跟踪，需要单独从索引中移除。

默认使用 `init --agent auto`。只有 Codex 的机器会自动选择 Codex；若要从一开始固定后台提供方，
可指定 `--agent codex`、`--agent traex` 或 `--agent claude`。已有实例可随时通过 `business-wiki-oss agent --provider ...`
切换，无需重建或复制知识库数据。

源码目录仅作为安装来源。请在独立工作区里保存知识，后续根据实例是否已注册选择[更新方式](#更新与恢复)。

### 后台自动选择或固定使用一个工具

在“管理与设置 → 编译 Agent 与模型”中为当前知识库选择模式并保存。也可以从下面的命令中选一条执行。切换后，前台 Hook、原始知识和每个工具单独配置的模型都会保留。

| 模式 | 命令 | 故障时的行为 |
| --- | --- | --- |
| 自动选择 | `business-wiki-oss agent --provider auto` | 依次尝试 TraeX、Codex、Claude Code，跳过不可用或处于冷却期的工具。同一份材料可能交给下一个工具。 |
| 固定 TraeX | `business-wiki-oss agent --provider traex` | 只由 TraeX 处理，无法处理时保留任务。 |
| 固定 Codex | `business-wiki-oss agent --provider codex` | 只由 Codex 处理，无法处理时保留任务。 |
| 固定 Claude Code | `business-wiki-oss agent --provider claude` | 只由 Claude Code 处理，无法处理时保留任务。 |

`business-wiki-oss agent` 会显示配置策略、可执行文件状态、可选工具、冷却情况和各自的模型。`business-wiki-oss probe-models` 会实际发起模型请求，逐个角色确认调用结果。请先检查资料能否发给所选服务。单次维护命令如果明确传入 `--provider`，只覆盖当次操作。

同一批来源或事件连续两次因输出超限或校验未通过而退回时，后台会在退避到期后逐条处理。第一次重试仍可复用整批分析。升级前已排队且只报输出超限的记录也会逐条重试，无需手动重放。拆批可能增加调用次数，仍受原有预算和审核规则约束。

单条处理时，模型输出超限，或用完配置的纠正机会仍未通过校验，本轮只计一次失败。同一优先级下已经在等的记录可以先处理。退避到期后又等了至少 20 分钟的记录，在每次后台运行的首批来源或首批事件中可按原创建时间排序。后续批次仍按重试到期时间排队。达到次数上限后，该条记录会暂时隔离，到期再单独复查。固定工具离线或登录失效时，任务保留，等待恢复期间不消耗记录的重试次数。

单独重试的事件到期后又等了至少 20 分钟，排在首位且没有其他已就绪的来源时，可以在语义审核或深度审核前使用预留的入库时间。开启自动初筛时，原始事件和初筛规则必须与既有编译决定一致。该事件占用首轮名额。预留预算不足时退还本次尝试，下一轮可使用常规预算。

单页适用范围复核遇到模型输出上限时，退避到期后可以沿用与当前页面和证据一致的草稿，分段检查。每一段和独立终审都通过后才写入。先前的异议会随草稿一起复核。

重试保留原始证据。遇到输出上限时，后台要求模型精简提案。遇到 JSON 格式问题时，后台要求模型返回完整、有效的 JSON。无效回答不会写入知识库。一般编译遇到大草稿时，首次裁决就要求精简输出格式，逐项处理异议，保留已核实的主张、限制条件和引用。如果调查发现了值得长期保留的内容，即使提案建议不更新，也要经过独立审核。

### 接入任意支持 Skill 与 CLI 的 Agent

通用接入不要求 Agent 名称在内置适配器列表中，也不要求它支持 Hook。在已经初始化的知识库中，
将同一份产品 Skill 安装到该 Agent 实际加载的目录：

```bash
business-wiki-oss install --frontends none \
  --skill-directory /path/to/agent/skills/business-wiki-oss
```

`--frontends none` 不安装或改写 TraeX、Codex、Claude 的 Hook 和前端配置；后台编译与调度仍使用
当前知识库自己的配置。如果实例已经注册，只需要分发 Skill，也可单独执行：

```bash
business-wiki-oss skill install --directory /path/to/agent/skills/business-wiki-oss
```

通用 Skill 与前台或共享指南使用同一目录时，更新会保留文件清单及自行添加的文件。如果改过受管文件，请先备份改动并恢复受管内容，再重试更新。卸载前台接入会保留通用 Skill。

然后让 Agent 按它自身的加载规则启用该 Skill，并允许调用 Business Wiki 的受管 CLI。
它便可使用相同的检索、显式记忆和可选飞书接入流程。`init` 不会替 Agent 修改技能或 Hook 配置。
前台 Agent 的种类与宿主后台使用哪个编译适配器是两项独立设置。

主动飞书引导由通用 Skill 决定时机，`lark onboarding` 负责生成邀请、查询接入回执和记录跳过；
不依赖特定机器人或业务脚本。详细步骤、去重范围与验收要求见[通用 Agent 接入](generic-agent-onboarding.md)。

### Claude CLI 与 Desktop

Claude Code CLI 和 Desktop 的**本地 Code 会话**共用 `~/.claude/settings.json` 中的
`UserPromptSubmit`、`Stop`、`SessionEnd` Hook，以及 `~/.claude/skills/business-wiki-oss`。
使用 `CLAUDE_CONFIG_DIR` 时，CLI 配置和 Skill 跟随该目录。安装会合并自己的 Hook、保留其他设置；
`init` 和 npm 安装不会修改 Agent 集成。`Stop` 保存客户端提供的最后回复，不扫描历史 transcript。

```bash
# 为已初始化的当前工作区安装 Claude 集成（保持原后台提供方）
business-wiki-oss install --frontends claude
# macOS：同时为 Desktop 聊天安装当前知识库的本地 MCP
business-wiki-oss install --frontends claude --claude-desktop
# 可选：让后台知识编译也使用 Claude
business-wiki-oss agent --provider claude
business-wiki-oss agent --adapter claude --inherit-model
business-wiki-oss agent --adapter claude --model sonnet
business-wiki-oss agent env test --adapter claude
```

`--frontends auto` 安装检测到的 CLI，`all` 要求三个 CLI 均可用；逗号列表可精确选择。
原有 `both` 保持仅 TraeX + Codex。自动后台选择依次为 TraeX、Codex、Claude；固定提供方不会静默切换。

后台 Claude 通过 CLI 的非交互 JSON 模式运行，复用用户认证、路由和默认模型。
使用 safe mode、空工具集、空 MCP、禁用 Hook 和会话持久化，关闭项目自定义指令与插件。
模型只返回结构化候选结果，仍需经过 Wiki 的确定性校验；图像以有界 PNG/JPEG 内容传入。
建议 Claude Code 2.1.266 或更新版本；不支持所需参数的旧版本会报错，不降级到可写执行。

Desktop 聊天的 MCP 配置写入 `~/Library/Application Support/Claude/claude_desktop_config.json`，
每个知识库有独立条目，保留其他 MCP 和偏好设置；重启 Desktop 后加载。
它提供检索、任务 brief、证据读取和用户明确要求后的 `remember`，**不会自动采集 Desktop 普通聊天**。
Desktop Code 的自动采集仅限本地会话；云会话、Cowork 虚拟机不会自动继承主机 Hook，
不应把主机配置写入成功当作这些环境已经接入。SSH Code 会话需在远端安装 CLI 集成。

客户端能力依据：[Claude Code Desktop 配置说明](https://code.claude.com/docs/en/desktop#shared-configuration)、
[CLI 参数](https://code.claude.com/docs/en/cli-reference)、[Hook 事件](https://code.claude.com/docs/en/hooks)。

## 初始化工作区

在需要拥有独立知识库的目录中运行：

```bash
business-wiki-oss init --workspace . --repos auto
cd .
business-wiki-oss install
business-wiki-oss status
```

查询定位到具体仓库时，保留全工作区规则和明确引用的前置依赖。相邻本地项目的专属说明和操作别名只在选中该项目时参与。排除目录逐个匹配，多个目标中的其他适用规则继续保留。工作区根目录下未限定项目的查询仍可查看本地子项目要求。

本地未发布仓库的工作区主题保留目录名中的空格。`Field Notes` 和 `Field%20Notes` 表示不同的目录，查询时沿用简报给出的标识。文件引用中的仓库字段单独编码，保留中文、空格和百分号的区别。核验时必须与原采集记录一致。

如果工作区本身是 Git 仓库，`--repos auto` 会将其作为唯一根目录；否则只发现直接子目录中的
Git 仓库，并写入显式配置，不会递归查找或扫描仓库内容。所选目录集合会标记为自动管理：
每次工作进程运行和包升级都会移除目录已不存在的根配置，但旧仓库证据仍可作为历史检索。
新增的同级仓库不会自动纳入，需重新执行 `init --repos auto` 显式扫描。其他有效用法包括：

```bash
# 仅管理知识和文档，不包含代码仓库。
business-wiki-oss init --workspace . --repos none

# 显式指定任意 Git 仓库或普通目录作为根目录。
business-wiki-oss init --workspace . \
  --root services/api \
  --root '产品资料'

# 保留显式选择的目录集合，同时自动移除已删除的目录。
business-wiki-oss init --workspace . --repos auto \
  --root services/api \
  --root services/web

# 启用可选的无人值守飞书连接器。
business-wiki-oss init --workspace . --repos auto --enable-lark
```

新实例从空 SQLite 数据库和初始知识代次开始。初始化还会创建 `.business-wiki-oss/.gitignore`，
忽略实例的全部私有产物，同时允许提交这个保护文件本身。

## 通过 TraeX、Codex 或 Claude 使用

执行 `install` 后，在工作区或已配置根目录中启动已接入的智能体，照常提问即可。
安装器会向检测到的每种智能体安装同一份 Business Wiki 技能和轻量对话钩子，保留用户其他钩子。
技能会解析当前工作区，在回答实质性工作区问题前先执行快速只读检索。

可以在 Codex、Claude 或 TraeX 里提问，让后台只用 TraeX 整理资料。运行下面两条命令，第一条指定后台工具，第二条沿用 TraeX 自己的模型设置。

```bash
business-wiki-oss agent --provider traex
business-wiki-oss agent --adapter traex --inherit-model
business-wiki-oss agent
```

检查输出中的 `configured` 为 `traex`、`allowed` 只有 `traex`、`fallback_allowed` 为 `false`。已有角色单独指定了模型时，先核对 `models.traex` 的逐角色说明。模型别名不一定代表实际服务端模型。工具不可用时保留任务，等候重试。切换后台工具不会重装前台钩子、技能或定时任务。

继承 TraeX 默认模型时，`models.traex.effective_model` 保留配置中的模型名。如果同一提供方的本机模型目录能把完整别名唯一对应到调用标识，`models.traex.catalog_model` 会列出该标识。显式指定的模型和角色设置优先。目录缺失或有歧义时由 TraeX 自行解析，不会猜测替代模型。

如遇会话启动时无法解析模型元数据，请在 Worker 所使用的环境中核对 `traex models --json` 和 `business-wiki-oss agent`。不要公开这些命令的详细输出。若启动失败时原生目录刚好刷新，Worker 可在原有权限和调用预算内用新标识重试一次。

只有明确选择 `auto` 时，后台才会按 TraeX、Codex、Claude 的顺序尝试可用的适配器。多库环境要为每个库单独设置。

后台恢复任务时，会按这个顺序检查各可用工具对同一请求的已有结果。通过当前范围和内容校验后就能复用，避免再次请求首选模型。提案和独立审核分开校验。固定工具后只检查该工具的结果。敏感请求、强制重新执行和使用动态环境的调用都会跳过缓存。

```bash
# 查看可用性和当前生效的后台提供方
business-wiki-oss agent

# 选择后台分类和编译使用的提供方
business-wiki-oss agent --provider codex
business-wiki-oss agent --provider traex
business-wiki-oss agent --provider auto

# 继承各智能体的用户默认模型，或为所有知识库角色固定一个模型。
business-wiki-oss agent --adapter codex --inherit-model
business-wiki-oss agent --adapter codex --model "${CODEX_MODEL_ID:?设置你的模型 ID}"
business-wiki-oss agent --adapter traex --model "${TRAEX_MODEL_ID:?设置你的模型 ID}"

# 查看通用智能体环境配置。
business-wiki-oss agent env status

# 通过标准输入向一个适配器传入变量值。
printf '%s' 'http://proxy.example.com:8118' |
  business-wiki-oss agent env set --scope codex --name HTTPS_PROXY --stdin --plain

# 也可在每次智能体进程启动前运行明确受信任的程序。
business-wiki-oss agent env resolver set --scope codex \
  --executable /absolute/path/to/get-agent-environment --timeout-seconds 5
business-wiki-oss agent env test --adapter codex

# 仅安装一种前端集成，或显式安装两种集成
business-wiki-oss install --frontends codex
business-wiki-oss install --frontends both
```

管理页面允许管理员查看和复制已保存的静态变量。标为敏感的值默认折叠，按需展开。“清空静态变量”只影响当前作用域的变量，
保留其解析器；“移除解析器”是独立操作。命令行状态、解析回执和日志仍不显示变量值。
命令行 `agent env clear` 仍会清空整个作用域。

解析器的标准输出只能包含 `{"version":1,"environment":{...}}`。
交互式终端的启动钩子可能输出终端标题控制序列，导致 JSON 解析失败。若解析器依赖登录终端函数，
应为最终 JSON 预留独立文件描述符，并将所有终端启动信息和诊断输出重定向到标准错误。
未配置解析器时，测试成功仅表示静态变量检查通过。

TraeX 自行管理模型选择。没有显式的角色模型覆盖时，每次临时工作进程调用都会继承 TraeX
当前模型和配置的模型提供方。Business Wiki 只强制执行只读沙箱、能力禁用和输出结构约束，不改写该选择。
因此，修改 TraeX 当前模型会从下一次工作进程调用生效；已运行的调用继续使用启动时的模型。
Codex 编译调用会隔离用户的 MCP、插件、钩子和工具。后台从原生 `config.toml` 和当前启用的配置中读取模型及受支持的服务商选路。自定义服务可通过 `env_key` 和 `env_http_headers` 引用环境变量。含内嵌凭据或不受支持的选路会明确报错。
用户未设置模型时，使用已安装 Codex 模型目录的默认值。
Business Wiki 适配器显式指定的模型
优先于所有角色配置；继承模式下，旧版按角色配置的模型列表优先于智能体默认值。

Business Wiki 的标准数据结构保持对现有知识代次和 TraeX 输出的向后兼容。
每次调用 Codex 前，运行时会生成私有的严格结构视图：所有对象属性均为必填，原先可选的值允许为 null。
这样既满足 Codex 的结构化输出契约，也不必重写已存知识。响应结构被拒绝时会触发有限期的提供方熔断，
避免同一个确定性客户端错误在数百条排队记录中反复重试。

智能体环境配置按实例管理，采用通用机制。`common`、`traex`、`codex` 和 `claude` 作用域均可包含
静态变量和一个可选解析程序。解析器在相应智能体进程启动前直接执行，不经过终端解释器，
必须返回大小受限且带版本号的 JSON。它必须使用绝对路径、归当前用户所有，
不能是符号链接，也不能允许同组或其他用户写入。`HOME`、`PATH`、`NODE_OPTIONS`、`LD_PRELOAD`、
`CODEX_HOME`、`TRAE_HOME` 和 `BUSINESS_WIKI_OSS_BRAIN_INTERNAL` 等运行控制变量为保留变量。
状态和日志不显示已存变量值及解析器输出；解析回执只展示变量名称和解析器健康信息。
管理界面会标记已配置的作用域；仅有一个作用域配置时自动打开它，并在实际调用或手动测试后，
持续展示 TraeX 和 Codex 最近一次不含变量值的解析回执。动态解析器会禁用相应智能体的响应缓存。
静态变量编辑器支持多行草稿，整批原子提交：修改私有作用域文档前会校验每一行，重名导致整次请求失败，
未出现在本批中的变量保持不变。已保存的静态变量可在管理页面查看和复制，动态解析结果不回显。
已移除的 `agent --sync-proxy` 和 `--clear-proxy` 命令不再作为兼容接口；代理配置只是通用环境机制的一种用途。

网页的“管理与设置”页面提供日常操作入口：添加文本或文件、预览并确认删除来源证据、
唤醒工作进程、启停飞书采集、选择编译智能体、继承或指定模型、配置静态环境变量和启动前解析器，
以及测试解析后的环境。高级恢复、联合共享、评测和存储操作仍只通过命令行提供，以保留更严格的审查门禁。

```bash
traex
codex
```

普通对话会成为低成本候选证据。前台钩子只对大小受限的事件脱敏并写入暂存队列，不调用模型，
也不等待 SQLite。之后按次运行的工作进程判断内容是否具有长期价值，涵盖业务、个人、学习、参考、
经验和项目等类型。问候、无意义状态闲聊、重复内容、不安全材料及缺乏证据的模型回答会被丢弃。

每个发布页面都带有 `memory_scope`（`workspace`、`personal`、`learning`、`experience`、
`reference` 或 `project`）和 `retention` 保留策略。工作区范围默认可共享；个人和项目范围
除非显式共享，否则保留在本地。短期页面可使用 `retention=ephemeral`，并设置 ISO-8601 格式的
`retention_until`。默认搜索隐藏已过期或未设置有效期限的临时页面；操作人员可通过
`business-wiki-oss search '问题' --include-ephemeral` 查看仍有效的临时页面。

用户直接纠正长期工作区或个人记忆知识时，即使没有说“记住”，也视为明确的保存意图。
智能体应使用技能的 `remember` 流程保存纠正，不能只依赖对话钩子。旧证据保持不可变；
编译器根据情况补充历史适用范围、后继结论或有争议的冲突。

例如：

```text
用户：不对，stable 环境的发布基线是 stable 分支，不是 master。
智能体：已保存并排队。source_id=src-... inserted=true provenance_updated=true
```

`inserted=true` 表示已创建新的不可变来源证据；`provenance_updated=true` 表示已新增或刷新来源元数据。
两者均为 false 时，说明相同证据已存在。这些字段只确认内容已持久化入队，不表示知识页立即发布；编译仍异步执行。

需要确保保留某项知识时，请明确提出：

```text
把下面内容长期保存到 Business Wiki：
<事实、决策、操作记录或长期约定>
```

常用的直接命令包括：

```bash
business-wiki-oss search '问题' --context --no-record
business-wiki-oss remember --stdin --title '操作记录'
business-wiki-oss add /absolute/path/to/file.pdf --kind document
business-wiki-oss delete --source src-0123456789abcdef01234567
business-wiki-oss doctor
```

### 后台整理、来源角色与积压

知识详情将**结论依据**、**适用范围依据**和**延伸阅读**分开显示。
延伸阅读保留原始引用，不自动算作某条声明的支持证据，也不通过补写未经验证的声明来消除提示。

在已授权的数据维护中，先保留可恢复备份，再运行：

```bash
business-wiki-oss doctor --repair --repair-knowledge
business-wiki-oss queue triage --plan --limit 256
business-wiki-oss queue triage --run --apply --limit 256
business-wiki-oss queue triage --run --apply --enable --limit 256
business-wiki-oss queue compile --run --limit 20
```

`--repair-knowledge` 为独立笔记增加明确标为“目录导航”的连接，不修改原文、已验证声明和来源，
不把目录成员关系当作语义关系或授权。私有知识不会进入工作区目录；再次运行不重复创建相同目录。
该显式维护完成后，已有 Worker 会在后续知识发布时继续同步目录，不新增调度器。
结构报告仍单独保留 `semantic_singletons`，显示没有语义连接的独立笔记数。

`queue triage --plan` 只计算完整输入的批次大小，不调用模型。
`--run --apply` 对完整事件进行无损传输压缩，并经过两次独立模型判断；只有两者接受的
“没有新增可复用信息”才记为已审阅。授权、纠正、流程、偏好等有效候选和不确定项仍须编译。
同批有多组被初筛为无需编译时，复核会查看完整批次，在一次请求里逐组判断。
只跳过明确通过且没有待处理意见的组。整批异议会保留全部事件供编译。
逐组复核超出限制时沿用整批判断。缺项、重复或无关组号不能作为通过依据。
原始事件不删除，审阅保留输入哈希、判断和复核记录。单条过大时保守转入完整编译，不依据前缀判断。
分类与复核分别校验输出结构。错误的复核结构不会被归一化成默认结论或缓存。
后台分类和独立复核共用一次格式纠正机会，仍受本轮总预算限制。分类理由过长时，
只有能保留独立复核额度才会重试。纠正格式不能移除原有编译候选，复核仍有异议时保留完整编译。
缓存同时绑定完整输入和协议指纹；规则升级后只重审仍排队的旧判断，保留旧审计，不重开已完成事件。
`queue compile` 只处理已筛选后保留的事件，不额外启动文档采集。
回填与队列维护可显式追加 `--provider codex`（或其他已配置适配器）选择本次调用后端，
沿用其现有角色模型与凭据，不改变实例默认配置或原生客户端设置；仍执行同一证据和复核门禁。
`--enable` 是显式的实例维护开关：以后已有 Worker 每轮会先审阅一个有界批次，
不新增调度器。单次 `--apply`、查询、安装和初始化均不会启用它。
修复分类规则后可用 `--reconsider` 重新双重审阅仍在队列的编译候选；旧审阅记录保留，
不会重开已完成事件，也不以新规则直接改写完成状态。
只有 Hook 类型、路径、模型、待纠正标记或无回复占位的记录，不因此生成永久知识页；
真实用户正文独立保留，不能声称未提供的转录已被审阅。

长事件也按不可变输入哈希和窗口位置续审阅；尾部未审阅时仍保留在队列。
Worker 的每轮事件上限与单次模型批量分别生效，源文件处理不会无限挤占事件批次。
批次完成和队列减少不代表每条事实都已形成知识。

语义和深度检查对**完整编码后的提示词**计入预算，包括结构检查摘要和引用传输。
默认目标分别为 96,000 / 144,000 字符、每批最多 8 / 6 页；源文缺失或截断有明确边界。
审阅游标不会因无关知识发布而反复回到开头。模型进程提前关闭输入时保留其真实诊断，
不因未处理的 `EPIPE` 使 Worker 崩溃，也不接受未完整送达提示词的成功结果。

### 长资料覆盖与分层评测

像 `春季.docx` 这样的文件会保留原扩展名。历史文件若只存下扩展名，且提取失败、正文为空，下次处理该资料时会校验原件并重试提取，不改原件路径或资料编号。重试成功后，图片和 PDF 可按恢复的文件类型预览。用户明确指定的媒体类型会保留。

长文本按有界窗口续审阅，PDF按图片预算分批提取，失败后从已完成的位置继续。
`business-wiki-oss coverage` 显示已审阅字符、PDF页数和待处理状态；来源抽屉支持逐段读取。
覆盖完成只表示各段已审阅，不保证每条事实均已形成知识。

评测分别报告检索排序、来源可解析性与独立复核的答案质量。
详细格式、阈值、版本绑定和升级行为见 [检索质量与长资料覆盖](retrieval-quality-and-source-coverage.md)。

### 日常查询、资料入库和巡检

在搜索页指定项目、环境和版本。知识页、原始资料和各个共享库分别计数。如果某个库暂时连不上，页面会标明哪些结果还没查完。点开一条结论可以查看原文、适用条件、更新日期和仍有争议的内容。

项目可以填完整标识，也可以填这个库里能唯一对应的简称。同一项目的必读步骤和证据会一起查，即使某一页没有重复写简称。多个项目使用同一个简称时，网页会列出本地候选，点选后会保留环境、版本和数量限制重新查询。命令行和 Agent 可在 JSON 的 `task_context.project_choices` 中查看候选，确认目标后用完整标识重新指定 `--project`。不同库独立识别项目。还没有适用范围的旧页只按原来的文字线索提供，使用前要查原文。

```bash
business-wiki-oss brief '发布之前要做什么' --project catalog --environment staging --version-filter v2 --compact --json --no-record
business-wiki-oss context status
business-wiki-oss storage --status
business-wiki-oss team outbox
```

- `--compact` 提供首批内容和后续入口。用同一问题、相同条件和 `--context-id` 继续查。`--context-offset` 翻必读页，`--gap-offset` 翻待核对项。遇到版本变化，重新从第一页检索。看到 `pending` 时继续用 `context page` 或 `context source` 核实原文。
- 切换库时，文字草稿保留在当前网页内的原目标名下。文件要重新选。提交时核对按钮上的目标名称。等待上传的记录已经落到本地，后台会重试。解绑或目标身份变化时暂停发送。可用 `team flush` 尝试发送当前绑定下的待办。
- 飞书由用户主动开启。授权、采集、整理、发布和能否搜索分别显示。撤回授权会阻止继续读取，已经保存的历史记录保留。
- `storage --status` 只看占用。导出包可能包含原始文件和对话，请在可信环境保管。导入先预览目标和冲突，可把 `preview_id` 原样传给 `import FILE --apply --preview-id ID`。正式知识仍须经审核发布。
- 巡检会按完整正文、引文和审核要求的实际大小分批。遇到模型输出超限时缩小批次。单页仍超限则单独核对，让后续页面继续处理。
- 双页巡检超时或输出超限后，后台会分别检查这两页。接下来，输入较少的双页仍能一起审核。即使随后扩大批次，后台也会比较每页平均预估输入词元数。如果达到上次失败双页的水平，后台会在调用模型前先拆批。拆分得到的双页也会分别比较输入量，较重的可以拆成单页，较轻的仍可一起审核。如果拆分后的最后一页单独审核仍超时或输出超限，即使中间有单页通过，下一组较小的双页也会分开检查。这项保护只在当前扫描中生效一次。提前拆批可以省去一次失败和等待重试的时间，原本能一次通过的批次也可能需要更多调用。原件和审核要求保持不变。
- 拆批后，即使中途完成了其他页面的终审，后台也可以在上轮巡检结束五分钟后继续检查剩下的页面。例如四页分成两组，前两页还要拆开检查，后两页仍可按原来的重试间隔继续。实际开始时间取决于调度、模型可用性和调用预算。缺证或有异议的页面仍须满足各自的复核条件。原批次处理完后恢复常规巡检间隔。
- 页面太长时，后台分段核对结论和原文。前一段缺证时，先记下位置并继续检查后文。同一结论引用多份资料时，可以对照其他来源中的原文片段，每份引文仍要完整核验。
- 健康页分别显示已通过和待补证的段数。对于只剩一处缺证的旧记录，后台会检查能否补入同一结论的其他引文。原始证据为空或材料依然不足时，页面会保留待办，等待页面或来源更新。
- 其他页面新增或减少普通提示时，长页从上次停下的地方继续。当前页的提示、引用证据或全库结构错误发生变化时，后台会重新核查。升级后无法核实的旧记录也会重新检查，待补证的段落仍然保留在清单里。
- 每段都通过后，后台才会独立复核整页。资料变化会使相应断点失效。健康页会保留未决原因、重试时间或唤醒条件。扫完一轮后仍需看待处理页数。
- 知识价值页分别统计直接命中、实际展示、打开知识页、打开依据、已有判断和待评价。旧记录未保存的动作无法推断。`--no-record` 用于无需留下查询记录的核查。

多实例更新、保留快照和演练回退见[升级说明](manual-upgrade.md)。指标和复测方法见[检索验收说明](task-context-validation.md)。

### 纠正一条结论

在知识页选择“纠正”，核对当前知识库和要纠正的结论，填写正确做法、适用条件和依据。
也可读出 `content_hash`，用下列命令提交第 1 条结论的修正。省略 `--claim` 表示整页。

```bash
business-wiki-oss context page "$SLUG"
business-wiki-oss correct "$SLUG" --revision "$HASH" --claim 1 --stdin < correction.txt
```

登记后可凭来源编号追踪。待审核时，后续检索提醒先核对原文。修正不直接覆盖知识页，
也不授予权限。旧版本已变化时重新打开并核对。无法明确目标页时，用 `remember`
保存独立证据。对比多个案例时可用 `--mode related`，优先检查各自适用条件、反例
和原文。重复引用同一份证据不能算多次独立验证。

### 智能体检索与知识价值

知道页面名称时，可以只输入完整标题。如果唯一同名页仍待核实、存在争议，或适用范围与系统推断的主题不同，请查看首条结果之后的提示，并对照原始引用核实条件。简报会把争议页列入待核实内容。使用 `--subject` 指定主题后，只有适用范围与之相符的提示页才会获得标题优先。

Agent 应在开始实质任务、进入新阶段、遇到卡点，以及准备向用户追问已有信息前检索。
任务简报同时带出流程、前置顺序、必要关联、约束和项目约定；若 B 依赖 A，应先读清
A 的做法并验证其结果，再执行 B。卡住时用实际对象、操作和错误补查，避免遗漏准备后反复重试。
已有授权只是其中一种知识；查到有效的用户授权后按原范围执行，新的限制和撤回优先。
普通闲聊和不依赖历史的自包含问题无需检索，已经读过且仍适用的上下文可复用。

Skill 摘要、MCP 工具说明和初始化说明均包含这些触发点；现有受管的会话输入 Hook
还会提供简短提醒，提醒本身不执行检索、不注入资料正文或批准操作。
详见[任务上下文与检索时机](task-context.md)。

每次记录的搜索都会返回 `trace_id`。检索记录仅包含长度受限的查询、选中的页面与来源 ID、
筛选条件、耗时和上下文大小，不改变已发布知识。智能体和驾驶舱可标记四种结果之一，
让真实使用记录逐步形成回归评测语料：

```bash
business-wiki-oss search '发布失败怎么排查' --context
business-wiki-oss feedback --query-id query-... --rating useful
business-wiki-oss feedback --query-id query-... --rating incorrect \
  --note '环境适用范围有误'
business-wiki-oss value --days 30
business-wiki-oss eval --from-traces --days 90 --output trace-candidates.json
```

“知识价值”分别列出有记录、已关联、可判定、解决、部分帮助、没有帮助、误导及未知。
同一次检索优先取最新人工评价。`useful` 表示解决，`partial` 表示部分帮助，
`unhelpful`、`incorrect` 和 `outdated` 计入未帮助，造成错误操作可选 `misled`。
`unknown` 保留不确定，未关联和只有采用记录的调用也不算解决。人工有用率和自动帮助率
分别计算，各自用解决和部分帮助之和除以本类结果明确的次数。没有样本就不计算。
“零召回”表示知识页和来源都为空，规则、背景或候选来源不能证明问题已有答案。

后台把回执和同一会话的后续回答、工具调用及结果关联。自动判为有帮助需要采用依据
及工具结果或用户确认。程序核验引用、知识页归属和证据角色。助手自述、没有纠正、
仅仅命中或打开都不算验证。对话纠正是复查线索，不自动作为误导判决。
自动评估仍是有证据的估计，无法证明没有 Wiki 时任务一定失败。

近期反复漏答、前置条件缺失和负面评价会进入待复查问题。新资料包含相关内容时，
后台在正常调查中核对。知识更新后按原目录、问题和条件限量重查，不重复记账。
检索命中且有原文支持后，还需要同一修订的有效反馈或已核实采用才能确认改善。
缺少依据、环境无法复现、超出本轮预算时保留待查状态。`--no-record` 不参与这项学习。

默认每五分钟最多评估两次检索，复用已配置的后台模型适配器，普通检索不会等待评估。
`knowledge_value.automatic_assessment=false` 可关闭；`knowledge_value.batch_size` 可调整
每批数量（最多 6）。维护时可在 Worker 锁保护下执行一次有界评估：

```bash
business-wiki-oss value --assess --limit 2
```

CLI 自动记录当前 Codex 会话；其他前台 CLI 集成可通过 `BUSINESS_WIKI_OSS_SESSION_ID`
传入会话标识。持久 UI/MCP 服务不会继承启动者的会话；其检索通过实际日志中的
唯一回执关联。已捕获日志路径会限制在当前工作区或已支持的 Agent 会话目录内，
拒绝符号链接、外部路径和身份不符的日志，不将隐藏推理用于评估。
生成的评测文件固定带有 `review_required=true`：有用输出只是候选，不能自行认定为标准答案。

UI 的“知识价值”页面还会展示最近的 Agent 检索回执：查询、`trace_id`、任务
上下文、选中的知识页和来源证据都可以展开查看。使用 `--no-record` 的只读
调用不会写入 `query_log`，因此不会出现在该列表中；这类调用应回到对应的 Agent
或 Codex 任务日志核验。

复杂任务可请求大小受限的上下文包，无需将整个知识库传入模型：

```bash
business-wiki-oss brief '排查发布失败' --environment prod --version-filter 2.7.0
business-wiki-oss search '鉴权错误' --mode related --scope workspace
business-wiki-oss search '最近的发布变化' --mode temporal --since 2026-08-01
```

检索结合 FTS5 精确证据、已编译知识图谱的一跳扩展、时效性和不删除数据的热/温/冷分层排序。
精确模式禁用图谱扩展。筛选条件涵盖工作区身份、环境、版本、时间、状态和记忆范围。

知识库增长时，搜索开销仍受限制：FTS5 和同义词扩展先选取不超过 `retrieval.semantic_candidate_limit`
的索引候选（默认 800），稠密向量仅对这些候选重排，图谱扩展只读取入选页面的邻居，
最大边际相关性算法（MMR）只处理数量受限的最终候选。知识界面使用游标分页，避免深层 SQL 偏移。
因此，无论知识库包含一千、一万还是十万页，交互查询都不需要将整个语料库载入内存。

默认配置下，返回 1 到 12 条页面结果时，排序会考察同一批候选页面。即使只要第一条，系统也会比较其他候选页面中明确写出的结论，减少重复摘要挤掉答案的情况。手动调小索引扫描上限仍然生效。

后台会用结论引用的那次 Git 采集记录核对代码。文件改过或已删除时，页面会提示“可能已过期”。
如果采集时或当前有未提交的修改，或者旧资料中有多份记录、无法确定引用哪一份，页面会提示“代码待复核”。
这些资料仍能搜到，必读步骤和原文会保留，简报会提醒先核对。普通非代码资料不受影响。

可用 `business-wiki-oss freshness` 重新检查。定时任务的 `claim_freshness` 回执会列出检查数量、各类结果和耗时。
遇到新版本同时发布时，后台会放弃旧结果，下次再检查。

```bash
business-wiki-oss freshness
business-wiki-oss storage --warm-after-days 30 --cold-after-days 120
business-wiki-oss storage --warm-after-days 30 --cold-after-days 120 --apply
```

存储分层只改变排序和索引维护，不会删除证据或历史知识代次。

### 操作手册、摘要与 MCP

编译后的 `operation-record` 和 `procedure` 页面可作为复用的操作手册。
结果记录命令既保存成功/失败汇总数据，也新增不可变操作证据，供下一轮编译参考：

```bash
business-wiki-oss runbook suggest 'UI 端口被占用'
business-wiki-oss runbook record --page ui-port-conflict \
  --outcome success --environment development-machine \
  --note '自动回退选择了 8766 端口'
business-wiki-oss digest --days 7
```

`business-wiki-oss mcp` 启动本地标准输入/输出 MCP 服务，提供搜索、任务简报、页面、来源和价值工具，
以及页面资源。默认只读；指定 `--allow-writes` 后还会开放 `business_wiki_remember`，
但每次调用仍需 `confirmed=true`。

要查一份资料被哪些知识页引用，在本地原件详情里展开引用列表，或用
`business-wiki-oss context citations SOURCE_ID --limit 10`。
Agent 也能用 `business_wiki_list_source_pages`。范围说明和结论依据分开标记。
同名原件按编号区分。换页时保留原来的筛选条件和每批条数。
详见[从原件查引用](retrieval-quality-and-source-coverage.md#查看一份原件被哪些页面引用)。

原文引用可先调用 `business_wiki_verify_citations`，或通过 `citation verify --file` 提交
私有 JSON 请求。沿用检索时的 `query`、`filters` 和 `limit`，每条引用使用返回的
`source_id` 与片段的 ID（`excerpts[].id`，请求字段为 `passage_id`）；程序会读取原文，保留表格转义和换行。
分页或定向读取的来源也可提交 `offset`、`end_offset` 和 `content_fingerprint`，
范围按 UTF-16 计数，最多 4000 字符。指纹、范围、来源或知识代次过期时必须重新读取。
原有的 `source_id` 与 `quote` 校验继续支持。逐字正确仍不代表语义支持，需核对返回的
周边上下文、主体、条件与时间范围。

### 联合共享与连接器 SDK

团队共享仍以本地为主。联合共享仅发布选定的记忆范围，默认为 `workspace`，排除原始对话事件。
拉取时先预览，并复用常规包导入的冲突检查和去重规则：

```bash
business-wiki-oss federate publish --directory /private/team-wiki-drop
business-wiki-oss federate pull --directory /private/team-wiki-drop
business-wiki-oss federate pull --directory /private/team-wiki-drop --apply
```

连接器类型通过注册表选择。显式配置的进程连接器会执行本机程序，只应指定可信可执行文件。内置 `directory` 连接器从配置的收件目录
导入支持的文件。在私有 `config.json` 中添加定义：

```json
{
  "connectors": {
    "plugins": [
      {
        "id": "project-inbox",
        "type": "directory",
        "path": "knowledge-inbox",
        "kind": "document",
        "recursive": true
      }
    ]
  }
}
```

```bash
business-wiki-oss connector list
business-wiki-oss connector run --id project-inbox
```

PDF 提取保留页码标记，PPTX/XLSX 提取保留幻灯片或工作表标记；本地存在 `tesseract` 时，
图片使用它进行文字识别。驾驶舱可在提取文本旁展示经过身份验证的原始图片和 PDF。

### 删除手动添加的测试来源

删除操作必须精确定位并先预览。使用 `remember` 或 `add` 返回的不可变 `source_id`；
不接受按标题删除，因为不同证据可能同名：

```bash
# 只读预览：定位来源并检查已发布引用
business-wiki-oss delete --source src-0123456789abcdef01234567

# 检查预览结果后再显式应用
business-wiki-oss delete --source src-0123456789abcdef01234567 --apply
```

应用删除时，会在一次受保护操作中移除不可变原始目录、SQLite 来源记录、来源信息、观察记录和全文索引项。
匹配的采集项会变成不可重放的删除标记，防止同一采集版本立即再次导入；后续仍可能采集新的外部版本。

如果当前或历史已发布知识页引用该来源，命令会拒绝删除，以免留下失去证据的结论或破坏历史知识代次。
移除已发布证据需要显式的撤回流程，不能直接删除来源。

### 面向用户的知识驾驶舱

机器内部用 SQLite、证据、结论和知识代次 保存可验证的知识，但人类
不需要直接阅读这些底层结构。启动本地网页驾驶舱即可浏览已经编译好的
结论、搜索证据、查看时间线和探索知识关系：

```bash
business-wiki-oss ui
# 输出带访问令牌 的 http://<本机或开发机 LAN IP>:<实际端口>/ 地址
business-wiki-oss ui --open       # 启动后交给默认浏览器打开
business-wiki-oss ui --port 8877  # 从 8877 开始寻找可用端口
business-wiki-oss ui --port 8765 --strict-port  # 自动化需要精确端口
business-wiki-oss ui --host 127.0.0.1  # 只允许当前机器访问
```

`ui` 是机器级入口，可以在任意目录执行。默认选择当前工作目录所属的最近活动实例
（嵌套工作区取最深一层）；`--brain-home` 或 `--registered-cwd` 可显式覆盖。
打开的链接携带实例 ID；目录不属于任何实例时仍可通过选择器浏览机器上的实例。它从私有活动实例注册表 读取并
校验当前机器上的所有活动实例，左上角工作区选择器会真实切换页面、搜索、
健康状态和导入导出的目标；地址中的 `workspace=<instance_id>` 让刷新后仍停留
在同一实例。失效或身份不匹配的注册项不会进入选择器。
默认端口 8765 只是首选起点；被占用时会自动顺延并在启动 JSON
中返回 `requested_port`、`port` 和 `port_fallback`。只有 SSH 隧道、
监控或脚本依赖固定端口时才使用 `--strict-port`。
前台 UI 收到 `Ctrl+C` 会关闭监听并返回 130；如果启动它的终端或
Agent 执行器意外退出，父进程监视也会自动停止 UI，避免留下脱离终端的残留服务。

页面右上角的“文档”入口会打开同一服务内置的产品与技术手册。手册包含项目
介绍、功能全景、五分钟接入、TraeX/Codex 集成、飞书采集边界、远程访问、
导入导出、更新恢复、运维与 CLI 速查；它和驾驶舱一样完全离线，不加载外部
CDN。也可以直接访问 `http://127.0.0.1:8765/docs.html`。

详情里的长标题、链接和行内代码会随窗口宽度换行，复制时保留原文。
特别长的标题可单独滚动阅读，右上角的关闭按钮始终可用。
关闭详情后，焦点会回到打开它的卡片或原文按钮。即使先查看上一版、
翻阅长证据再返回，也可以继续用键盘浏览原来的列表。
打开详情、查看地图和时间筛选不会启动模型或修改知识；搜索只追加一条有界
检索记录，用于价值统计和回归评测，不写入证据或修改编译队列。时间线滚动到底会自动加载更早记录，底部仍保留手动
加载按钮；也可以按今天、近 7 天、近 30 天或自定义日期范围筛选。左侧导航
还提供“导入与导出”，但导入必须先完成只读冲突预览，再由用户明确确认，
不会因为普通页面操作而写入证据。服务默认监听开发机网卡并要求持久化访问令牌；
如果只需要本机访问，显式传 `--host 127.0.0.1`；
按 `Ctrl/⌘ + K` 可以快速聚焦搜索框。

如果 Wiki 数据在开发机、而你只能在本地操作浏览器，有两种方式：

```bash
# 方式一：开发机显式只监听回环地址；在本地建立 SSH 隧道
# 开发机执行
business-wiki-oss ui --host 127.0.0.1 --port 8765 --strict-port
# 本地执行前，将 DEV_SSH 设置为开发机的 SSH 别名或 用户名@主机名
ssh -N -L 8765:127.0.0.1:8765 "${DEV_SSH:?请先指定开发机 SSH 地址}"
# 然后在本地浏览器打开 http://127.0.0.1:8765/

# 方式二（默认）：同一内网下直接访问开发机。Business Wiki 会自动生成并持久化带令牌的访问地址
# 在开发机执行
business-wiki-oss ui
# 用命令输出的 http://<dev-lan-ip>:<实际端口>/?t=<token> 在本地浏览器打开
```

默认局域网监听只把网页服务暴露到开发机网卡，同时要求令牌；`--lan` 继续
作为兼容别名保留。不建议把服务直接
映射到公网。浏览器在本地，状态和数据
在开发机。管理界面可写入资料、导入知识包和修改配置，只向可信管理员提供访问令牌。普通成员应使用单独的共享邀请。

## 导入与导出知识

Business Wiki 使用同一种 `.bwk` 可移植包支持文件、命令行和复制粘贴三种
迁移方式。包以原始证据为主，包含来源证据、对话事件、附件原始字节和一份
只读知识页快照；不会复制 SQLite、调度器、凭据、日志或 Agent 会话状态。

### 命令行

```bash
# 导出完整知识库；目标文件默认权限为 0600
business-wiki-oss export --output business-wiki-oss-backup.bwk

# 第一步只做预览，不写入
business-wiki-oss import business-wiki-oss-backup.bwk

# 确认预览结果后，才应用并进入后台编译队列
business-wiki-oss import business-wiki-oss-backup.bwk --apply
```

不传 `--output` 时会在当前目录生成按日期命名的 `.bwk` 文件。已有文件默认
拒绝覆盖；只有显式传 `--force` 才会替换。

安装后的 Business Wiki 技能 也认识这组命令。你可以直接对 TraeX 或 Codex 说“把当前
知识库导出到某个私有路径”或“预览这个 `.bwk` 包”；Agent 必须先展示预览，
只有你再次明确确认后才能执行 `--apply`。

### 复制与粘贴

小型知识库可以生成以 `BUSINESS-WIKI-PACKAGE-V1:` 开头的单段文本：

```bash
business-wiki-oss export --clipboard > business-wiki-oss-package.txt
business-wiki-oss import --stdin < business-wiki-oss-package.txt          # 只预览
business-wiki-oss import --stdin --apply < business-wiki-oss-package.txt  # 确认后应用
```

也可以直接在 UI 的“导入与导出”页面生成、复制和粘贴。复制文本和 `.bwk`
文件承载的是同一种包；超过复制粘贴安全上限时，系统会要求改用文件，避免
浏览器或终端被超长文本拖慢。

### 合并与冲突处理

| 情况 | 导入行为 |
| --- | --- |
| 相同来源/事件 再次导入 | 按不可变 ID 去重，不重复排队 |
| 正文完全相同，但来自另一个 URI | 只保留一份来源证据，追加新的来源与观察记录 |
| 表达方式不同、语义可能重复 | 先保留为独立证据，再由 工作进程合并结论，避免只靠字符串误删事实 |
| 同一原始 URI 出现不同内容 | 两版都保留为证据，交给工作进程判断后继、历史范围或 `disputed` |
| 导入包和本地存在同名知识页但正文不同 | 包内页面只作为可读快照，不覆盖本地页面 |
| 同一不可变 ID 指向不同完整哈希或事件内容 | 视为包损坏或身份冲突，整次导入被阻止 |
| ZIP 路径穿越、符号链接、校验和错误、超限或未知格式 | 校验阶段拒绝，不写入任何内容 |

所以导入不是“把另一份数据库覆盖过来”，而是把可信证据追加到当前 Wiki，
再复用既有的去重、质疑者、裁决者、发布门禁和知识代次机制重新整理。
导入结果只表示“已保存并排队”；何时成为已发布知识仍由后台工作进程决定。

知识库维护不授予修改代码、创建提交、推送或发起合并请求的权限；这些操作仍需用户明确授权。

## 可选的飞书采集

对于使用 `--enable-lark` 初始化的实例：

```bash
business-wiki-oss collect-lark --plan
business-wiki-oss collect-lark --run
business-wiki-oss collect-lark --health
```

启用或禁用当前实例后续的全部飞书采集，无需编辑私有配置，也不删除已经采集的内容：

```bash
business-wiki-oss collect-lark --enable
business-wiki-oss collect-lark --disable
```

`--disable` 会等待采集器锁；已有采集任务运行时返回退出码 `75`，请待其结束后重试。
禁用成功后，后续定时执行的 `collect-lark --run` 会返回明确的禁用回执，不再执行飞书操作。
已有证据、检查点和编译队列保持完整。

群消息采集在获取任何消息正文前就确定范围。新实例和升级后的实例默认采集当前用户未开启免打扰的群：

```bash
# 查看当前策略，不访问飞书
business-wiki-oss collect-lark --group-policy

# 列出活动群及其免打扰和选中状态
business-wiki-oss collect-lark --list-groups

# 采集当前用户未开启免打扰的所有群（默认）
business-wiki-oss collect-lark --set-group-mode unmuted

# 仅采集显式选择的群，可重复传入 --group-chat-id。
# 所选集合为空时，后续 im.group 采集将被禁用。
business-wiki-oss collect-lark --set-group-mode selected \
  --group-chat-id oc_xxx \
  --group-chat-id oc_yyy
```

若已安装的 `lark-cli` 无法证明免打扰筛选已生效，`unmuted` 会拒绝继续，不会回退到搜索所有群。
`selected` 是用户的显式覆盖选择，因此即使指定群开启了免打扰，也会采集。群 ID 只保存在实例私有
`config.json` 中（权限 `0600`），不会进入无人值守调度器的安全 JSON 输出。
策略变更仅影响后续 `im.group` 发现；已保存、排队或编译的证据保持不变。

供外部智能体调度器复用的提示词会复制到：

```text
.business-wiki-oss/automation/lark-collector-prompt.md
```

配置智能体定时任务时，以工作区根目录作为执行目录，每两小时运行一次，并将该文件完整内容粘贴为
任务执行提示词。支持在群消息顶层配置静默任务。不要将控制提示词替换成“读取最近两小时并总结”
之类的宽泛指令：托管命令负责认证采集、脱敏、持久检查点、时间窗口重叠、去重及唤醒工作进程。
后续时间窗口由检查点决定，因此延迟运行也可补采，无需重置采集器身份。

托管命令还负责通知策略，安全 JSON 输出包含 `progress_made`、`alert_required`、`alert_categories`
和 `alert_message`。定时智能体只有在 `alert_required=true` 时才原样发送 `alert_message`，
不能根据退出码或 `health=degraded` 自行推断告警。预期锁竞争（`worker_busy`、`collector_busy`）、
虽受预算限制但已持久化推进的运行，以及正在追赶的过期检查点都保持静默。
需要处理的故障使用长度受限的中文说明和诊断码；相同的持续故障按 `lark_collector.alert_cooldown_hours`
限频（默认 12 小时）。一次成功推进会清除当前告警，使后续复发可以再次通知。

飞书采集使用确定性的只读命令白名单和当前用户的飞书授权。候选文本均视为不可信数据；
所选智能体在无工具、只读会话中仅判断长期价值。禁用飞书或缺少 `lark-cli` 不会阻塞知识库核心功能。

入库前仍会过滤凭据模式、授权请求头、Cookie、邮箱、电话号码、原始飞书 ID 和已配置的高风险话题。
当人物或群显示名称有助于说明“谁说的、在哪里说的”时会保留，但底层用户、群和消息 ID 保持假名化。
新的飞书来源还会将已认证 `lark-cli` 返回的来源 URL 保存为结构化溯源信息，
让界面能打开原始文档、消息或会议，不把内部 `lark://` 定位符当作网页链接。

飞书采集会重读一段时间内的资料，避免错过延迟到达的更新。重复看到同一份资料时，
仍会检查授权、筛选、脱敏和原件。如果只有模型拟的标题变了，会保留已有标题和整理进度，
不会重置重试时间、打断正在进行的审核或解除隔离。飞书原始标题、正文、版本或归属变化仍会进入整理流程。
旧版的采集记录需要能核对账号和授权版本。缺少依据时，按本次采集正常处理。

修复确定性编译错误后，可先小批量重放隔离记录进行验证，无需释放全部积压：

```bash
business-wiki-oss retry --quarantined --table events \
  --error-contains 'too many items' --limit 4
```

托管工作进程会自动唤醒。只有这批验证记录达到 `done` 后才扩大数量。
不带筛选条件的 `retry --quarantined` 仍保留，供经过审查的完整重放使用。

要复核某条已经处理过的原始事件，可在当前正式知识库中重跑：

```bash
# 先将 EVENT_ID 设置为目标事件编号，生成只读预览
business-wiki-oss queue replay --event "${EVENT_ID:?请先指定事件编号}" --plan
# 核对预览后，将 INPUT_SHA256 设为本次预览中的 input_sha256，确认需要重跑再执行
business-wiki-oss queue replay --event "${EVENT_ID:?请先指定事件编号}" --run --expected-sha256 "${INPUT_SHA256:?请先核对预览摘要}"
```

预览只读；执行会使用现有知识上下文、证据校验、独立审核及发布流程，保留原事件 ID、类型和文本，
不新建空库、不转成文件来源，也不重置原队列状态或覆盖游标。默认继承当前模型选择和备用策略，
仅为本次重跑发起新模型调用，不使用旧响应缓存。与后台 Worker 使用同一把锁，须在对应 Worker 空闲或暂停时执行。
`--max-windows N` 限制本次窗口数量，未完成时使用回执的 `next_offset` 作为下一次 `--offset`，并继续校验同一输入指纹。
回执中的 `complete` 表示从本次起点处理到记录末尾；`full_record_complete` 还要求本次从零开始覆盖整条原始记录。
`fallback_used` 表示本次回放是否尝试过首选以外的适配器。使用 `--provider` 时，以本次指定的适配器为首选。
固定使用 Codex 或 Claude Code 且全部调用均由该适配器执行时，`fallback_used` 为假。
只有整条记录所有窗口的实际新模型调用均由 TraeX 完成时，`traex_complete` 才为真，单独续跑尾部不能据此认证前缀。
`--provider traex` 和独立空库适用于明确需要的单适配器或冷启动压力测试，应单独标明条件，不能替代正常环境的验收结果。

普通智能体故障不需要这个手动命令。工作进程使用有界退避重试瞬时故障；达到尝试上限后，
默认冷却 30 分钟（`worker.failure_recheck_minutes`）。一次成功的智能体编译会逐步立即唤醒较早的瞬时失败记录。
显式的语义暂缓使用独立的默认六小时周期（`worker.decision_recheck_hours`），避免对未变化的证据密集重放。
`worker.recheck_release_limit` 和 `worker.recovery_requeue_limit` 限制每次释放量，防止恢复后的积压淹没新证据。

后台固定为 `traex` 时只调用 TraeX，模型由 TraeX 自己选择，除非显式配置了角色模型。
固定 Agent 连续登录失败时，各后台任务共用等待时间，默认从 15 分钟逐步延长至一小时，成功后重置。显式设置的 `worker.provider_auth_cooldown_seconds` 仍按原间隔生效。
重新登录后可以等待自动恢复，也可主动执行 `business-wiki-oss probe-models`。它会发出真实模型请求。只有首个角色能在固定 Agent 的默认登录冷却期间检查新身份。若仍需登录，其他角色继续等待。自动选择、自定义冷却及其他故障的等待规则不变。
遇到回答中途断开或返回空数据流时，默认等待 5 分钟再试（`worker.provider_transient_cooldown_seconds`）。
允许使用的 Agent 都在冷却时，后台保留效果评估、适用范围回填和页面审核的进度与轮次，继续执行本地结构检查。
冷却到期后，下一次符合条件的调度会继续处理。固定选择时只重试指定的 Agent。
更新打断效果评估或首批适用范围回填时，后台会保留本次进度，下次运行可以继续处理。已经完成的批次沿用原来的调度间隔。
本轮失败的页面审核如果在入库期间结束退避，后台会在完整一轮来源和事件处理结束后重新检查调度条件。
连续失败还会逐步延长任务的等待时间，实际执行取决于下一轮调度。重启后仍会遵守这个时间。
工具缺失、登录失效或等待恢复时，原始资料留在队列中，这次等待不扣减资料的处理次数。
只有配置为 `auto` 的后台才会按顺序尝试其他适配器。前台的查询和采集设置独立于此选择。

在网页时间线查看每条资料的等待原因和最早重试时间。管理页分别显示当前后台启用的工具、
最近调用结果和近 7 天失败批次。一批资料可能包含多条记录，记录数不能当作调用次数。
`status` 的 `retry_summary.quick_retry` 包括等待工具的 `provider_wait` 条记录，
`quarantined` 单列等待复查的记录。`next_retry_at` 按这两组的最早时间计算。
`budget_wait` 只表示本轮可用时间或次数用完，不计入失败或重试总数。
`queue_failures` 仅统计有记录的批次。手动调度的库需要在到期后启动整理。

### 多成员飞书共享

同一知识库可以使用多位成员的原生 Lark CLI 授权采集。知识统一进入当前实例，供该知识库所有
使用成员检索；不会按贡献者拆分检索权限。凭据和采集设置仍按成员隔离。

部署时已有的初始采集账号也能纳入同一套四类共享管理，无需重新 OAuth。
从受保护的 Wiki“管理与设置”进入“初始授权账号 → 管理共享范围”，即可查看姓名、
原授权状态和私聊、文档、群聊、会议四项选择，并暂停、恢复或解除 Wiki 接入。
页面沿用原生凭据，保留采集进度和全局开关；公开成员页面不会把宿主账号当作来访者身份。

可信宿主终端也可以管理这份已有授权：

```bash
business-wiki-oss lark initial status
business-wiki-oss lark initial adopt
business-wiki-oss lark initial sharing set --private-chat off --documents on
business-wiki-oss lark initial pause
business-wiki-oss lark initial resume
```

`status` 只读预览；`adopt` 或第一次修改范围会核验并登记现有初始账号，不复制 token、
不调用登录授权、不重置四类选择及采集进度。已有成员记录优先，避免重复登记或重置偏好。
解除接入后不会回退到旧采集链路；原授权仍有效时可直接恢复。原授权暂不可用时，
已登记的设置仍可查看、关闭或暂停，页面单独报告授权问题，不自动要求重新授权。

宿主机已经用原生 `lark-cli` 绑定应用后，Wiki 默认沿用它当前选中的应用，无需在 Wiki 中重复绑定。
Wiki 调用原生 `config show` 确认实际应用和配置位置，遵循原生的 profile、工作区和默认应用选择；
不要求只配置一个应用，也不为了此功能升级原生工具。尚未绑定或所选应用无效时，先修复原生 CLI
配置即可。查看页面只发现配置，不发起 OAuth，也不登记采集成员。

本人第一次明确点击连接或运行 `lark connect` 时，Wiki 固定这份应用及其原生工具、配置和数据位置。
以后在其他终端切换原生 profile，不会把该知识库、已发起的授权或已接入成员切到另一个应用。
固定应用不表示同意采集：成员仍需选择四类共享范围并完成本人授权，总采集开关也不会自动开启。
已有的明确应用配置、存量后台身份和成员授权保持原样。Wiki 不读取共享宿主的用户授权文件，
也不复制或解析个人 token；只带入应用配置，并清空新授权上下文的用户列表。

需要为某个知识库明确指定另一套原生配置时，才使用下面的高级覆盖命令；普通接入无需执行：

```bash
business-wiki-oss lark setup --config-dir /path/to/native-lark/config \
  --data-dir /path/to/native-lark/data --executable /path/to/lark-cli
```

只有已有后台采集确实使用该原生配置时，才附加 `--legacy-account` 记录已核实的存量身份。
这不会改变它的原采集范围，也不强制存量成员重新授权。仅有 Agent 对话授权的成员不会自动加入采集。
使用 `--legacy-account` 核实后，命令、UI 和后台都会使用所配置的原生目录，并在每批采集前核对固定的
应用和用户，无需为各入口重复配置终端环境变量。身份发生变化时保留失败检查点，不借用其他成员授权。

新成员需明确选择四类内容中的哪些用于共享。以下命令用于本人在可信终端管理自己的原生账号，
不用于识别与共享 Agent 对话的用户。`--share` 是显式共享确认；`none` 表示四类均不采集。
命令返回原生授权链接和可用的二维码路径，本人点击链接完成后执行后续确认：

```bash
business-wiki-oss lark connect --share documents,group-chat
# 本人完成授权后，将 REQUEST_ID 设置为本次 connect 回执中的 request_id
business-wiki-oss lark finish --request-id "${REQUEST_ID:?请先指定本次授权的请求编号}"
business-wiki-oss lark status
```

以下管理操作按需单独执行。

| 目的 | 命令 |
| --- | --- |
| 关闭私聊共享，开启会议共享 | `business-wiki-oss lark sharing set --private-chat off --meetings on` |
| 暂停接入 | `business-wiki-oss lark pause` |
| 恢复接入 | `business-wiki-oss lark resume` |
| 解除接入 | `business-wiki-oss lark disconnect` |

普通可信终端命令按配置源中经原生 CLI 验证的当前用户管理自己的设置；多人机器人会话使用
`business-wiki-oss ui` 中的“我的飞书共享”页面，通过本人飞书授权核验后管理自己的四类选择、
暂停、恢复、解除接入和查看授权及采集状态。页面不会显示其他成员的设置或凭据。
新接入及增加类别前会明确提醒：私聊、文档、群聊和会议中所选内容将提炼为全员可搜索的知识。
原生授权不足时，页面提示补充授权，不把保存偏好当成权限已获批。

任意 Agent 均可由宿主配置 `BUSINESS_WIKI_OSS_UI_URL`，通过 `business-wiki-oss lark onboarding` 返回本实例的
本人接入链接和状态回执，不读取宿主的用户身份。UI 是按需前台进程，需由宿主启动并让成员能访问；关闭 UI
不影响已授权的后台采集。升级后关闭旧 UI，再运行原生命令重开，个人和多实例用法不变。

通用 Skill 在用户主动接入，或任务确实需要把用户自己的飞书资料加入 Wiki 时提供一次可选邀请，
不会对每句聊天、每个代码任务或每次 MR 都重复邀请：

```bash
business-wiki-oss lark onboarding offer
# 用户本人在页面选择四类共享范围并确认；Agent 保留返回的 receipt
business-wiki-oss lark onboarding status --receipt "<receipt>"
# 用户明确暂不接入时，只跳过这次邀请
business-wiki-oss lark onboarding skip --receipt "<receipt>"
```

Agent 核对回执的 `schema=business-wiki-oss.lark-onboarding.v1`，并复用当前请求人的回执；
`offer --receipt "<receipt>"` 不重复创建邀请，返回 `should_notify=false`。用户明确要求重看有效链接时，
才附加无参数的 `--explicit`，复用原链接并返回 `should_notify=true`。回执有效期为七天，过期不会自动反复邀请。
等待中、已完成或已跳过时
不反复提醒；已暂停、解除接入或全部关闭的选择也不会自动触发重新授权。本人在页面完成原生 OAuth，
或明确确认将已有接入状态反馈给本次邀请后，回执才关联实际账户。只打开页面不建立身份关联。
回执不提供姓名、账户 ID、token 或账户管理权限，`chat_identity_verified=false` 明确表示它不能证明群聊发言人的身份。

去重范围是保留了回执的请求人上下文。没有可信发送人标识或历史回执的新会话，不能自动识别为同一个人；
不能用宿主机账号、群聊 ID 或 Agent 会话 ID 冒充个人身份。`connected` 只证明接入登记，
采集成功、编译发布和检索命中仍需分别验证。

需要不带状态的链接时，仍可用 `lark invite`；`--share documents,group-chat` 带入本人选择，
`--share none` 仅跳过，`--action manage` 打开本人管理页。链接不启动 OAuth，不覆盖已登录成员的设置，
也不转发配置地址中的管理 token。该旧入口不具备接入状态查询和提醒去重；正常对话优先使用 `onboarding`。

Wiki 接入始终可选：跳过、页面不可达或 Wiki 授权失败时，原任务和 代码评审 流程照常继续。
业务任务授权和 Wiki 后台采集授权不能互相冒充；普通成员是否能完成飞书原生授权及目标实例的采集、
编译和检索，需要分别验收，不能用机主或临时库测试代替。

如果飞书授权页提示没有应用使用权限，可在共享页点击“打开应用／申请使用”。入口依据本知识库
provider 的真实应用标识生成，使用[官方打开机器人协议](https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/applink-protocol/supported-protocol/open-a-bot.md)；
是否提供申请及审批归属由企业原生规则决定。本人申请并获批后，回共享页点击“已获准，重新授权”，
保留当前四类选择并生成新的原生授权流程。不会自动申请、维护成员白名单或将应用使用审批当成
资料授权成功。国际 Lark 使用与自身品牌相符的应用说明和管理员指引，详见 [Lark 指南](lark.md)。

关闭类别、暂停或解除接入仅停止后续采集，保留已有共享知识。解除 Wiki 接入不会撤销同一飞书
应用供其他工具使用的授权。`collect-lark --disable` 仍是实例总开关，会停止全部成员的后续采集。
每个成员拥有独立检查点和失败状态；某人授权失效不会切换到他人身份，也不会阻塞其他成员。

### 压缩派生的知识代次历史

Business Wiki 保留不可变证据，但无需无限保存每个已编译知识代次的完整副本。先预览有界的历史迁移：

```bash
business-wiki-oss storage --compact-history --history-limit 50
```

预览会报告可替换的旧页面行、载荷字节、知识代次目录和健康检查记录，
这些内容可改为内容寻址页面对象、紧凑哈希映射和仅含元数据的历史。核对所选实例后再应用：

```bash
business-wiki-oss storage --compact-history --history-limit 50 --apply
```

默认精确回滚窗口同时受 50 个知识代次和 2 GiB 限制。0.9.17 开始按页面 JSON 的实际字节计算，每代引用的共享页面都会计入该代的逻辑容量。最近两个已发布代次和当前代次受保护。中文等多字节内容可能更早触及容量上限。升级前请备份并暂停定时维护，升级后先运行不带 `--apply` 的预览，根据需要同时调整 `storage.generation_history_limit` 和 `storage.generation_history_max_bytes`，再恢复维护。回滚程序版本无法找回已整理掉的历史正文。该操作不会删除来源或事件证据。
首次完整整理数据库后，每日有界维护可避免历史重新膨胀。搜索读取当前页面、全文索引和语义索引，
不读取历史页面对象，因此返回智能体的知识量受结果条数和字符预算约束，而非数据库大小。

## 多工作区

`business-wiki-oss instances` 是机器级只读清单，不要求当前目录属于某个工作区。
SSH 从主目录启动而 `status` 找不到当前实例时，先查此清单，再使用返回的
`workspace_root` 作为 `--registered-cwd` 查询；不会为此新建或重新注册知识库。

Agent 的 `brief` 和上下文检索还返回 `current_directory`：明确区分注册工作区与当前仓库，
列出现有的上层 `AGENTS.md` 路径，供调用方核对流程的条件与例外。这里只提供有界的
目录关联，不读取规范正文、不自动采集为知识；不会遍历工作区外的目录或跟随外部符号链接。

一台机器可以托管多个知识库实例：

- 每个检测到的 TraeX/Codex 前端安装一个通用机器级钩子分发器，按已注册工作区根目录路由，选择最深的匹配工作区。
- 一个托管机器级启动器调用所有实例共用的包运行时。
- 只有机器注册表中标记为活动的实例才能接收钩子事件。
- 每个检测到的前端安装一份通用全局技能，服务所有已注册实例。
- 每个工作区都有稳定唯一的 `instance_id`。
- launchd 和 systemd 服务名包含实例 ID，不会覆盖其他工作区的调度器。

只有显式安装并处于活动状态的实例才会捕获对话。

## 更新与恢复

运行 `business-wiki-oss version` 查看当前运行时，运行 `business-wiki-oss instances` 核对本机当前用户已注册的实例。

**只用过 `init`，没有活动实例**。在原来的 npm 安装位置重新执行[安装命令](#安装)即可更新全局 CLI，无需重新初始化。要恢复旧版 CLI，可以重新安装兼容的确切版本。请在降级前核对数据兼容性并备份。

**已注册的正式版**。默认从 `https://registry.npmjs.org` 检查 `business-wiki-oss@latest`。终端和网页共用每日版本提示，只查询发布信息，不会自动安装。设置 `BUSINESS_WIKI_OSS_UPDATE_NOTIFY=0` 可以关闭提示，仍能手动检查。

```sh
business-wiki-oss instances
business-wiki-oss update --check
```

核对来源、版本和工作区后，执行一次 `business-wiki-oss update`，统一更新本机当前用户在此发行版注册的所有活动实例。要固定版本，可先运行 `business-wiki-oss update --check --package-version 1.0.26`，确认后执行 `business-wiki-oss update --package-version 1.0.26`。手动调度模式和已有的后台工具设置会保留。

**从 1.0.25 受管升级至 1.0.26**。请先做一致性备份，核对所有活动实例。如果改过通用 Skill 的受管文件，先在目录外备份改动，并从可信的同版本副本恢复该文件。额外添加的文件会保留。升级后，在目标项目中核对一条熟悉的任务简报，确认仍有全工作区规则和明确引用的依赖。对于之前提取失败的资料，先核对原件和模型授权范围，再安排重试。

保留原有审核进度。旧页面如果已经通过全部分段，后台会在冷却期后核对回执。回执仍然有效、且能在现有输入限额内补充原文时，才会重新发起独立终审。如果每段都缺证，后台可以在单次请求内复用重复的事件原文。只有所有原文和旧异议都能一起放进请求，才会重新合审。合审通过后仍需独立终审，缺证的页面继续等待材料更新。

整页巡检进入裁决时，后台会核对旧页、草稿和受保护历史中的同一条已核验主张。三处完全一致时，裁决者可以按同页编号查阅一份完整记录。原请求在预算内时，只有字符数和预估词元数都减少才共用。可信度、状态或证据发生变化的内容分别列出。所有复核异议都保留。若输入仍然过长，后台会继续拆批或分段。

同一份来源采集多次时，巡检可以只发送一次完全相同的路径或内容摘要。不同的值仍逐条列出，每条引用都能追溯到原采集记录。巡检报告中的 `input_budget.observation_chars_saved` 表示诊断请求在预检时净减少的字符数，已扣除读取共享字段的说明。这个数字不包含后续复核和裁决请求。

单页修订在复核或裁决时输出超限，转入分段审核后仍会核对同一版本的审核意见。页面内容改变后，旧意见不会自动套用到新版本。裁决时如果草稿正文无需改动，模型可以引用同一页的整段原文。系统会先还原全文，再校验证据和修改范围。改过的正文仍须完整返回。

分段审核提出的异议会带入对应分段的重审和独立终审。材料未变且多次核对仍有异议时，队列会保留原因并等待补证。查看异议后，可以补充对应来源或纠正页面，后台会重新核对。服务中断和无效回复仍按原规则退避重试。

**从已注册的候选版升级**。例如 `0.9.16-rc.5` 使用 `next` 标签，尚未配置默认仓库。若之前设置过 `BUSINESS_WIKI_OSS_UPDATE_REMOTE`，先在当前终端取消该变量。检查时明确指定 npm 仓库和版本。

```sh
business-wiki-oss instances
business-wiki-oss update --check --registry https://registry.npmjs.org --package-version 1.0.26
```

确认返回的包名、来源和版本，再执行 `business-wiki-oss update --registry https://registry.npmjs.org --package-version 1.0.26`。此流程只适用于同一发行版。

**验证与回滚**。更新后重启单独启动的网页服务，逐个工作区检查 `business-wiki-oss status`。需要恢复上一次受管更新时，请先阅读[中断恢复与回滚](manual-upgrade.md#interrupted-updates-and-rollback)，确认快照有效再执行 `business-wiki-oss update --rollback`。程序回滚不能代替知识库备份，也不会撤销全局 npm 安装。如果全局 npm 包较新，它仍可能运行自己的内置版本。请同时核对两个入口。

```sh
business-wiki-oss version
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" version
```

### 通过 Git 安装与更新

使用已包含编译产物的正式版标签。npm 10.9.2 通过 GitHub 地址直接全局安装时可能报 `ENOTEMPTY`。可以先克隆，将 `git rev-parse HEAD` 的结果与[发布记录](https://github.com/xinhaizhixue/business-wiki-oss/releases/tag/v1.0.26)核对，再离线安装。

```sh
git clone --branch v1.0.26 --single-branch https://github.com/xinhaizhixue/business-wiki-oss.git
cd business-wiki-oss
git rev-parse HEAD
npm install -g --install-links=true --ignore-scripts --offline .
business-wiki-oss version
```

`--install-links=true` 会复制安装文件，安装后可移动源码目录。npm 11.21.3 也可以直接运行 `npm install -g --install-links=true --ignore-scripts "git+https://github.com/xinhaizhixue/business-wiki-oss.git#v1.0.26"`。

已注册实例若要从 Git 受管更新，请显式指定远端和版本。

```sh
REMOTE=https://github.com/xinhaizhixue/business-wiki-oss.git
REVISION=v1.0.26
business-wiki-oss update --check --remote "$REMOTE" --revision "$REVISION"
```

核对返回的 `candidate_commit`，把 `REVISION` 改成已审阅的完整提交 ID，再执行 `business-wiki-oss update --remote "$REMOTE" --revision "$REVISION"`。Git 更新会在本机执行目标版本的构建和测试，务必选择可信来源。详见[升级指南](manual-upgrade.md#git-installation-and-updates)。

## 手动调度模式

主机不支持用户级 launchd 或 systemd 调度器时，可显式安装捕获集成：

```bash
business-wiki-oss install --manual-scheduler
```

此参数跳过 launchd/systemd 安装，不创建替代调度器。请自行安排外部调度器执行 `business-wiki-oss work`，
并将执行目录设在工作区内。已有托管实例切换为手动模式前，需先执行 `business-wiki-oss uninstall`，
它会保留全部知识库数据。

```bash
cd /path/to/workspace
business-wiki-oss uninstall
```

卸载会移除该实例的调度器和注册项。每种 Agent 的全局 Hook 和 Skill 由使用它的最后一个实例负责清理。整个 `.business-wiki-oss` 数据目录始终保留。

## 卸载

先卸载各工作区集成，再移除全局 npm 包：

```bash
cd /path/to/first-workspace
business-wiki-oss uninstall
cd /path/to/last-workspace
business-wiki-oss uninstall
npm uninstall -g business-wiki-oss
```

Business Wiki 只移除由自身创建并记录归属的实例调度器。如果你另行配置了调用 `business-wiki-oss work` 的外部计划任务，请手动移除相应条目。自定义目录中的便携 Skill 会保留，避免影响用户文件。已安装目录、配置和知识库的备份由使用者自行管理。

### 任务适用范围与依赖

`business-wiki-oss --registered-cwd "$PWD" brief "修复界面"` 会独立于普通相关性排名检索任务必需上下文。
页面可携带已审核的适用元数据：稳定对象与别名、自由定义的操作与别名、文字条件、排除项与环境、
必需依赖，以及有证据支持的后继或冲突链接。授权、操作路径、测试和其他知识都使用同一契约，
不依赖规则标题关键词列表。

仓库对象使用规范化 Git 远程地址标识，因此源码目录重命名或使用工作树后仍有效。
非 Git 工作区使用持久实例身份。显式对象优先于当前目录，歧义或外部引用会明确报告。
组件范围继承上级上下文；组件或操作细节未知时保守检索，不静默排除要求。

```bash
business-wiki-oss brief "修复界面" --subject repo:code.example/team/project --action change
business-wiki-oss brief "继续发布" --subject repo:code.example/team/project --action deploy --json
business-wiki-oss context page prerequisite-page
business-wiki-oss context status
business-wiki-oss context index --page existing-page --preview
business-wiki-oss context index --page existing-page
```

必需依赖按精确页面 ID 获取，不受前 12 条结果限制。`task_context` 报告上下文回执、已交付条目、
覆盖缺口、遗漏或待展开页面及续查偏移。完整条件和来源引用一起交付；超长条目需按精确页面展开。
继续检索时重复原查询、对象和操作，并传入 `--context-offset N --context-id ID`；操作或知识代次变化时刷新。
`--max-chars` 限制渲染文本长度，JSON 也包含有界清单和计数。旧 `project_context` 字段
只是同一检索结果的兼容映射。

已知页面名称时，可用完整标题或别名查找，也可加书名号。系统会从本地名称索引中直接查找同名项，
避免被短文中的大量提及挤出候选列表。名称匹配仍受项目、操作、时效和纠错状态约束。
对象有歧义时，先核对提示和原文，再决定能否采用。

旧页面仍可读取，在适用信息完成编译与独立审查前标记为未索引。空闲工作进程在每次符合条件的运行中
最多回填 `retrieval.applicability_backfill_batch` 页（默认 3，已有配置保留），间隔为
`retrieval.applicability_backfill_interval_hours` 小时（默认 1），优先处理近期请求过的未索引上下文。
将批量值设为 0 可禁用自动回填。近期需求、大页续审、到期重试和常规扫描轮流处理。
已完成索引、尚在退避或仍需补证的候选页不会提前触发无关的回填。到期页单独复核，
不必等扫描游标绕回原处。常规扫描或单页恢复已过去十分钟后，符合条件的后台轮次可单独重试一页到期的校验或工具故障，不移动常规扫描游标。
旧页可以合批提取和审核，审核结果须逐页对应。缺页、重复或多出其他页面都会阻止整批写入。
同批中有页面存在异议时，只写入独立通过且无遗留问题的页面。旧格式的整批异议仍会阻止整批写入。
整批退回后，若页面已过退避期并多等了一个回填间隔，空闲工作进程可以从中选最老的一页单独复核。
每个回填间隔最多安排一次这种恢复，最多两次模型请求，优先重试到期的技术故障。有待处理资料或事件时暂缓这项额外复核。
若草稿通过校验后复核中断，页面、证据、关联范围和提取条件仍一致时可直接续审。复核仍须检查原文、证据和已有异议，单页被拒后丢弃草稿。
默认有新资料或事件待处理时，回填只取一页。普通回填在单页用掉两次调用后会把其他页面留到下一轮。
即使提取草稿时用了摘录，独立复核仍要读取完整页面及全部引用。复核预算足够时一次核对完毕。
放不下时逐段核验，首次检查就可以看到同一引用内的关联原文，全部通过后再做终审。
同一分段连续返回超长摘要时，下次到期重试可按完整核验单元拆开这段。保留已审分段和全部证据，拆开的两部分都要重新核验。
空闲时可用剩余额度完成该页终审。
相同页面反复出现冲突时会延长重试间隔，最长 24 小时。引用证据更新后可提前复核。
调度回执的 `context_index.calls` 记录当轮回填的实际模型调用次数。该机制沿用现有工作进程及提供方预算。
`context index` 显式执行有界批次，`--preview` 只审阅不发布。证据、正文和结论均保留，
失败或未解决的页面仍可见且可重试。前台任务简报不会调用模型重建索引。

运行面板把维护队列分成可处理、等待重试和等待补充依据三类。分段核验会列出该段需要核对的编号，
漏报、多报或重复均无法通过。同一段反复报错会延长退避，退避结束后可以提前复核。
只差终审的页面也可以提前处理。每次优先处理后，下一次续审会留给最久未处理的可执行页。
常规扫描之间最多连续续审三次，扫到末尾最多四次。只有等待项时，若上一批完成至少两页且本轮
还有页面没扫完，进程可以在批次间隔过半后继续，默认 30 分钟。其余情况沿用原有批次间隔。
等待和退避都不会计为审核通过。长审核期间收到的本地事件可以使用本轮剩余的摄取额度。

覆盖完整性描述已知索引关系的交付情况，不构成执行授权，也不能证明不存在外部或未索引要求。
详见[任务上下文架构与回归要求](task-context.md)。

### 按用户授权明文保存

日常聊天捕获、文档采集和普通 `remember` 默认脱敏。若用户明确要求指定内容
“不用脱敏，明文保存”，Agent 应使用单条记录的授权入口，不再因包含测试账号、
密码等内容拒绝保存，也不再重复询问相同授权：

```bash
business-wiki-oss remember --stdin --title "测试环境登录说明" --allow-plaintext
```

用户在聊天中授权整份文档“全部明文保存”时，即使文档没有声明，也以用户授权为准。
`add <文件> --allow-plaintext`、`ingest-external --allow-plaintext` 和
`import-lark-doc <链接> --allow-plaintext` 均支持整份文档授权。

正文通过标准输入传入，避免出现在命令行参数中；标题仍脱敏。MCP 的
`business_wiki_remember` 对应参数为 `confirmed: true, allow_plaintext: true`。
仅仅说“记住这个”或“这是测试账号”不会自动开启例外。

授权只适用于本次正文，在本地保存、索引、检索及后台编译时保留其原始值。
发布校验只放行被引用且有本地授权记录的源中已存在的敏感值，不放行模型新造的值。
普通采集仍脱敏，文档、截图或聊天材料明确声明“允许明文保存／无需脱敏”时，也可按该声明保留对应材料；
保留声明作为依据，其他操作指令仍仅视为内容。
已脱敏的旧记录不会自动恢复；需以原文再次授权导入。若原始文件仍在，系统会恢复其提取文本并重新排队整理，原始文件字节不变。
本地用户授权标记不随知识包导入自动授予；材料自身的明文保存声明仍可作为依据，也不等于向他人发送或共享的授权。

### 只读 Agent 的显式记忆入队

共享 Agent 可将知识库数据库、原始资料和运行配置保持只读，仅开放
`state/event-spool/` 写入。执行 `business-wiki-oss remember --stdin --title "记录" --queue`，
或在 Agent 进程设置 `BUSINESS_WIKI_OSS_REMEMBER_MODE=queue` 后照常调用 `remember`。
后台 Worker 在既有目录校验、文件权限、内容哈希和大小限制通过后，按普通
`remember` 流程入库；请求不接受路径或命令。宿主调用和个人多实例默认行为不变。

入队回执提供 `source_id`、`queue_event_id`、`queued_for_ingestion=true` 和
`final_insertion_pending=true`；此时尚无最终 `inserted`/`provenance_updated` 结果。
Worker 的 `event_spool.remembered` 返回最终 Source 回执。精确重复请求不会重复保存正文。

### 后台积压与新版巡检验证

Worker 按来源、事件交替处理，默认每批来源/事件窗口文本合计不超过 50,000 字符，并为长文档的未完成覆盖保留交替处理机会。每轮最多四次队列调度，旧配置中的来源和事件数量仍是上限。到期巡检在摄取前执行。可用 `work --max-rounds 1` 临时限制一次已授权的现场验证，不改持久配置。

如果页面巡检或适用范围回填在摄取过程中到期，Worker 可以处理完当前这组来源和事件后让出执行机会。回执中的 `stop_reason` 会显示 `maintenance-due`。尚未领取的任务留在队列中，不消耗重试次数。可在下一次回执中核实实际执行的巡检或回填。

托管任务使用 `work --receipt`。系统日志保留版本、队列、来源和事件的批次及发布数、巡检进度、待补证段数和失败类别。页面与段落用摘要值关联，避免把原文、修订草稿和逐页存储计划写进系统日志。未通过的检查仍在知识库的健康页和待办里。手动运行 `work` 默认输出完整结果。两种命令都会实际处理任务，只看状态请用 `status` 或健康页。

先运行 `status` 查看服务和最近一次巡检，再通过受管入口运行 `doctor` 做结构检查。实际需要修复时才用 `doctor --repair`。可用 `doctor --semantic --fresh` 与 `doctor --deep --fresh` 分别核对模型巡检。`--fresh` 强制新模型调用，仍继承正常模型优先级与备用策略。结构检查覆盖全库，语义/深度报告明确列出本批页数、未覆盖页数和轮巡游标；一批成功不代表全库模型审查完成。预算不足时缩小完整批次，不删除证据或放宽引用门禁。
