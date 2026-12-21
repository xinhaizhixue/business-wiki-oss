import assert from "node:assert/strict";
import test from "node:test";
import { larkJsonPayloads, nativeLarkFailure } from "../src/lark-diagnostics.js";

test("native structured error types take precedence over private message keywords", () => {
  for (const [type, subtype, expected] of [
    ["validation", "invalid_parameter", "parse"],
    ["authentication", "token_expired", "auth"],
    ["authorization", "missing_scope", "permission"],
    ["policy", "access_denied", "permission"],
    ["rate_limit", "rate_limited", "rate-limit"],
    ["network", "timeout", "transient"],
  ]) {
    const result = nativeLarkFailure({ error: { type, subtype, message: "auth permission required token=PRIVATE" } }, "auth.status.verify")!;
    assert.equal(result.category, expected);
    assert.equal(result.diagnostic.native_type, type);
    assert.equal(result.diagnostic.native_subtype, subtype);
    assert(!JSON.stringify(result).includes("PRIVATE"));
  }
});

test("persistable diagnostics retain bounded protocol metadata without CLI bodies", () => {
  const result = nativeLarkFailure({ error: {
    type: "authorization", subtype: "missing_scope", code: 99991679,
    log_id: "20990101000000SYNTHETICFIXTURE0001",
    missing_scopes: ["docs:document.content:read", "docs:document.content:read", "offline_access", "Bearer SECRET", "https://private"],
    message: "PRIVATE_SOURCE_CONTENT", access_token: "SECRET", refresh_token: "SECRET", details: { appSecret: "SECRET" },
  } }, "auth.status.verify")!;
  assert.deepEqual(result.diagnostic, {
    operation: "auth.status.verify", reason: "native-error", native_type: "authorization", native_subtype: "missing_scope", native_code: 99991679,
    native_log_id: "20990101000000SYNTHETICFIXTURE0001", missing_scopes: ["docs:document.content:read", "offline_access"],
  });
  const unknown = nativeLarkFailure({ error: { type: "SECRET", subtype: "private_secret_material", code: "SECRET", log_id: "SECRET" } }, "auth.status.verify")!;
  assert.deepEqual(unknown.diagnostic, { operation: "auth.status.verify", reason: "native-error" });
  assert.equal(nativeLarkFailure({ error: { code: 99991672 } }, "docs +fetch")!.category, "permission", "known legacy permission codes keep their meaning");
  assert.deepEqual(larkJsonPayloads('progress\n{"ok":false,"error":{"type":"validation"}}\n'), [{ ok: false, error: { type: "validation" } }]);
});
