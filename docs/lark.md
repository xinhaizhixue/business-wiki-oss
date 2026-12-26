# Feishu and Lark · 飞书与国际版 Lark

[中文操作说明](#中文操作说明) · [Permission reference / 权限对照](#permissions)

Collection is optional and off in a new workspace. Search and local knowledge management work without a Feishu or Lark account. The only sign-in described here is for access to a person's chosen sources through the [official Lark CLI](https://github.com/larksuite/cli). Members share a Wiki library, while each person controls their own collection identity.

**Before enabling collection**, make sure each contributor is allowed to share the selected material with everyone who can search this library. Review the configured Agent and model provider as well. Candidate text and source material may be processed by that provider during selection, compilation and review. A link to an original document still requires access at the source.

Revoking collection stops future collection under that grant. Already shared evidence, compiled pages and exported copies can remain readable. Review local retention and downstream shares separately. Use distinct libraries if readers require different permissions.

撤回采集授权后，该授权不再用于后续采集。已共享的原文、知识页和导出副本仍可能可读。请分别核对本地保留与下游共享范围。需要不同读者权限时分库管理。

## Choose the native app

Run commands from the initialized workspace, as the trusted user who will run the collector. Keep native configuration and credentials outside the repository. Install the optional CLI only if it is missing.

```sh
npm install -g @larksuite/cli
lark-cli --version
lark-cli config show
```

Use an existing app when possible. If no app exists, run `lark-cli config init` and follow its setup instructions for your own tenant. Check `lark-cli config init --help` for the available options, including `--brand feishu` or `--brand lark`. Use a new named profile if other apps are already configured. Keep app secrets out of arguments, shell history, logs, screenshots and support tickets.

| Tenant | Native brand | When access to the app is restricted |
| --- | --- | --- |
| Feishu | `feishu` | The sharing page uses the [documented Feishu app link](https://open.feishu.cn/document/common-capabilities/applink-protocol/supported-protocol/open-a-bot). Follow the app's prompt or contact the administrator. |
| Lark international | `lark` | Follow [Lark's App Directory instructions](https://www.larksuite.com/hc/en-US/articles/360048488051-install-and-use-apps) and choose **Request Access** when available. For a custom app, ask the administrator to check the app ID and [installation settings](https://www.larksuite.com/hc/en-US/articles/360045806054-admin-configure-installation-settings-for-apps). |

Return to the sharing page after approval and explicitly retry authorization. App availability, the user's API grants and the user's Wiki sharing selections are independent decisions. No request is submitted automatically.

For multiple native profiles, choose one in the environment used by the UI and worker. Replace the example name with an existing profile. Skip this step if native discovery already selects the right app.

```sh
export LARKSUITE_CLI_PROFILE=archive
lark-cli config show --profile "$LARKSUITE_CLI_PROFILE"
lark-cli auth status --json --verify --profile "$LARKSUITE_CLI_PROFILE"
```

Verification contacts the selected provider. Inspect the result privately. Check the brand, app, user and actual granted scopes. For a new login, request only the reviewed scopes for the selected categories using `lark-cli auth login --scope "…"` or use the Wiki sharing page. In some versions, omitting `--scope` or using `--recommend` requests every business domain. See the [native login implementation](https://github.com/larksuite/cli/blob/main/cmd/auth/login.go).

The Wiki reads metadata with `config show`. It respects the native workspace, profile, `LARKSUITE_CLI_CONFIG_DIR` and `LARKSUITE_CLI_DATA_DIR`. The first deliberate connection or adoption pins the selected app. Changing a different terminal's profile does not migrate existing members. Use separate workspaces for different tenants when testing. Keep native credentials under the same trusted OS account and accessible to its CLI, including that user's keychain or private data directory. Never copy a member's credential store into another account.

## Pick a collection model

**Use your existing native grant.** The example starts with a new workspace and collection disabled. Check the identity, adopt that grant and choose documents only before enabling the collector.

```sh
business-wiki-oss lark initial status
business-wiki-oss lark initial adopt
business-wiki-oss lark initial sharing set --documents on --private-chat off --group-chat off --meetings off
business-wiki-oss collect-lark --enable
```

`initial status` previews the existing identity. Adoption and changes to Wiki settings do not initiate OAuth or add permissions. Use `lark initial pause`, `lark initial resume` or `lark initial disconnect` from a trusted host. The owner UI also exposes initial account management. On an existing collector, check inherited choices before changing them. Enabling collection with no member configuration preserves the original single-user collector's behavior and can read all four streams under the host's existing grant.

**Collect only from invited members.** In a fresh workspace, leave collection off while binding the application. One option is to connect the first consenting member in the browser before enabling collection. Another is to explicitly pin an existing native app while collection is still off. Supply the actual native configuration directory, profile and, if required, `--data-dir`. Do not use `--legacy-account` unless identifying an existing collector that already uses this grant.

```sh
business-wiki-oss lark setup --config-dir "$LARKSUITE_CLI_CONFIG_DIR" --profile "$LARKSUITE_CLI_PROFILE"
business-wiki-oss collect-lark --enable
business-wiki-oss ui --host 127.0.0.1 --port 0
```

Use the actual UI base URL, without the owner token, as `BUSINESS_WIKI_OSS_UI_URL` for invitations. Loopback works only on the same machine. For other devices use a trusted HTTPS deployment with access controls. Keep the owner URL and native credentials private. Only the invitation link belongs in the requesting member's conversation.

```sh
business-wiki-oss lark invite --share documents,group-chat
business-wiki-oss lark invite --action manage
business-wiki-oss lark onboarding offer --share documents
business-wiki-oss lark onboarding status --receipt "$RECEIPT"
```

Use the specific receipt returned by the offer. `lark onboarding skip --receipt "$RECEIPT"` suppresses that invitation and leaves existing sharing intact. Use `BUSINESS_WIKI_OSS_SHARED_HOST=1` in a multi-user Agent's conversation process. Keep the trusted UI and collector separate from that process. Shared sessions use invitations and never assume the host's identity. The invitation suggests choices. Only the member's browser can confirm them, complete the native device flow and manage that member's settings. Do not forward QR codes or pending authorization links. The initiating browser must finish the flow.

A person at their own trusted terminal may deliberately start a new grant with `business-wiki-oss lark connect --share documents` and complete it with `business-wiki-oss lark finish --request-id "$REQUEST_ID"`. Use `lark status`, `lark sharing set --documents on --private-chat off`, `lark pause`, `lark resume` and `lark disconnect` for the matching verified native user. A member signed in through the browser manages their settings in that browser. Changing the Wiki selection alone never adds provider scopes.

<a id="permissions"></a>
## Permissions and sources / 权限与来源

New member device authorization requests the base scopes `offline_access` and `contact:user.base:readonly` plus the union of the rows the member selected. The table describes the explicit request in this version. Actual availability depends on the app, tenant, user, document permissions and native CLI version.

| Category / 类别 | Stream / 数据流 | Additional requested scopes / 额外申请的权限 |
| --- | --- | --- |
| `documents` 文档 | `docs.opened` | `drive:drive.search:readonly`, `drive:drive.metadata:readonly`, `search:docs:read`, `docx:document:readonly`, `docs:document.content:read`, `docs:document:export`, `wiki:node:read`, `wiki:space:read` |
| `private-chat` 私聊 | `im.p2p` | `im:message:readonly`, `im:message.p2p_msg:get_as_user`, `search:message` |
| `group-chat` 群聊 | `im.group` | `im:chat:read`, `im:chat.user_setting:read`, `im:chat.members:read`, `im:message:readonly`, `im:message.group_msg:get_as_user`, `search:message` |
| `meetings` 会议 | `vc.ended` | `vc:meeting.search:read`, `vc:meeting.meetingid:read`, `vc:meeting.meetingevent:read`, `vc:note:read`, `minutes:minutes.basic:read`, `minutes:minutes.artifacts:read` |

The [native meeting detail command](https://github.com/larksuite/cli/blob/main/shortcuts/vc/vc_detail.go) also references `vc:record:readonly`. Notes stored as documents can require document access. Inspect a reported denial for the particular operation and review it with the app administrator. The collector does not silently add these permissions, switch to bot mode, try another person's account or change the sharing selection. A transcript may be written by the [native minutes command](https://github.com/larksuite/cli/blob/main/shortcuts/minutes/minutes_detail.go) to a private temporary directory. The collector validates the returned path and discards the temporary files after reading.

## Group policy, collection and verification

```sh
business-wiki-oss collect-lark --group-policy
business-wiki-oss collect-lark --list-groups
business-wiki-oss collect-lark --set-group-mode unmuted
business-wiki-oss collect-lark --plan --stream docs.opened
business-wiki-oss collect-lark --run --stream docs.opened
business-wiki-oss collect-lark --health
business-wiki-oss work --force --receipt
business-wiki-oss search "museum catalogue" --json
```

Only run the group commands if the native user has the corresponding access. By default `unmuted` relies on the user's [native muted-chat filter](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-chat-list.md). If the CLI cannot confirm the filter was applied, the collector stops that group window before searching messages. An explicit selection can include a muted group. Use `business-wiki-oss collect-lark --set-group-mode selected --group-chat-id "$CHAT_ID"` with an ID from the trusted group listing. Repeat `--group-chat-id` for additional groups. This is a workspace policy and still requires each contributor's group grant, membership and sharing selection.

Use `collect-lark --run` without a stream to process all enabled sources. For a single explicit import from a trusted terminal use `business-wiki-oss import-lark-doc "$DOCUMENT_URL"` with a permitted HTTPS document link or token. This makes an immediate read with the current native identity, independently of scheduled collection. It does not enroll a member. Keep the normal sanitization controls enabled.

A normal rollout uses a synthetic document, private conversation, one muted and one active group, and an ended meeting with accessible notes. Use only participants who agreed to the test. Allow for the collection delay (by default 10 minutes, or 60 for meetings). Verify the original link, source name where relevant, compilation outcome, search result and citation in the Wiki. Change the document and confirm a new revision. Repeat collection and check for duplicates. In a second browser verify that another user cannot see or change the first member's settings. Pause one member, retry the other, and confirm previously shared knowledge remains searchable. Repeat with a separate app and workspace for the other brand.

| Symptom | What to check |
| --- | --- |
| No provider or wrong app | Check the service user's absolute executable path, effective native profile, brand and private configuration permissions. Use an installed executable outside the workspace. |
| App access denied | Use the matching brand's access instructions above. After approval, return to the original page, review the four selections again and explicitly retry. |
| Expired login or different identity | Start a fresh flow in the same person's browser. Do not use another member's request, QR code, native credentials or session. |
| Missing scopes | Inspect the member's missing permissions by category. Have the administrator and member review only the intended operation. Never switch to broad grants as a retry. |
| Missing recent content | Check the delay, stream choices, workspace group policy, checkpoints, permissions and the model's selection decision. A source may be ingested before it becomes published knowledge. |
| Temporary failure | Review `collect-lark --health` and `--plan`. Retry the same window after restoring access. Avoid deleting cursors. Unavailable individual items are tracked separately. |

`business-wiki-oss collect-lark --disable` stops future collection across the workspace. Pausing, disconnecting or narrowing a member affects future collection only. Existing knowledge remains shared. To revoke a provider grant, manage it separately with the native provider and review the effect on other tools using that grant.

## 中文操作说明

新建知识库默认关闭采集。使用本地 Wiki、Agent 检索或管理自己的文件无需登录飞书。多人共享采用同一个知识库，每人独立授权。**开启前请确认资料允许被该知识库所有使用成员检索，并核对配置的 Agent 与模型服务是否可以处理候选正文和证据。** 原文链接仍受飞书或 Lark 权限限制。

1. 在工作区根目录，用运行 UI 和 Worker 的可信系统账号执行 `lark-cli config show`。没有安装时才安装官方 `@larksuite/cli`。已有应用直接沿用。没有应用时执行 `lark-cli config init`，选择自己的飞书租户或国际版 Lark。多套应用先通过 `LARKSUITE_CLI_PROFILE` 选择正确的 profile，用 `lark-cli auth status --json --verify` 核对实际用户与授权。命令会联系官方服务，请勿将原始输出发给他人。
2. 已有本人授权时，先按上文 `lark initial status`、`adopt`、`sharing set` 的顺序登记初始账号，逐项确认文档、私聊、群聊、会议开关，再执行 `collect-lark --enable`。管理页的“初始授权账号”也能调整范围、暂停、恢复或解除，无需重新扫码。原有单账号采集器会延续已有设置。未配置成员就直接开启总开关，可能沿用宿主的四类采集范围。
3. 只收集受邀成员资料时，在新实例总开关关闭期间，先通过页面让首名自愿成员连接，或用 `lark setup` 明确指定现有原生应用，之后再开启总开关。多用户 Agent 的会话进程设置 `BUSINESS_WIKI_OSS_SHARED_HOST=1`，可信 UI 和采集器独立运行。`BUSINESS_WIKI_OSS_UI_URL` 填成员能访问的 UI 基础网址，不带管理令牌。跨设备访问应使用受控 HTTPS。仅向请求人提供 `lark invite` 或 `lark onboarding offer` 返回的成员链接。
4. 成员在“我的飞书共享”或“我的 Lark 共享”中选择类别，确认共享影响，使用本人账号完成官方授权。邀请预选、申请应用使用权限、管理员批准均不会自动授权资料。飞书使用官方应用入口。国际版请在 Lark App Directory 中查找 **Request Access**，自建应用请联系管理员核对应用 ID 和可用范围。批准后返回原页点击“已获准，重新授权”。不要把二维码、授权页、凭据或接入回执发到群里。
5. 新成员按上方权限表申请基础权限和本人所选类别的并集。缺少权限时只核对受影响的操作。某些版本的会议详情涉及 `vc:record:readonly`，以文档保存的会议纪要也可能需要文档读取权限。由管理员和本人分别审查，不自动补权，不切换机器人或借用其他成员身份。共享页可单独修改范围、暂停、恢复和解除接入。
6. 使用 `collect-lark --group-policy` 查看实例策略。默认 `unmuted` 在读取正文前排除免打扰群，无法确认筛选生效时停止该窗口。`selected` 仅采集显式选定的群，可包含免打扰群，仍须每名贡献者有对应访问权限。通过 `--list-groups` 核对本人群列表，再用 `--set-group-mode selected` 配合一个或多个 `--group-chat-id` 设置。
7. 依次检查 `collect-lark --plan`、`--run`、`--health`，再执行 `business-wiki-oss work --force --receipt` 和 `business-wiki-oss search "合成案例关键词" --json`。资料有默认延迟，普通资料 10 分钟、会议 60 分钟。单份文档可由可信终端主动执行 `business-wiki-oss import-lark-doc "$DOCUMENT_URL"`，独立于自动采集开关。核对入库、编译审核、检索、原文链接及引用位置。临时错误恢复后重试原窗口，保留检查点。需要验证真实权限时，在两个品牌的独立测试租户中分别执行上述流程。
8. `collect-lark --disable` 停止实例所有成员的后续采集。成员暂停、关闭类别或解除接入后，已贡献知识继续保留。解除 Wiki 接入不会撤销同一原生应用在其他工具中的权限。需要撤销原生授权时，请本人另行在官方服务中处理。
