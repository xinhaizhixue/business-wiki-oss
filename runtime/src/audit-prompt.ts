import { agentInputPrompt, assertAgentInputBudget, withinAgentInputBudget, type AgentInputBudget } from "./agent-output.js";
import type { BusinessWikiConfig, WikiProposal } from "./contracts.js";
import { aliasCompilerPrompt } from "./evidence-aliases.js";
import { estimatedTokenCount, stableJson } from "./util.js";

type Packet = Record<string, unknown>;
export interface AuditTransport {
  shared_fields: number;
  original_chars: number;
  original_tokens: number;
  input_chars: number;
  estimated_tokens: number;
}

/** Preserve the full proposal, citations and current values. Only an exact
 * duplicate on the same page can be represented by a reference. First try
 * prose alone so both sets of claim bindings remain inline whenever possible. */
function shareCurrentFields(packet: Packet, proposal: WikiProposal, includeClaims: boolean) {
  if (!Array.isArray(packet.current_pages) || !["semantic", "deep"].includes(String(packet.audit_kind))) return;
  let count = 0;
  const pages = packet.current_pages.map((item: Packet) => {
    const matches = proposal.pages.filter((page) => page.slug === item.slug);
    if (matches.length !== 1 || item.body_truncated || Object.hasOwn(item, "unchanged_from_proposal")) return item;
    const candidate = matches[0]!;
    const view = { ...item };
    const shared: string[] = [];
    const fields = includeClaims
      ? (["body", "summary", "claims", "links", "tags", "sources", "applicability"] as const)
      : (["body", "summary"] as const);
    for (const key of fields) {
      if (item[key] == null || candidate[key] == null) continue;
      const value = stableJson(item[key]);
      if (value.length < 64 || value !== stableJson(candidate[key])) continue;
      shared.push(key);
      delete view[key];
    }
    if (!shared.length) return item;
    count += shared.length;
    return { ...view, unchanged_from_proposal: shared };
  });
  return count ? { pages, count } : undefined;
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
  if (withinAgentInputBudget(original, budget)) return full;
  const proposal = packet[key] as WikiProposal;
  let lastCount = 0;
  for (const includeClaims of [false, true]) {
    const shared = shareCurrentFields(packet, proposal, includeClaims);
    if (!shared || shared.count === lastCount) continue;
    lastCount = shared.count;
    const compact =
      "Each current_pages[].unchanged_from_proposal lists fields identical to the same slug in " +
      key + ".pages. Read those exact values for BOTH versions. All other fields are independent. " +
      "Do not copy this transport marker into a response. A shared value is not independent evidence.\n" +
      render({ ...packet, current_pages: shared.pages });
    const encoded = encode(compact);
    if (!withinAgentInputBudget(encoded, budget)) continue;
    record?.({
      shared_fields: shared.count,
      original_chars: original.length,
      original_tokens: estimatedTokenCount(original),
      input_chars: encoded.length,
      estimated_tokens: estimatedTokenCount(encoded),
    });
    return compact;
  }
  // Keep the original, fully encoded size for diagnostics and batch splitting.
  assertAgentInputBudget(original, budget, stage);
  return full;
}
