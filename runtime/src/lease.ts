import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { atomicWrite, utcNow } from "./util.js";

interface LeaseRecord {
  format: 1;
  pid: number;
  nonce: string;
  acquired_at: string;
  purpose: string;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ExclusiveLease {
  readonly path: string;
  readonly purpose: string;
  readonly nonce = randomUUID();
  private held = false;

  constructor(path: string, purpose: string) {
    this.path = `${path}.lease`;
    this.purpose = purpose;
  }

  acquire(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        mkdirSync(this.path, { mode: 0o700 });
        const record: LeaseRecord = {
          format: 1,
          pid: process.pid,
          nonce: this.nonce,
          acquired_at: utcNow(),
          purpose: this.purpose,
        };
        atomicWrite(`${this.path}/owner.json`, `${JSON.stringify(record, null, 2)}\n`, 0o600);
        this.held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let owner: Partial<LeaseRecord> = {};
        try {
          owner = JSON.parse(readFileSync(`${this.path}/owner.json`, "utf8")) as Partial<LeaseRecord>;
        } catch {
          // An owner that is still creating the manifest receives a grace period.
        }
        let age = 0;
        try {
          age = Date.now() - statSync(this.path).mtimeMs;
        } catch {
          continue;
        }
        const recordedPid = Number(owner.pid ?? 0);
        const hasRecordedOwner = Number.isInteger(recordedPid) && recordedPid > 0;
        if ((hasRecordedOwner && processAlive(recordedPid)) || (!hasRecordedOwner && age < 30_000)) {
          throw new Error(`another ${this.purpose} is active${owner.pid ? ` (pid ${owner.pid})` : ""}`);
        }
        rmSync(this.path, { recursive: true, force: true });
      }
    }
    throw new Error(`could not acquire ${this.purpose} lease`);
  }

  release(): void {
    if (!this.held) return;
    try {
      const owner = JSON.parse(readFileSync(`${this.path}/owner.json`, "utf8")) as Partial<LeaseRecord>;
      if (owner.nonce !== this.nonce || owner.pid !== process.pid) throw new Error(`refusing to release a replaced ${this.purpose} lease`);
      rmSync(this.path, { recursive: true, force: true });
    } finally {
      this.held = false;
    }
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.acquire();
    try {
      return await operation();
    } finally {
      this.release();
    }
  }
}
