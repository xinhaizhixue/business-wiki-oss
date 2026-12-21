import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunner } from "../src/agent.js";
import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import type { WikiPage, WikiProposal } from "../src/contracts.js";
import { addText } from "../src/ingest.js";
import { Store } from "../src/store.js";

export interface ReviewPacket {
  phase: "coherence" | "segment";
  segment: string;
  units: Array<{ key: string; body?: { text: string }; evidence?: { text: string }; claims?: unknown[] }>;
  linked_excerpts?: Array<{ keys: string[]; excerpts: Array<{ start: number; end: number; text: string }> }>;
}

export function proposal(pages: WikiPage[]): WikiProposal {
  return { decision: "publish", risk: "low", reason: "maintenance fixture", pages, issues: [] };
}
export const smallBudget = { maxChars: 20000, maxTokens: 5000 };

export type MaintenanceFixture = Awaited<ReturnType<typeof maintenanceFixture>>;
export async function maintenanceFixture() {
  const root = mkdtempSync(join(tmpdir(), "wiki-maintenance-"));
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const source = (
      await addText(
        config,
        store,
        "The menu gate requires the documented release target. Existing records must keep their exact evidence references.",
        "Maintenance evidence",
        "operation-record",
      )
    ).source_id;
    store.finishItems("sources", [source]);
    function page(slug: string): WikiPage {
      return {
        slug,
        page_type: "reference",
        title: slug,
        aliases: [],
        summary: "A source-backed gate",
        body: "The menu gate requires the documented release target.",
        memory_scope: "project",
        retention: "durable",
        retention_until: "",
        validity_scope: "fixture",
        status: "verified",
        confidence: 0.9,
        tags: [],
        links: [],
        claims: [
          {
            text: "The menu gate requires the documented release target.",
            status: "provisional",
            confidence: 0.7,
            evidence: [{ source_id: source, locator: "chars:0-59" }],
          },
        ],
        sources: [{ source_id: source, locator: "chars:0-59" }],
      };
    }
    function segmentRunner(
      visit: (packet: ReviewPacket, role: string) => Record<string, unknown> | void,
    ): AgentRunner {
      return {
        config,
        async run(role: string, text: string, schema: string) {
          if (schema !== "segment-review.schema.json")
            return { decision: "noop", risk: "low", reason: "normal", pages: [], issues: [] };
          const packet: ReviewPacket = JSON.parse(
            text.split("<review_packet>\n")[1]!.split("\n</review_packet>")[0]!,
          );
          const override = visit(packet, role);
          return {
            segment: packet.segment,
            checked: packet.units.map((item) => item.key),
            verdict: "clear",
            summary: "Checked release target and supporting records",
            ...override,
          };
        },
      } as unknown as AgentRunner;
    }

    return { root, config, store, source, page, segmentRunner, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
