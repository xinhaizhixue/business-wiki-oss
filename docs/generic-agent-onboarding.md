# 通用 Agent 的 Wiki 接入

任何能够加载 Skill、调用 CLI 的 Agent 都可以使用 Business Wiki 的检索、显式记忆和可选飞书共享接入。
前台 Agent 无需属于内置品牌列表。原生 Hook 负责可选的自动对话采集与提醒，后台编译适配器负责知识整理，
这两项与前台 Agent 使用通用 Skill 和 CLI 是不同的能力。

简单的独立请求可以直接完成。依赖历史、切换阶段或遇到阻碍时，先在对应目录运行
`brief --json --compact`，复用仍有效的依据。先满足前置条件，再检查 `review` 提示和
待查项。用户对具体结论给出明确修正时，可用 `context page` 核实版本，再用
`correct` 提交证据。只在结果有依据时回传与本次检索对应的 `feedback`。
[检索、纠正和效果评估](guide.zh-CN.md#纠正一条结论)说明了具体操作。

## 宿主准备

1. 安装 Business Wiki CLI，初始化并注册目标知识库。后台编译仍使用宿主已配置的受支持适配器。
2. 在原生 Lark CLI 中配置应用。Wiki 默认发现它当前选择的应用；已有 Wiki 绑定继续保留。
3. 需要后台采集时，由宿主明确开启 `business-wiki-oss collect-lark --enable`，并保持 Worker 调度运行。
4. 启动 `business-wiki-oss ui`，给 Agent 配置用户可访问的 `BUSINESS_WIKI_OSS_UI_URL`。
5. 将产品 Skill 安装到该 Agent 实际加载的目录，再按 Agent 自身规则启用。

通用安装不改写任何前端的 Hook 或配置：

```bash
business-wiki-oss install --frontends none \
  --skill-directory /path/to/agent/skills/business-wiki-oss
```

仅分发 Skill、不执行实例集成时：

```bash
business-wiki-oss skill install --directory /path/to/agent/skills/business-wiki-oss
```

目录必须是该 Agent 的实际 Skill 目录，名称不能代替加载验证。安装后让 Agent 读取这份 `SKILL.md`，
实际调用 `business-wiki-oss --registered-cwd /path/to/workspace status`，确认它解析到目标知识库。
不需要为每一种 Agent 开发业务包装脚本或专用 OAuth 实现。

`init`、npm 安装和导入不会自动修改 Agent 的技能、Hook 或系统调度。`install` 是显式集成步骤。
前台支持任意 Skill 与 CLI Agent，不表示后台新增了任意模型编译适配器，也不表示未知 Agent 的普通
对话会自动被采集；它可以继续通过通用 CLI 显式保存用户要求保留的内容。

## Agent 的对话规则

适当时机是用户主动接入或共享飞书资料，或任务确实需要将用户自己的飞书资料加入知识库。
仅仅能和机器人聊天、刚完成 其他工具 授权、正在提 MR，都不构成 Wiki 共享同意。
Agent 可在相关任务的自然节点提供一次可选入口，继续处理原任务，无需等待用户完成 Wiki 接入。
问候、闲聊和无关任务不触发邀请。

首次需要邀请时：

```bash
business-wiki-oss --registered-cwd /path/to/workspace lark onboarding offer
```

CLI 返回 `schema=business-wiki-oss.lark-onboarding.v1`、邀请链接、`receipt` 和 `should_notify`。
Agent 必须核对 schema，不能把旧版或未知响应当作支持成功。只在 `should_notify=true` 时展示入口，
说明私聊、文档、群聊、会议可以分别选择，选中内容形成当前知识库所有成员可检索的共享知识。
用户尚未选择类别时不要替他全选；已有明确选择时可以带入，例如 `--share documents`。
URL 只提供页面建议，实际共享仍由本人确认。

保留 `receipt` 在当前请求人的对话上下文中。再次判断是否需要提醒时复用它：

```bash
business-wiki-oss --registered-cwd /path/to/workspace \
  lark onboarding offer --receipt "<receipt>"
```

已有回执返回 `should_notify=false`，不会创建第二张邀请。用户明确要求再次查看同一有效链接时，
可在此命令加无参数的 `--explicit`，复用链接并返回 `should_notify=true`。不要为自动提醒添加此标志。
回执有效期为七天。过期后只有用户明确要求继续接入或重试才创建新邀请，不自动循环重发。

用户说已完成后，查询一次实际回执：

```bash
business-wiki-oss --registered-cwd /path/to/workspace \
  lark onboarding status --receipt "<receipt>"
```

用户明确跳过时：

```bash
business-wiki-oss --registered-cwd /path/to/workspace \
  lark onboarding skip --receipt "<receipt>"
```

若还没有回执，Agent 在当前对话中遵守“暂不接入”即可，不需要为了记录跳过而先生成邀请。
等待中、已接入、已跳过或已暂停时不反复提醒。全部关闭类别或解除接入也属于应尊重的选择。
只有用户明确要求继续、重试或重新接入，才重新提供入口；回执失效本身不是再次打扰的理由。

页面不可达、配置缺失、授权失败和应用使用申请待审批时，Agent 说明这一项暂不可用并继续原任务。
不要自动切换到宿主账号，不修改原生工具，不增加成员名单，也不把 Wiki 接入变成提 MR 的前置条件。

## 本人授权与回执

部署时已经用于采集的初始账号也可统一管理。知识库管理员从已认证的管理页进入
“初始授权账号 → 管理共享范围”，查看姓名、授权状态和四类选择；无需重新进行个人 OAuth。
该入口表示宿主管理权限，不会把初始账号当作聊天用户，也不会生成个人邀请回执。
普通成员仍走各自的接入与管理入口。

可信宿主终端可用 `business-wiki-oss lark initial status` 只读预览、`lark initial adopt`
登记已有账号，再用 `lark initial sharing set --documents on --private-chat off` 修改范围。
首次保存也会完成登记。旧凭据继续留在原生存储，旧采集进度和全局开关保留；暂停、断开
不会回退到不受四类范围限制的旧采集。已断开的初始账号可用有效原授权恢复接入。
原授权失效或新增类别所需原生权限不足时会单独提示，不自动发起重新授权或借用其他账号。

首次接入仍由浏览器调用原生 Lark CLI 的授权流程核实本人，并保存该人独立的共享选择和凭据上下文。
现有浏览器登录态不会因打开邀请链接而被静默关联：本人点击“确认并告知 Agent 接入状态”后才反馈，
无需再次 OAuth。新授权页面也会说明连接或管理操作将反馈本次接入状态。已有授权可继续使用，
不要求为了通知 Agent 而重建账号或扩大共享范围。

回执是有期限的状态查询能力，与 OAuth 请求、登录 claim 和浏览器管理会话分离。它只报告接入状态
及四类选择，不返回姓名、账户 ID 或凭据，不允许管理账户、读取 token 或代替用户授权。
Agent 不应将回执写进共享 Wiki、日志、
全局偏好或其他成员的会话。

回执关联的是实际在浏览器中完成操作的账户。如果邀请被转发给另一个人并由其完成，不能据此宣称
原聊天发言人已经完成身份验证；返回的 `chat_identity_verified=false` 明确保留这一边界。
群聊 ID、Agent session ID、OS 用户和宿主机 Lark 账号都不是个人证明。
精确的跨会话提醒去重需要调用方可信地保留请求人上下文；没有这些信息时，通用接入只保证当前邀请
及其保留上下文内不重复提醒，不猜测新会话中的人。

当应用平台限制成员使用时，页面提供原生“打开应用／申请使用”入口。本人申请并获批后可以重试。
应用使用资格与个人资料共享同意是两件事，申请或审批成功不会自动启用采集。

## 状态的含义

| 观察到的结果 | 可以说明 | 不能据此说明 |
| --- | --- | --- |
| 返回邀请链接 | 已创建可选接入入口 | 已授权、已开始采集 |
| 用户点击并选择类别 | 用户正在操作或表达选择 | 原生 OAuth 已完成 |
| 回执显示 `connected` | 本次邀请关联的账户已登记接入 | 当前 token 一定有效、已采到文档、检索已命中 |
| 跳过邀请 | 本次不再提醒 | 撤销其他授权、暂停原有采集 |
| 采集账本成功 | 指定成员和类别采集成功 | 已完成全部知识编译 |
| 发布及检索回执 | 对应来源已编译、可在指定库检索 | 所有成员、类别和 Agent 都已实机验收 |

需要完整业务验收时，使用普通成员在正式库验证本人授权、明确选择、对应成员的采集账本、来源编译
和共享检索。不能以宿主账号、临时库或模拟 OAuth 测试替代这条业务证据链。

## 兼容入口

`business-wiki-oss lark invite` 保留为无状态的公开链接生成器，`--action manage` 可打开本人管理页。
它不检查接入完成情况，也不记录提醒状态。正常 Agent 对话应优先使用 `lark onboarding`。

原有 `lark connect`、`finish`、`status`、`sharing set`、`pause`、`resume` 和 `disconnect` 仍用于
可信本人终端或浏览器管理。通用 Agent 不能以这些宿主命令判断聊天用户是谁；即使没有任何 共享宿主
环境变量，也不能把宿主当前账号当作发言人。
