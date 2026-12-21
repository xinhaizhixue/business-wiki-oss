import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { distributionHome } from "./distribution.js";
import { atomicWrite, utcNow } from "./util.js";

export interface UpdateIntent {
  format: 1;
  pid: number;
  nonce: string;
  created_at: string;
}

export class UpdatePreempted extends Error {
  readonly updatePid: number;

  constructor(intent: UpdateIntent) {
    super("Business Wiki background work yielded to a higher-priority update");
    this.name = "UpdatePreempted";
    this.updatePid = intent.pid;
  }
}

function intentPath(): string {
  return join(distributionHome(), "update", "intent.json");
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

export function beginUpdateIntent(): UpdateIntent {
  const intent: UpdateIntent = {
    format: 1,
    pid: process.pid,
    nonce: randomUUID(),
    created_at: utcNow(),
  };
  atomicWrite(intentPath(), `${JSON.stringify(intent, null, 2)}\n`, 0o600);
  return intent;
}

export function activeUpdateIntent(): UpdateIntent | null {
  const path = intentPath();
  if (!existsSync(path)) return null;
  try {
    const intent = JSON.parse(readFileSync(path, "utf8")) as Partial<UpdateIntent>;
    if (intent.format === 1 && typeof intent.nonce === "string" && processAlive(Number(intent.pid))) {
      return intent as UpdateIntent;
    }
  } catch {
    // Atomic writes prevent partial records; malformed leftovers are stale.
  }
  rmSync(path, { force: true });
  return null;
}

export function throwIfUpdateRequested(): void {
  const intent = activeUpdateIntent();
  if (intent) throw new UpdatePreempted(intent);
}

export function isUpdatePreempted(error: unknown): error is UpdatePreempted {
  return error instanceof UpdatePreempted || (error instanceof Error && error.name === "UpdatePreempted");
}

export function clearUpdateIntent(expected: UpdateIntent): void {
  const path = intentPath();
  try {
    const current = JSON.parse(readFileSync(path, "utf8")) as Partial<UpdateIntent>;
    if (current.pid !== expected.pid || current.nonce !== expected.nonce) return;
  } catch {
    return;
  }
  rmSync(path, { force: true });
}
