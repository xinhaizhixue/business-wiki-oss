# Optional sharing and collection

## Optional Lark sharing in any Agent

Use the same onboarding commands in personal assistants, shared bots and other
Skill-capable Agents. Do not depend on a business-specific wrapper or infer the
chatting person's identity from the host's Lark account, OS user, Agent name,
thread ID, or the presence or absence of shared host environment variables.

Mark each conversation-facing process of a multi-user host with
`BUSINESS_WIKI_OSS_SHARED_HOST=1`. Provide its trusted UI URL via
`BUSINESS_WIKI_OSS_UI_URL`. Run the trusted UI and collector in separate processes,
outside the conversation environment. A shared session must use invitation and
onboarding links. Never remove host markers to gain access to a native profile.

Offer optional Wiki sharing when the user asks to connect/share their Lark
material, or when their task would benefit from bringing their own Lark material
into the shared Wiki. An ordinary greeting, every code task or every pull request is not a
reason to invite. Completing another tool's personal authorization can be a useful
moment to offer once when relevant, but is not Wiki consent. Existing shared
knowledge remains searchable without contributing personal material.

Before inviting, check the current requesting participant's conversation for a
previous invitation receipt, completed connection or explicit skip. Reuse that
receipt; do not create a new one on each turn. If this is the first relevant
invitation, run:

```bash
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  lark onboarding offer
```

The host must provide a running, reachable native Wiki UI through
`BUSINESS_WIKI_OSS_UI_URL`. The command returns a browser link and an opaque `receipt`;
it does not start OAuth, use the host's identity, or authorize collection. Present
the link only when the result has schema `business-wiki-oss.lark-onboarding.v1` and
says `should_notify=true`; do not treat an older or unrecognized response as
successful onboarding support. Explain briefly that the
user may independently choose private chats, documents, group chats and meetings;
selected content becomes knowledge searchable by everyone in this library. They
may skip without affecting the current task or pull request. Add `--share documents` (or
another supported comma-separated selection) only after the user chooses those
categories; link suggestions never replace their confirmation in the browser.

Keep the receipt in this requesting participant's conversation context, not in
shared Wiki evidence, a global Agent preference or a group-wide member record.
It is a limited status capability, not a credential or proof of the chat sender's
identity. Never reuse another participant's receipt. When the user reports that
they have completed the browser flow, check it once:

```bash
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  lark onboarding status --receipt "<receipt>"
```

The browser verifies the actual person through native OAuth. For an already
signed-in member, they explicitly confirm sending their existing connection
status back to this invitation; opening a link alone does not make that
association. A forwarded link can be completed by someone else, so report the
invitation's result without claiming it proves the chat sender's identity.
`connected` means enrollment is recorded. It does not prove that a token is
currently valid, collection ran, a page was compiled, or a search returned that
page. Verify those separately when the task calls for end-to-end acceptance.

For an existing invitation, `offer --receipt "<receipt>"` consults the same state
and returns `should_notify=false` instead of starting over. Only when the user
explicitly asks to see that still-valid link again, add the valueless `--explicit`
flag to reuse it with `should_notify=true`. Do not repeat a waiting invitation, an acknowledged
connection, or a skip. Respect paused, disconnected and all-categories-off
choices; do not automatically reopen authorization. When the user explicitly
declines this invitation, run:

```bash
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  lark onboarding skip --receipt "<receipt>"
```

Skipping only suppresses this invitation; it never revokes permissions, changes
sharing categories, or stops an existing collection. If there is no receipt yet,
respect the user's skip in the current conversation without creating an invite.
Receipts expire after seven days. Only an explicit request to connect or retry
justifies a fresh invitation after expiry; do not automatically issue a new link
because the old one expired. Do not repeatedly poll while the user is deciding.

Without a trusted participant identifier or a retained receipt, a new conversation
cannot establish that it is the same person. Do not claim permanent per-person
deduplication or use a group/session identifier as an identity substitute. The
portable baseline deduplicates the retained invitation and current participant
context; an integration may retain that context using its own trusted routing.

Wiki onboarding is optional. A missing UI, expired receipt, pending application
use approval or failed Wiki authorization must not block the original task,
repository access or pull request creation. Never fall back to host `lark connect` or `lark status`
to resolve a chatter's identity, and never alter native tools or application
member lists. If application use is restricted, point the user to the page's
native application-use request entry; human approval and personal sharing consent
remain separate. Continue the original authorized task.

## Configuring future Lark group collection

### Existing initial collection account

An initial native Lark user may already supply the legacy collector without an
entry in the member list. For that account, use the authenticated Wiki management
page's “初始授权账号 → 管理共享范围” entry. It uses the same four-category controls
and preserves the existing native grant; do not ask the operator to authorize again
just to make the account visible. The protected page represents host administration,
not proof of the identity of a person chatting with an Agent.

In an explicitly trusted host-management task, the equivalent CLI is:

```bash
business-wiki-oss lark initial status
business-wiki-oss lark initial adopt
business-wiki-oss lark initial sharing set --private-chat off --documents on
business-wiki-oss lark initial pause
business-wiki-oss lark initial resume
```

