import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { LarkOnboardingStore, type OnboardingAccount } from "../src/lark-onboarding.js";
import { LARK_SHARE_KINDS, type LarkSharingSelection } from "../src/lark-sharing-intent.js";
import { sha256, redactText, redactValue } from "../src/util.js";

let directory = "", root = "", now = 0, store: LarkOnboardingStore;
const selected = (kinds: string[]): LarkSharingSelection => Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, kinds.includes(kind)])) as LarkSharingSelection;
const account = (id = "a".repeat(32)): OnboardingAccount => ({ id, connected: true, paused: false, sharing: selected(["documents"]) });
const absent = (): undefined => undefined;
const lifetime = 7 * 24 * 3600_000;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "business-wiki-oss-onboarding-"));
  root = join(directory, "onboarding"); now = Date.parse("2026-10-29T00:00:00Z");
  store = new LarkOnboardingStore(root, { now: () => now });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test("invitation capabilities are removed from captured text and structured evidence", () => {
  const receipt = "a".repeat(64);
  for (const input of [`https://wiki.example/lark-sharing.html#onboarding=${receipt}`, `lark onboarding status --receipt "${receipt}"`, JSON.stringify({ receipt }), JSON.stringify({ onboarding_receipt: receipt })]) {
    assert(!redactText(input).includes(receipt));
    assert(redactText(input).includes("[REDACTED]"));
  }
  assert.deepEqual(redactValue({ receipt, onboarding_receipt: receipt, status: "connected" }), { receipt: "[REDACTED]", onboarding_receipt: "[REDACTED]", status: "connected" });
  assert.equal(redactText("receipt: a regular delivery record"), "receipt: a regular delivery record");
});

test("receipts are private random capabilities and status never discovers a host account", async () => {
  let resolved = 0;
  const resolver = (): OnboardingAccount => { resolved += 1; return account(); };
  assert.deepEqual(store.status("f".repeat(64), resolver), { status: "expired" });
  assert.equal(existsSync(root), false);
  const first = await store.create(), second = await store.create();
  assert.match(first.receipt, /^[a-f0-9]{64}$/); assert.notEqual(first.receipt, second.receipt);
  assert.equal(Date.parse(first.expires_at), now + lifetime);
  assert.deepEqual(store.status(first.receipt, resolver), { status: "invited", expires_at: first.expires_at });
  assert.equal(resolved, 0);
  const files = readdirSync(root);
  assert.equal(files.length, 2);
  assert(files.includes(`${sha256(first.receipt)}.json`));
  assert.equal(statSync(root).mode & 0o777, 0o700);
  for (const file of files) {
    const path = join(root, file), text = readFileSync(path, "utf8");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert(!text.includes(first.receipt)); assert(!text.includes(second.receipt));
    assert(!text.includes("account_id"));
  }
});

test("only explicit confirmation binds an account; status is a live safe projection", async () => {
  const invitation = await store.create(), member = account();
  const privateAccount = { ...member, name: "secret-name", token: "secret-token", open_id: "secret-open-id", config_dir: "/private/native/config" };
  const confirmed = await store.confirm(invitation.receipt, privateAccount);
  assert.equal(confirmed.status, "connected");
  assert.deepEqual(confirmed.sharing, selected(["documents"]));
  const serialized = JSON.stringify(confirmed);
  for (const secret of [member.id, "secret-name", "secret-token", "secret-open-id", "/private/native/config", invitation.receipt]) assert(!serialized.includes(secret));
  let calls = 0;
  const resolve = (id: string): OnboardingAccount => { calls += 1; assert.equal(id, member.id); return member; };
  member.paused = true;
  assert.equal(store.status(invitation.receipt, resolve).status, "paused");
  member.paused = false; member.sharing = selected([]);
  assert.equal(store.status(invitation.receipt, resolve).status, "empty_selection");
  member.connected = false;
  assert.equal(store.status(invitation.receipt, resolve).status, "disconnected");
  assert.equal(store.status(invitation.receipt, absent).status, "disconnected");
  assert.equal(store.status(invitation.receipt, () => account("b".repeat(32))).status, "disconnected");
  assert.equal(calls, 3);
});

test("skip cannot revoke, hide or change a completed enrollment", async () => {
  const invitation = await store.create(), member = account(), before = JSON.stringify(member);
  assert.equal((await store.skip(invitation.receipt, absent)).status, "skipped");
  assert.equal(store.status(invitation.receipt, absent).status, "skipped");
  assert.equal((await store.confirm(invitation.receipt, member)).status, "connected");
  assert.equal((await store.skip(invitation.receipt, () => member)).status, "connected");
  assert.equal(JSON.stringify(member), before);
  assert.equal(store.status(invitation.receipt, () => member).status, "connected");
});

