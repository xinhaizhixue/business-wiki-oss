import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import test from "node:test";

import { ONBOARDING_SCHEMA, requestLarkOnboarding } from "../src/lark-onboarding-client.js";

const receipt = "a".repeat(64), otherReceipt = "b".repeat(64);
const sharing = { "private-chat": false, documents: true, "group-chat": false, meetings: false };
const expires = "2026-11-05T00:00:00.000Z";
const response = (status = "invited", extra: Record<string, unknown> = {}): Record<string, unknown> => ({ schema: ONBOARDING_SCHEMA, status, enrollment_verified: ["connected", "paused", "disconnected", "empty_selection"].includes(status), collection_enabled: true, expires_at: expires, ...extra });
interface SeenRequest { path: string; method?: string; headers: IncomingHttpHeaders; body: unknown }
async function fixture(payload: unknown): Promise<{ base: string; seen: SeenRequest[]; set: (value: unknown, status?: number, headers?: Record<string, string>) => void; close: () => Promise<void> }> {
  const seen: SeenRequest[] = [];
  let current = payload, status = 200, headers: Record<string, string> = {};
  const server: Server = createServer(async (request, reply) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    seen.push({ path: request.url ?? "", ...(request.method ? { method: request.method } : {}), headers: request.headers, body: body ? JSON.parse(body) : null });
    reply.writeHead(status, { "content-type": "application/json", ...headers });
    reply.end(JSON.stringify(current));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    base, seen,
    set: (value, nextStatus = 200, nextHeaders = {}) => { current = value; status = nextStatus; headers = nextHeaders; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); },
  };
}

test("generic onboarding needs only the UI endpoint and preserves no host or Agent identity", async () => {
  const service = await fixture(response("invited", { created: true, receipt, unexpected_native_token: "private-token", user_name: "Host Owner" }));
  try {
    const result = await requestLarkOnboarding({ base: `${service.base}/?t=owner-secret#old-private-fragment`, instance: "library-fixture", action: "offer", selection: sharing });
    assert.equal(result.status, "invited"); assert.equal(result.should_notify, true);
    assert.equal(result.enrollment_verified, false); assert.equal(result.chat_identity_verified, false);
    assert.equal(result.required_for_mr, false); assert.equal(result.credentials_returned, false);
    assert.equal(result.receipt, receipt);
    const link = new URL(String(result.management_url));
    assert.equal(link.searchParams.get("workspace"), "library-fixture");
    assert.equal(link.searchParams.get("action"), "connect"); assert.equal(link.searchParams.get("share"), "documents");
    assert.equal(new URLSearchParams(link.hash.slice(1)).get("onboarding"), receipt);
    const request = service.seen[0]!;
    assert.equal(request.path, "/api/lark/onboarding/offer?workspace=library-fixture");
    assert.equal(request.method, "POST"); assert.deepEqual(request.body, {});
    assert.equal(request.headers["x-business-wiki-oss-onboarding"], "1");
    assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
    const output = JSON.stringify(result);
    for (const secret of ["owner-secret", "old-private-fragment", "private-token", "Host Owner"]) assert(!output.includes(secret));
  } finally { await service.close(); }
});

test("receipt reuse suppresses repeated prompts; explicit manage offers remain optional", async () => {
  const service = await fixture(response());
  try {
    const reused = await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "offer", receipt });
    assert.equal(reused.should_notify, false); assert.equal(reused.receipt, receipt);
    assert.deepEqual(service.seen[0]!.body, { receipt });
    for (const status of ["connected", "paused", "disconnected", "empty_selection"]) {
      service.set(response(status, { sharing: status === "empty_selection" ? { ...sharing, documents: false } : sharing }));
      const current = await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "offer", receipt, selection: sharing });
      assert.equal(current.should_notify, false); assert.equal(current.enrollment_verified, true);
      const link = new URL(String(current.management_url));
      assert.equal(link.searchParams.get("action"), "manage"); assert.equal(link.searchParams.has("share"), false);
      const explicit = await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "offer", receipt, explicit: true });
      assert.equal(explicit.should_notify, true); assert.equal(explicit.required_for_mr, false);
    }
    service.set(response("skipped"));
    const skipped = await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "skip", receipt });
    assert.equal(skipped.status, "skipped"); assert.equal(skipped.should_notify, false);
    assert.equal(skipped.management_url, undefined); assert.equal(skipped.enrollment_verified, false);
  } finally { await service.close(); }
});

