import { agentInputPrompt, assertAgentInputBudget, withinAgentInputBudget, type AgentInputBudget } from "./agent-output.js";
import type { BusinessWikiConfig, WikiClaim, WikiProposal } from "./contracts.js";
import { aliasCompilerPrompt } from "./evidence-aliases.js";
import { estimatedTokenCount, stableJson } from "./util.js";

type Packet = Record<string, unknown>;
export interface AuditTransport {
  shared_fields: number;
  shared_verified_claims?: number;
  original_chars: number;
  original_tokens: number;
  input_chars: number;
  estimated_tokens: number;
}

// A ruling can contain the same verified claim in the current page, the
// restored draft and the protected list. Keep the list verbatim and refer
// to it only where all three bindings agree, including evidence and order
// within each claim. The two page views keep their own claim ordering.
function sharedHistory(current: WikiClaim[], draft: WikiClaim[], history: Packet[], slug: string) {
  const lists = history.filter(item => item.slug === slug);
  const claims = lists[0]?.claims;
  if (lists.length !== 1 || !Array.isArray(claims) ||
      stableJson(current.filter(c => c.status === "verified")) !== stableJson(claims)) return;
  const keys = new Set(draft.map(stableJson));
  const positions = new Map<string, number>();
  claims.forEach((claim, index) => {
    const key = stableJson(claim);
    if (keys.has(key)) positions.set(key, index + 1);
  });
  if (!positions.size) return;
  const reference = (claim: WikiClaim) => {
    const position = positions.get(stableJson(claim));
    return position ? { protected_claim: position } : claim;
  };
  return { current: current.map(reference), draft: draft.map(reference), count: positions.size };
}

/** Preserve the full proposal, citations and current values. Only an exact
 * duplicate on the same page can be represented by a reference. First try
 * prose alone so both sets of claim bindings remain inline whenever possible. */
function shareCurrentFields(packet: Packet, proposal: WikiProposal, mode: "prose" | "fields" | "history") {
  if (!Array.isArray(packet.current_pages) || !["semantic", "deep"].includes(String(packet.audit_kind))) return;
  const history = mode === "history" ? packet.protected_existing_verified_claims : undefined;
  if (mode === "history" && (!Array.isArray(history) || !history.length)) return;
  const drafts = new Map<string, Packet>();
  let count = 0;
  let sharedClaims = 0;
  const pages = packet.current_pages.map((item: Packet) => {
    const matches = proposal.pages.filter((page) => page.slug === item.slug);
    if (matches.length !== 1 || item.body_truncated || Object.hasOwn(item, "unchanged_from_proposal")) return item;
    const candidate = matches[0]!;
    const view = { ...item };
    const shared: string[] = [];
    const refs = Array.isArray(history) && Array.isArray(item.claims)
      ? sharedHistory(item.claims, candidate.claims, history, candidate.slug) : undefined;
    if (refs) {
      view.claims = refs.current;
      drafts.set(candidate.slug, { ...candidate, claims: refs.draft });
      sharedClaims += refs.count;
      count += 2;
    }
    const fields = mode !== "prose"
      ? (["body", "summary", "claims", "links", "tags", "sources", "applicability"] as const)
      : (["body", "summary"] as const);
    for (const key of fields) {
      if (key === "claims" && refs) continue;
      if (item[key] == null || candidate[key] == null) continue;
      const value = stableJson(item[key]);
      if (value.length < 64 || value !== stableJson(candidate[key])) continue;
      shared.push(key);
      delete view[key];
    }
    if (!shared.length) return view;
    count += shared.length;
    return { ...view, unchanged_from_proposal: shared };
  });
  if (!count || (mode === "history" && !drafts.size)) return;
  const draft = drafts.size ? { ...proposal, pages: proposal.pages.map(p => drafts.get(p.slug) ?? p) } : proposal;
  return { pages, count, draft, sharedClaims };
}

export function auditReviewPrompt(
  config: BusinessWikiConfig,
  packet: Packet,
  stage: "semantic review" | "deep review" | "adjudicator",
  budget: AgentInputBudget,
  render: (packet: Packet) => string,
  record?: (transport: AuditTransport) => void,
): string {
  const adjudicating = stage === "adjudicator";
  const key = adjudicating ? "extractor_proposal" : "proposal";
  const schema = adjudicating ? "proposal.schema.json" : "review.schema.json";
  const ruling = adjudicating ? { config, budget } : undefined;
  const encode = (text: string) => agentInputPrompt(config, aliasCompilerPrompt(text, ruling).prompt, schema);
  const full = render(packet);
  const original = encode(full);
  const fits = withinAgentInputBudget(original, budget);
  if (fits && !adjudicating) return full;
  const proposal = packet[key] as WikiProposal;
  let lastCount = 0;
  for (const mode of ["prose", "fields", "history"] as const) {
    // A ruling may repeat each protected claim three times even when it fits.
    // For an oversized packet, keep trying the least intrusive encoding first.
    if (fits && mode !== "history") continue;
    if (mode === "history" && !adjudicating) break;
    const shared = shareCurrentFields(packet, proposal, mode);
    if (!shared || (mode !== "history" && shared.count === lastCount)) continue;
    lastCount = shared.count;
    const compact =
      "Each current_pages[].unchanged_from_proposal lists fields identical to the same slug in " +
      key + ".pages. Read those exact values for BOTH versions. All other fields are independent. " +
      "Do not copy this transport marker into a response. A shared value is not independent evidence.\n" +
      (shared.sharedClaims ? "Read each {\"protected_claim\":n} as claim n (1-based) in protected_existing_verified_claims " +
        "for the same slug, including status, confidence and exact evidence. Resolve all objections. Never emit markers. " +
        "Omit unchanged protected claims only if another cited claim remains.\n" : "") +
      render({ ...packet, current_pages: shared.pages, [key]: shared.draft });
    const encoded = encode(compact);
    if (!withinAgentInputBudget(encoded, budget)) continue;
    const originalTokens = estimatedTokenCount(original);
    const encodedTokens = estimatedTokenCount(encoded);
    if (fits && (encoded.length >= original.length || encodedTokens >= originalTokens)) return full;
    record?.({
      shared_fields: shared.count,
      ...(shared.sharedClaims ? { shared_verified_claims: shared.sharedClaims } : {}),
      original_chars: original.length,
      original_tokens: originalTokens,
      input_chars: encoded.length,
      estimated_tokens: encodedTokens,
    });
    return compact;
  }
  // Keep the original, fully encoded size for diagnostics and batch splitting.
  assertAgentInputBudget(original, budget, stage);
  return full;
}