test("a forwarded invitation cannot be rebound to a different verified account", async () => {
  const invitation = await store.create(), original = account();
  await store.confirm(invitation.receipt, original);
  await assert.rejects(store.confirm(invitation.receipt, account("b".repeat(32))), /another account/);
  assert.equal((await store.confirm(invitation.receipt, original)).status, "connected");
  const file = JSON.parse(readFileSync(join(root, `${sha256(invitation.receipt)}.json`), "utf8")) as { account_id: string };
  assert.equal(file.account_id, original.id);
});

test("invalid, expired and foreign-instance receipts reveal no account and never create state", async () => {
  const invitation = await store.create();
  const other = new LarkOnboardingStore(join(directory, "other"), { now: () => now });
  const unexpected = (): never => { throw new Error("must not resolve identity"); };
  for (const receipt of ["", "../../accounts", "f".repeat(64)]) {
    assert.deepEqual(store.status(receipt, unexpected), { status: "expired" });
    assert.deepEqual(await store.skip(receipt, unexpected), { status: "expired" });
  }
  assert.deepEqual(other.status(invitation.receipt, unexpected), { status: "expired" });
  assert.deepEqual(await other.skip(invitation.receipt, unexpected), { status: "expired" });
  await assert.rejects(other.confirm(invitation.receipt, account()), /^Error: onboarding invitation is unknown or expired$/);
  await assert.rejects(store.confirm("f".repeat(64), account()), /^Error: onboarding invitation is unknown or expired$/);
  assert.equal(existsSync(other.root), false);
  now += lifetime;
  assert.deepEqual(store.status(invitation.receipt, unexpected), { status: "expired" });
  await assert.rejects(store.confirm(invitation.receipt, account()), /unknown or expired/);
  const next = await store.create();
  assert.equal(existsSync(join(root, `${sha256(invitation.receipt)}.json`)), false);
  assert.equal(store.status(next.receipt, unexpected).status, "invited");
});

test("active invitation storage is bounded and expired entries are reclaimed", async () => {
  mkdirSync(root, { mode: 0o700 });
  for (let index = 0; index < 1000; index += 1) {
    const hash = sha256(`fixture-${index}`);
    writeFileSync(join(root, `${hash}.json`), JSON.stringify({ version: 1, token_hash: hash, created_at: new Date(now).toISOString(), expires_at: new Date(now + lifetime).toISOString() }), { mode: 0o600 });
  }
  await assert.rejects(store.create(), /too many active/);
  assert.equal(readdirSync(root).length, 1000);
  now += lifetime;
  const invitation = await store.create();
  assert.equal(readdirSync(root).length, 1);
  assert.equal(store.status(invitation.receipt, absent).status, "invited");
});

test("symlinks and readable-by-others state fail closed without following private targets", async () => {
  const invitation = await store.create(), path = join(root, `${sha256(invitation.receipt)}.json`);
  chmodSync(path, 0o644);
  assert.deepEqual(store.status(invitation.receipt, absent), { status: "expired" });
  chmodSync(path, 0o600);
  const text = readFileSync(path, "utf8"), target = join(directory, "private-target");
  writeFileSync(target, text, { mode: 0o600 }); rmSync(path); symlinkSync(target, path);
  assert.deepEqual(store.status(invitation.receipt, absent), { status: "expired" });
  await assert.rejects(store.confirm(invitation.receipt, account()), /unknown or expired/);
  assert.equal(readFileSync(target, "utf8"), text);
  const symlinkRoot = join(directory, "symlink-root"); symlinkSync(root, symlinkRoot);
  const unsafe = new LarkOnboardingStore(symlinkRoot, { now: () => now });
  await assert.rejects(unsafe.create(), /unknown or expired/);
});

test("competing skip and confirmation serialize and preserve the verified binding", async () => {
  const invitation = await store.create(), member = account(), resolve = (): OnboardingAccount => member;
  const operations = await Promise.allSettled([store.skip(invitation.receipt, resolve), store.confirm(invitation.receipt, member)]);
  assert(operations.some(result => result.status === "fulfilled"));
  for (const result of operations) if (result.status === "rejected") assert.match(String(result.reason), /another Wiki onboarding invitations is active/);
  await store.confirm(invitation.receipt, member);
  await store.skip(invitation.receipt, resolve);
  assert.equal(store.status(invitation.receipt, resolve).status, "connected");
  assert(!readdirSync(root).some(name => name.endsWith(".lease")));
});
