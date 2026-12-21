import { lstatSync } from "node:fs";
import { join } from "node:path";

/** Do not read credentials or try to reinterpret a bound library as a local one.
 * Treat even a damaged binding or an orphaned attachment as protected data. */
export function assertLocalInstance(home: string): void {
  const entry = lstatSync(home, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isDirectory()) throw new Error("unsafe Business Wiki instance path");
  const state = join(home, "state");
  const metadata = lstatSync(state, { throwIfNoEntry: false });
  if (metadata && !metadata.isDirectory()) throw new Error("unsafe Business Wiki state directory");
  if (
    lstatSync(join(home, "remote-bindings.json"), { throwIfNoEntry: false }) ||
    lstatSync(join(state, "remote-outbox"), { throwIfNoEntry: false }) ||
    lstatSync(join(state, "remote-files"), { throwIfNoEntry: false })
  ) {
    throw new Error(
      "检测到远端知识库绑定或待发送资料。此版本不支持该服务，原始配置与队列已保留。请使用独立的本地知识库。" +
      " This installation cannot open a remotely bound library or its pending transfers. Use a separate local instance.",
    );
  }
}

/** Reject stale selectors before reading or recording against the wrong library. */
export const LOCAL_TARGET_ERROR = "此版本仅支持本地知识库，无法访问指定的远端目标。Remote library selection is unavailable.";

export function assertLocalTarget(value: unknown): void {
  if (value && typeof value === "object" && (Object.hasOwn(value, "connection") || Object.hasOwn(value, "library"))) {
    throw new Error(LOCAL_TARGET_ERROR);
  }
}