test("malformed service responses fail closed instead of fabricating a verified enrollment", async () => {
  const service = await fixture(null);
  try {
    const invalid = [
      null, true, [], {}, { ...response(), schema: "another-schema" }, response("unexpected"),
      response("invited", { enrollment_verified: true }), response("connected", { enrollment_verified: false, sharing }),
      response("invited", { collection_enabled: "true" }), response("invited", { expires_at: "secret-not-a-date" }),
      response("invited", { created: true }), response("invited", { receipt: otherReceipt }),
      response("connected"), response("connected", { sharing: { documents: true } }),
      response("connected", { sharing: [] }), response("connected", { sharing: { ...sharing, documents: "true" } }),
      response("connected", { sharing: { ...sharing, token: "private-token" } }),
    ];
    for (const payload of invalid) {
      service.set(payload);
      const result = await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "status", receipt });
      assert.equal(result.status, "unavailable", JSON.stringify(payload));
      assert.equal(result.reason, "invalid_response", JSON.stringify(payload));
      assert.equal(result.enrollment_verified, false); assert.equal(result.should_notify, false);
      assert.equal(result.management_url, undefined); assert.equal(result.required_for_mr, false);
      assert(!JSON.stringify(result).includes("private-token"));
    }
    service.set(response("invited", { created: true }));
    assert.equal((await requestLarkOnboarding({ base: service.base, instance: "fixture", action: "offer" })).reason, "invalid_response");
  } finally { await service.close(); }
});

test("missing or invalid UI configuration remains an optional unavailable result", async () => {
  const missing = await requestLarkOnboarding({ instance: "fixture", action: "offer" });
  assert.equal(missing.reason, "ui_address_missing");
  for (const base of ["not-a-url", "file:///private/config", "https://owner:private@wiki.example.test/"]) {
    const result = await requestLarkOnboarding({ base, instance: "fixture", action: "offer" });
    assert.equal(result.status, "unavailable"); assert.equal(result.reason, "ui_address_invalid");
    assert.equal(result.required_for_mr, false); assert.equal(result.should_notify, false);
  }
  await assert.rejects(requestLarkOnboarding({ instance: "fixture", action: "status" }), /require --receipt/);
  await assert.rejects(requestLarkOnboarding({ instance: "fixture", action: "skip", receipt: "not-a-receipt" }), /invalid onboarding receipt/);
});

test("disabled collection, oversized bodies, rate limits and redirects never start native fallback", async () => {
  const service = await fixture(response("collection_disabled", { collection_enabled: false }));
  try {
    const call = () => requestLarkOnboarding({ base: service.base, instance: "fixture", action: "offer" });
    const disabled = await call();
    assert.equal(disabled.status, "collection_disabled"); assert.equal(disabled.should_notify, false); assert.equal(disabled.management_url, undefined);
    service.set({ ...response(), padding: "x".repeat(20_000) });
    assert.equal((await call()).reason, "invalid_response");
    service.set({ error: "private native error" }, 429);
    assert.equal((await call()).reason, "rate_limited");
    service.set({ error: "private native error" }, 500);
    const failed = await call(); assert.equal(failed.reason, "service_unavailable");
    assert(!JSON.stringify(failed).includes("private native error"));
    service.set({}, 307, { location: "/should-not-follow" });
    assert.equal((await call()).reason, "service_unreachable");
    assert(!service.seen.some(item => item.path === "/should-not-follow"));
  } finally { await service.close(); }
});
