import type { Store } from "./store.js";
import { plaintextDeclaration, redactEvidence } from "./storage-policy.js";
import { sha256, stableJson } from "./util.js";

export interface LarkReceiptKey {
  provider: string;
  stream: string;
  external: string;
  version: string;
  uri: string;
  nativeTitle: string;
  payload: { content_hash: string; kind: string; observed_at: string };
}

type CollectorAccount = { account_id: string; consent_version?: number };

// The same immutable bytes may be encountered by several accounts or imports.
// Bind the label to this selection without copying an account identifier.
export function selectionDigest(title: string, account?: CollectorAccount): string {
  return sha256(stableJson([title, account?.account_id ?? null, account ? account.consent_version ?? 1 : null]));
}

function fields(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return;
  try {
    const data: unknown = JSON.parse(value);
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* An incomplete receipt is not proof of a replay. */ }
}

/**
 * Overlapping windows can select the same item with a different generated
 * headline. Reuse only that label. The caller still checks consent, runs
 * selection, ingests the bytes and compares every other origin field.
 */
export function larkOriginTitle(
  store: Store, item: LarkReceiptKey, content: string, proposed: string,
  sanitizeTitle: (title: string) => string, account?: CollectorAccount,
): { title: string; nativeTitleHash?: string } {
  const fresh = { title: proposed };
  const db = store.connect();
  try {
    const previous = db.prepare(`
      SELECT c.title AS native_title, c.payload_json, o.title, s.content_hash, s.metadata_json
      FROM collector_items c
      JOIN source_origins o ON o.source_id=c.source_id AND o.original_uri=c.original_uri
      JOIN sources s ON s.id=c.source_id
      WHERE c.provider=? AND c.stream=? AND c.external_id=? AND c.external_version=?
        AND c.original_uri=? AND c.status='done' AND o.source_version=c.external_version
    `).get(item.provider, item.stream, item.external, item.version, item.uri);
    if (!previous) return fresh;
    const payload = fields(previous.payload_json);
    const label = previous.title;
    if (!payload || typeof label !== "string" || !label || label.length > 300) return fresh;
    if ("selection_digest" in payload) {
      if (payload.selection_digest !== selectionDigest(label, account)) return fresh;
    } else {
      // Before the per-receipt digest, require the original collector and consent.
      const metadata = fields(previous.metadata_json);
      if (metadata?.provider !== "lark" || metadata.collector_account !== account?.account_id
        || metadata.sharing_consent_version !== (account ? account.consent_version ?? 1 : undefined)) return fresh;
    }
    if (previous.native_title !== item.nativeTitle) {
      // A real rename needs review even when the selector proposes the same label.
      return { ...fresh, nativeTitleHash: sha256(item.nativeTitle) };
    }
    if (payload.kind !== item.payload.kind || payload.content_hash !== item.payload.content_hash
      || previous.content_hash !== sha256(redactEvidence(content))
      || plaintextDeclaration(label) || sanitizeTitle(label) !== label) return fresh;
    return { title: label };
  } finally {
    store.release(db);
  }
}
