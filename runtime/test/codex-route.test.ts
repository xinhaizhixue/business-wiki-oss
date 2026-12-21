import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { readCodexRoute } from "../src/codex-route.js";
import { userAgentDefaults } from "../src/agent-settings.js";

function fixture(run: (path: string, home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "codex-route-"));
  try { run(join(home, "config.toml"), home); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

test("Codex uses the active profile's route and ignores unrelated providers, tools and hooks", () => fixture((path, home) => {
  assert.deepEqual(readCodexRoute(path).overrides, []);
  writeFileSync(path, [
    'profile = "editor"', 'model = "alternate"', 'model_provider = "other"',
    '[profiles.editor]', 'model = "draft"', 'model_provider = "lab"',
    '[model_providers.other]', 'experimental_bearer_token = "excluded"',
    '[model_providers.lab]', 'name = "Lab model"', 'base_url = "http://127.0.0.1:8000/v1"',
    'wire_api = "responses"', 'env_key = "LAB_KEY"', 'env_http_headers = { X-Project = "PROJECT" }',
    'requires_openai_auth = false', 'stream_max_retries = 3',
    '[mcp_servers.private]', 'command = "never-execute"', '[features]', 'hooks = true',
  ].join("\n"));
  const route = readCodexRoute(path);
  assert.equal(route.model, "draft");
  assert.equal(route.provider, "lab");
  assert.equal(userAgentDefaults("codex",{CODEX_HOME: home}).model_provider, route.provider);
  assert.deepEqual(route.environmentKeys, ["LAB_KEY","PROJECT"]);
  assert.deepEqual(route.overrides, [
    'model_provider="lab"', 'model_providers.lab.name="lab"', 'model_providers.lab.base_url="http://127.0.0.1:8000/v1"',
    'model_providers.lab.wire_api="responses"', 'model_providers.lab.env_key="LAB_KEY"',
    'model_providers.lab.env_http_headers={"X-Project"="PROJECT"}', 'model_providers.lab.requires_openai_auth=false',
    'model_providers.lab.stream_max_retries=3',
  ]);
}));

test("Codex rejects unsafe routes and malformed TOML without reflecting input or loading user tools", () => fixture((path, home) => {
  for (const text of [
    'model_provider = "lab.excluded"', 'profile = "excluded"', 'model = "excluded',
    'openai_base_url = "http://excluded.example/v1"', 'openai_base_url = "https://user:excluded@example.org/v1"',
    'openai_base_url = "https://example.org/v1?key=excluded"',
    ...['http_headers = { custom = "excluded" }','experimental_bearer_token = "excluded"',
        'auth.command = "excluded"', 'env_key = "invalid-excluded"', 'wire_api = "excluded"']
      .map(line => 'model_provider = "lab"\n[model_providers.lab]\n' + line),
  ]) {
    writeFileSync(path, text);
    assert.throws(() => readCodexRoute(path), error => error instanceof Error && !error.message.includes("excluded"));
    assert.equal(userAgentDefaults("codex", {CODEX_HOME: home}).model_provider, "invalid config.toml");
  }
}));

test("Codex preserves explicitly selected built-in provider and base URL in isolated runs", () => fixture(path => {
  writeFileSync(path, 'model_provider = "openai"\nopenai_base_url = "https://example.org/v1"\n');
  const route = readCodexRoute(path);
  assert.deepEqual(route.overrides, ['openai_base_url="https://example.org/v1"', 'model_provider="openai"']);
}));
