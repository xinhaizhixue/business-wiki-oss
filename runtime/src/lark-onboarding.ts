import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ExclusiveLease } from "./lease.js";
import { LARK_SHARE_KINDS, type LarkSharingSelection } from "./lark-sharing-intent.js";
import { atomicWrite, sha256 } from "./util.js";

const LIFETIME_MS = 7 * 24 * 3600_000;
const MAX_ACTIVE = 1000;
const RECEIPT = /^[a-f0-9]{64}$/;
const ACCOUNT = /^[a-f0-9]{24,64}$/;
const UNKNOWN = "onboarding invitation is unknown or expired";

/** A trusted account projection. No native user configuration or credentials are needed. */
export interface OnboardingAccount {
  id: string;
  connected: boolean;
  paused: boolean;
  sharing: LarkSharingSelection;
}
export type OnboardingAccountResolver = (accountId: string) => OnboardingAccount | null | undefined;
export interface OnboardingStatus {
  status: "invited" | "skipped" | "connected" | "paused" | "disconnected" | "empty_selection" | "expired";
  expires_at?: string;
  sharing?: LarkSharingSelection;
}
interface Invitation {
  version: 1;
  token_hash: string;
  created_at: string;
  expires_at: string;
  skipped?: boolean;
  account_id?: string;
}

/**
 * A receipt can observe only the outcome of this invitation. It is never an OAuth
 * claim, a management session, or proof of the identity of a chat's current sender.
 */
export class LarkOnboardingStore {
  readonly root: string;
  private readonly now: () => number;

  constructor(root: string, options: { now?: () => number } = {}) {
    this.root = root;
    this.now = options.now ?? Date.now;
  }

  private directory(create = false): void {
    if (create) mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const metadata = lstatSync(this.root);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) throw new Error(UNKNOWN);
    if (create) chmodSync(this.root, 0o700);
    else if ((metadata.mode & 0o077) !== 0) throw new Error(UNKNOWN);
  }

  private path(hash: string): string { return join(this.root, `${hash}.json`); }

  private read(hash: string): Invitation {
    if (!RECEIPT.test(hash)) throw new Error(UNKNOWN);
    this.directory();
    const path = this.path(hash), metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || (typeof process.getuid === "function" && metadata.uid !== process.getuid()) || metadata.size > 4096) throw new Error(UNKNOWN);
    const value = JSON.parse(readFileSync(path, "utf8")) as Invitation;
    if (value.version !== 1 || value.token_hash !== hash || !Number.isFinite(Date.parse(value.created_at)) || !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) - Date.parse(value.created_at) !== LIFETIME_MS || (value.skipped !== undefined && typeof value.skipped !== "boolean") || (value.account_id !== undefined && !ACCOUNT.test(value.account_id))) throw new Error(UNKNOWN);
    return value;
  }

  private invitation(receipt: string): Invitation {
    if (!RECEIPT.test(receipt)) throw new Error(UNKNOWN);
    const hash = sha256(receipt);
    let value: Invitation;
    try { value = this.read(hash); } catch { throw new Error(UNKNOWN); }
    if (!timingSafeEqual(Buffer.from(hash), Buffer.from(value.token_hash)) || Date.parse(value.expires_at) <= this.now()) throw new Error(UNKNOWN);
    return value;
  }

  private save(value: Invitation): void { atomicWrite(this.path(value.token_hash), `${JSON.stringify(value)}\n`, 0o600); }

  private projection(value: Invitation, resolveAccount: OnboardingAccountResolver): OnboardingStatus {
    if (!value.account_id) return { status: value.skipped ? "skipped" : "invited", expires_at: value.expires_at };
    const account = resolveAccount(value.account_id);
    if (!account || account.id !== value.account_id) return { status: "disconnected", expires_at: value.expires_at };
    const sharing = Object.fromEntries(LARK_SHARE_KINDS.map(kind => [kind, account.sharing[kind] === true])) as LarkSharingSelection;
    const status = !account.connected ? "disconnected" : account.paused ? "paused" : !LARK_SHARE_KINDS.some(kind => sharing[kind]) ? "empty_selection" : "connected";
    return { status, expires_at: value.expires_at, sharing };
  }

  async create(): Promise<{ receipt: string; expires_at: string }> {
    this.directory(true);
    return new ExclusiveLease(join(this.root, "invitations"), "Wiki onboarding invitations").run(async () => {
      let active = 0;
      for (const name of readdirSync(this.root)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        try {
          const value = this.read(name.slice(0, -5));
          if (Date.parse(value.expires_at) <= this.now()) { rmSync(join(this.root, name)); continue; }
        } catch { /* Unknown files count toward the cap; do not follow or remove them. */ }
        active += 1;
      }
      if (active >= MAX_ACTIVE) throw new Error("too many active Wiki onboarding invitations; reuse an existing invitation or retry after expiry");
      const receipt = randomBytes(32).toString("hex"), created = this.now();
      const value: Invitation = { version: 1, token_hash: sha256(receipt), created_at: new Date(created).toISOString(), expires_at: new Date(created + LIFETIME_MS).toISOString() };
      this.save(value);
      return { receipt, expires_at: value.expires_at };
    });
  }

  /** Read-only and side-effect-free: never calls a native CLI, refreshes auth, or creates files. */
  status(receipt: string, resolveAccount: OnboardingAccountResolver): OnboardingStatus {
    let value: Invitation;
    try { value = this.invitation(receipt); } catch { return { status: "expired" }; }
    return this.projection(value, resolveAccount);
  }

  /** Skip changes only reminder state. A completed enrollment always takes precedence. */
  async skip(receipt: string, resolveAccount: OnboardingAccountResolver): Promise<OnboardingStatus> {
    try { this.directory(); } catch { return { status: "expired" }; }
    return new ExclusiveLease(join(this.root, "invitations"), "Wiki onboarding invitations").run(async () => {
      let value: Invitation;
      try { value = this.invitation(receipt); } catch { return { status: "expired" }; }
      value.skipped = true;
      this.save(value);
      return this.projection(value, resolveAccount);
    });
  }

  /** Only a trusted server after explicit, native-verified browser confirmation may call this. */
  async confirm(receipt: string, account: OnboardingAccount): Promise<OnboardingStatus> {
    if (!ACCOUNT.test(account.id)) throw new Error(UNKNOWN);
    try { this.directory(); } catch { throw new Error(UNKNOWN); }
    return new ExclusiveLease(join(this.root, "invitations"), "Wiki onboarding invitations").run(async () => {
      const value = this.invitation(receipt);
      if (value.account_id && value.account_id !== account.id) throw new Error("onboarding invitation has already been confirmed by another account");
      value.account_id = account.id;
      this.save(value);
      return this.projection(value, () => account);
    });
  }
}

export { LarkOnboardingStore as OnboardingStore };
