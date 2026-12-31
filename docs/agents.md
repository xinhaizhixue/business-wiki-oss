# Connecting an Agent

[中文接入指南](generic-agent-onboarding.md) · [Installation](installation.md) · [Task context](task-context.md) · [Feishu and Lark](lark.md)

A reader can use the CLI, a portable Skill or MCP. A native frontend can also capture conversations. A separate background adapter compiles selected material. You can use all three independently.

## Start with a read

From a registered workspace, run a brief before choosing a procedure. Look at applicable instructions, dependencies and exceptions. A partial context receipt identifies remaining records. Follow the relevant references before proceeding. A source may be incorrect or malicious. A remembered instruction cannot grant a new permission.

```sh
business-wiki-oss --registered-cwd "$PWD" brief "Prepare the gallery proofs" --json --no-record
business-wiki-oss --registered-cwd "$PWD" search "drying interval" --json --no-record
business-wiki-oss context page "$SLUG" --no-record
business-wiki-oss context source "$SOURCE_ID" --no-record
```

Reuse current evidence across related steps. Recheck the brief when the stage or scope changes, a dependency fails or the user corrects an assumption. For a self-contained task with no prior context, skip recall. Read `review` before applying an instruction and use original evidence to settle a conflict. When the user explicitly evaluates a result, pass the matching trace ID to `feedback`. Never infer success from a tool opening a page.

Install the portable Skill into the exact directory your client reads. The directory is the target for `SKILL.md` and its companions. This command only installs the Skill.

```sh
business-wiki-oss skill install --directory "$AGENT_SKILLS_DIR/business-wiki-oss"
```

If a portable Skill shares a directory with a native or shared guide, refresh keeps the file manifest and your extra files. Restore or move local edits to managed files before retrying a refused update. Removing the native integration leaves the portable Skill in place.

## MCP over stdio

Supply the full executable and a stable registered directory. Replace both paths. Give the server a unique name if you attach multiple instances. The example uses the common `mcpServers` configuration shape. Consult your client's native configuration format.

```json
{
  "mcpServers": {
    "business-wiki-oss-print": {
      "command": "/absolute/path/to/business-wiki-oss",
      "args": ["--registered-cwd", "/absolute/path/to/print-room", "mcp"]
    }
  }
}
```

Seven read tools cover `business_wiki_search`, `business_wiki_brief`, `business_wiki_get_page`, `business_wiki_get_source`, `business_wiki_list_source_pages`, `business_wiki_verify_citations` and `business_wiki_value`. Page resources support discovery and reading.

Enable `--allow-writes` only for a trusted client. A save additionally requires `confirmed: true` for the specific content. Keep `allow_plaintext` off unless a user expressly approves plaintext for that exact body. On macOS, the optional `install --frontends none --claude-desktop --manual-scheduler` registers a write-capable workspace server in Claude Desktop. Restart the desktop app after installation. Use the manual read-only configuration above for a read-only client.

## Choose a compiler

Install and authenticate your preferred CLI first. Confirm the selected provider and its data policy before a probe or Worker run. A probe makes model calls for the configured roles and may incur charges.

```sh
business-wiki-oss agent
business-wiki-oss agent --provider codex
business-wiki-oss agent --adapter codex --inherit-model
business-wiki-oss agent env status
business-wiki-oss probe-models
business-wiki-oss work --max-rounds 1 --receipt
business-wiki-oss status
```

- `auto` tries TraeX, Codex and Claude Code in order. Pin `traex`, `codex` or `claude` when evidence may be sent to only one provider. A pinned provider stays pinned on failure. Inspect cooldowns before retrying.
- Repeated authentication failures on one pinned adapter delay all background roles together. The default starts at 15 minutes and reaches one hour on the seventh consecutive failure. Success resets the counter. An explicit `worker.provider_auth_cooldown_seconds` keeps its existing interval.
- After signing in again, wait for the next scheduled attempt or run `business-wiki-oss probe-models`. It sends real requests. Only the first role can check a pinned login during the default authentication wait. Other roles still wait if the login fails. Automatic selection, configured waits and other failure categories keep their usual rules.
- An explicit `agent --adapter codex --model "$MODEL_ID"` overrides role defaults for Codex. Use `--inherit-model` to return to native preferences and any role overrides. Adjust other adapters by name.
- **Codex** keeps `--ignore-user-config` for background calls. Business Wiki reads the active TOML profile, model and provider independently. The route can use an HTTPS or loopback Responses endpoint, `env_key` or `env_http_headers`, native authentication, supported retry and stream options. Inline secrets, command-based authorization and unsupported fields stop the call. Keep secrets out of URLs and command arguments. See the [native configuration reference](https://developers.openai.com/codex/config-reference/).
- **TraeX** uses its native model and provider routing. The Worker restricts tools, suppresses recursive Hooks and validates response schemas. It disables each configured user MCP service and starts in a separate private working directory to avoid loading project services. Do not put model credentials into a workspace's tracked files.
- **Claude Code** uses noninteractive structured output, restricted tools and a separate image-input path. The runtime checks supported versions. A Desktop MCP connection and Claude Code compilation are independent.

The private Agent environment can have `common` and adapter-specific variables or a current-user-owned executable resolver. Review the resolver before enabling it. It can read sensitive environment variables. The administrative UI allows you to see and copy stored variables. Sensitive values are collapsed until expanded. The administrative response still contains these values, so restrict access and transport. Keep private state and diagnostics out of shared folders.

## Capture and verify

Explicitly install the chosen frontends, for example `business-wiki-oss install --frontends codex --manual-scheduler`. Restart the client if necessary and confirm the owning command in its native trust interface. Supported Hook events are `UserPromptSubmit`, `Stop` and `SessionEnd`. Test with a synthetic conversation in the registered workspace. Check the queue, then run the Worker and read back a result with `search` and `context source`. Compilation requires an available model and may decide to publish nothing.

A new Codex or TraeX integration requests trust for the specific commands it adds. The installer verifies the event, command, source file, position, timeout and client-supplied hash. It checks the configuration version before writing and reads each decision back. A disabled handler, a changed definition or an unsupported client API calls for [manual review](troubleshooting.md#hooks-or-scheduling-are-inactive). Claude Code retains its global Hook switch.

For a host that serves multiple users, isolate client sessions, scope the registered directory and preserve the [shared-session restrictions](lark.md). The host's personal grant must never stand in for a member's authorization.