`status` previews the existing identity without saving an account. `adopt` verifies
and registers that identity without OAuth, copying tokens, resetting collection
checkpoints or enabling the global collector. A first setting change can perform
this registration too. Existing sharing choices and other members remain intact.
`disconnect` stops this account's Wiki collection and never revives the old fallback;
`resume` can restore the initial account using its still-valid native grant.
An expired grant is reported separately and never silently replaced by another user.
Changing Wiki sharing does not expand native OAuth permissions. Do not call these
host-management commands to identify or enroll an arbitrary chat participant; use
the portable invitation flow for that person.

By default a trusted host or its Wiki UI discovers the native Lark CLI's currently
selected application with `config show`; do not ask the user to repeat application
setup in Wiki. Missing or invalid native configuration should be fixed in native
Lark CLI. A page read only discovers metadata: it neither starts OAuth nor grants
collection consent. The first explicit connection pins the chosen application and
native paths for this library. Existing explicit configuration, legacy delegation
and member contexts take precedence and never follow later environment/profile
changes. `lark setup` remains an advanced explicit override, not an onboarding
prerequisite. Never derive this default from shared host stores, copy logged-in users or
reuse the host owner's personal token. Shared Agent `invite` stays a public-link-only
operation and does not inspect private native configuration.

Only in a trusted personal terminal, where the operator is managing their own
native Lark account, use `business-wiki-oss lark connect --share
private-chat,documents,group-chat,meetings` only after that member explicitly selects
which categories will become knowledge searchable by everyone in the library. An
explicit smaller comma-separated list or `none` is supported. Show the native login
link and returned QR image; after the member confirms authorization, run `lark finish
--request-id <id>`. Never enroll an existing Agent-only grant merely because it exists.

`lark status`, `lark sharing set --private-chat off --documents on`, `lark pause`,
`lark resume` and `lark disconnect` manage the native-verified host user's own settings.
These host commands are not a portable way to identify a person chatting with an
Agent. Use the generic onboarding flow above, or `lark invite --action manage`
for browser-based settings. Existing shared host routing also returns a management
link, but other integrations must not rely on that environment-specific guard.
The native `business-wiki-oss ui` must be running and reachable for the link; use
“我的飞书共享” and verify the member's own identity. Explain that disabling or disconnecting stops future collection while
existing shared knowledge remains. Disconnecting does not revoke the app's grants in
other tools. Host-only `lark setup` configures an existing native app; do not ask a
member to run it or read another member's token/configuration. `--legacy-account` is
only for recognizing an already configured collector without changing its behavior.

For a stateless link with no onboarding receipt, `business-wiki-oss lark invite`
offers the four categories; append `--share documents,group-chat` after the
member selects them. `invite` never starts OAuth or reads a user's authorization,
even outside a bot. `--share none` skips this invitation without changing existing
settings. `--action manage` opens existing settings and cannot be combined with
`--share`. Require receipt schema `business-wiki-oss.lark-invitation.v1`; older runtimes
may ignore the command or choices. Never fall back to a host `connect` invocation.
Prefer `lark onboarding` for normal Agent conversations because it also returns
an invitation receipt for progress and reminder suppression. A stateless `invite`
link cannot tell an Agent whether someone has connected. The returned link only suggests categories; it does not confirm sharing or prove
authorization. Existing signed-in settings outrank link suggestions. Wiki is
optional and never a prerequisite for the original task, repository access or a pull request. If the
member skips it or the invitation/authorization fails, continue the original task.

When the user asks to change which group chats become future Business Wiki evidence, use
the installed machine-level launcher and never edit private `config.json` by hand:

To enable or disable all future Lark collection while preserving existing evidence,
checkpoints and queued compilation:

```bash
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --enable
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --disable
```

Disabling is a consent boundary, not deletion. It waits for the collector lock and may
return exit 75 with `reason=collector_busy`; retry after the active collection exits.
Never stop the Wiki Worker scheduler merely to disable Lark collection.

```bash
# Show the current policy without reading Lark
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --group-policy

# Explicitly list active groups and their mute/selection state
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --list-groups

# Default: all groups for which the current user has not enabled do-not-disturb
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --set-group-mode unmuted

# Exact selection; repeat the option for every chosen group
"$HOME/.config/business-wiki-oss/bin/business-wiki-oss" --registered-cwd "$PWD" \
  collect-lark --set-group-mode selected \
  --group-chat-id "<oc_...>"
```

Resolve names only from `--list-groups`; never guess a chat ID. If names are ambiguous,
ask one focused question before changing the policy. `selected` is an explicit override
and may include a muted group. An empty selected list intentionally disables future
`im.group` discovery. Policy changes apply only to subsequent collection: do not delete,
rewrite, reprocess or otherwise clean evidence that was already saved, queued or compiled.
Report the returned normalized policy after a successful change.

## Check what reached the library

Verify the member's authorization, selected streams, global switch and any pause
separately. A successful empty window can advance discovery without inserting a
source. Check the member's distinct source counts for collection, completed
compilation, current publication, searchable originals and indexed knowledge.
An indexed original can precede a published conclusion. Preserve the existing
grant and library identity when resuming. Never broaden collection for a test.
