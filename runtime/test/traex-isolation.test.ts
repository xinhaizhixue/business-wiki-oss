import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { disabledTraexServers, privateTraexDirectory } from "../src/traex-isolation.js";

test("TraeX turns off each user MCP service without copying commands or credentials", () => {
  const home = mkdtempSync(join(tmpdir(),"adapter-home-"));
  try {
    const env = { TRAE_HOME: home };
    const config = join(home, "traecli.toml");
    assert.deepEqual(disabledTraexServers(env), []);
    writeFileSync(config, [
      'model_provider = "custom"', '[model_providers.custom]', 'env_key = "PRIVATE_ROUTE"',
      '[mcp_servers.writer]', 'command = "must-not-execute"', 'required = true',
      '[mcp_servers."aux-helper"]', 'url = "https://example.org/v1/mcp"',
    ].join("\n"));
    assert.deepEqual(disabledTraexServers(env), ["--config", 'mcp_servers={"aux-helper"={enabled=false},"writer"={enabled=false}}']);
    for (const text of ['[mcp_servers."unsafe.name"]', 'model = "unclosed', 'mcp_servers = ["invalid"]']) {
      writeFileSync(config, text);
      assert.throws(() => disabledTraexServers(env), { message: "Cannot isolate user MCP services. Check the TraeX configuration in traecli.toml." });
    }
    assert.throws(() => disabledTraexServers({ TRAE_HOME: "./relative" }), /absolute/);
  } finally { rmSync(home, { recursive:true, force:true }); }
});

test("the temporary TraeX directory is empty and outside the workspace with a trusted project configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "traex-project-"));
  try {
    mkdirSync(join(root, ".trae"));
    writeFileSync(join(root, ".trae", "traecli.toml"), '[mcp_servers.project]\ncommand="never-execute"');
    const directory = privateTraexDirectory(root);
    try {
      assert(!realpathSync(directory).startsWith(realpathSync(root) + "/"));
      assert.deepEqual(readdirSync(directory), []);
    } finally { rmSync(directory, {recursive:true, force:true}); }
  } finally { rmSync(root, {recursive:true, force:true}); }
});
