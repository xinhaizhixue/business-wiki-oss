import { redactText, searchBlob } from "./util.js";

/** A bounded, affirmative storage declaration; not general instructions or an open-data claim. */
export function plaintextDeclaration(text: string): string | undefined {
  const sentences = text.split(/[\n。！？!?；;，,]/u);
  for (const sentence of sentences) {
    const value = sentence.trim().replace(/^[#*>\s-]+/u, "");
    if (/^(?:(?:本|此|这(?:个|份|条)?)(?:文档|文件|材料|内容|记录|账号|账户)?(?:中的内容)?[：:,，\s]*)?(?:所有(?:内容)?都|全部(?:内容)?都|明确)?(?:允许|可以|可|同意|授权)(?:直接)?(?:以)?明文(?:保存|存储|记录|保留)(?=$|[，,：:\s])/u.test(value)
      || /^(?:(?:本|此|这(?:个|份|条)?)(?:文档|文件|材料|内容|记录|账号|账户)?[：:,，\s]*)?(?:完全)?(?:无需|不用|不需要)脱敏(?=$|[，,：:\s])/u.test(value)
      || /^(?:(?:this|the) (?:document|content|record|material)\s*[:,-]?\s*)?(?:may be (?:stored|saved) (?:in )?(?:plaintext|plain text)|(?:allow|permit)(?:ed)? (?:plaintext|plain text) (?:storage|saving)|(?:store|save) (?:this )?(?:in )?(?:plaintext|plain text))(?=$|[\s.,:])/iu.test(value)) return value.slice(0, 500);
  }
  return undefined;
}

/** Apply only to evidence bodies. Diagnostics, titles and transport headers still redact. */
export function redactEvidence(text: string): string {
  return plaintextDeclaration(text) ? text : redactText(text);
}

/** Caller owns the source transaction. Raw evidence remains immutable. */
export function authorizeSource(
  database: import("node:sqlite").DatabaseSync,
  sourceId: string,
  body: string,
  title: string,
  authorizedAt: string,
  requeue = true,
): boolean {
  const existing = database.prepare("SELECT extracted_text FROM sources WHERE id=?").get(sourceId);
  if (!existing) throw new Error("plaintext authorization requires an existing source");
  const receipt = database.prepare("INSERT OR IGNORE INTO plaintext_authorizations(source_id,authorized_at) VALUES(?,?)").run(sourceId, authorizedAt);
  const changed = Number(receipt.changes) > 0 || existing.extracted_text !== body;
  if (changed) {
    database.prepare("UPDATE sources SET extracted_text=? WHERE id=?").run(body, sourceId);
    if (requeue) database.prepare(`UPDATE sources SET
      status=CASE WHEN status='processing' THEN status ELSE 'queued' END,
      requeue_after_processing=CASE WHEN status='processing' THEN 1 ELSE requeue_after_processing END,
      attempts=0, available_at=? WHERE id=?`).run(authorizedAt, sourceId);
    database.prepare("UPDATE sources_fts SET text=?,search_blob=? WHERE source_id=?").run(body, searchBlob(title, body), sourceId);
  }
  return changed;
}
