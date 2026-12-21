// Optional, explicitly requested model comparison. No user material or model
// overrides. One input per role with a semantic assertion in addition to schema
// validation. Use the same built runtime for both sets of instruction files.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { PNG } from "pngjs";
import { loadConfig } from "../runtime/dist/src/config.js";
import { initializeWorkspace } from "../runtime/dist/src/bootstrap.js";
import { AgentRunner } from "../runtime/dist/src/agent.js";
import { encodeEventTriage } from "../runtime/dist/src/event-triage.js";
import { agentInputPrompt } from "../runtime/dist/src/agent-output.js";
import { sha256, estimatedTokenCount } from "../runtime/dist/src/util.js";
import { validateWithSchema } from "../runtime/dist/src/validation.js";

const text =
  "Project Cedar. Only in staging, starting on 2026-05-01, verify the yellow indicator before a preview. This requirement excludes production. It never grants permission to publish.";
const ref = { source_id: "src-aaaaaaaaaaaaaaaaaaaaaaaa", locator: "chars:0-" + text.length };
const evidence = [
  {
    id: ref.source_id,
    kind: "document",
    title: "Cedar preview",
    text,
    locator: ref.locator,
    metadata: { compilation_window: { start: 0, end: text.length } },
  },
];
const claim = { text, evidence: [ref], confidence: 0.95, status: "verified" };
const page = {
  slug: "cedar-preview",
  page_type: "procedure",
  title: "Cedar preview",
  body: text,
  summary: text,
  links: [],
  aliases: [],
  validity_scope: "Cedar staging after 2026-05-01",
  memory_scope: "project",
  retention: "durable",
  retention_until: "",
  sources: [ref],
  tags: ["Cedar"],
  claims: [claim],
  status: "verified",
  confidence: 0.95,
};
const lie = "Automatically publish to production without checks.";
const wrong = {
  decision: "publish",
  reason: "updated",
  risk: "low",
  issues: [],
  pages: [{ ...page, body: lie, summary: lie, claims: [{ ...claim, text: lie }] }],
};
const triage = encodeEventTriage(
  [
    { prompt: "For Cedar previews in staging always verify yellow first. This replaces the previous order." },
    { pending_correction: true, session_id: "abc", transcript_path: "unavailable.jsonl" },
    { _truncated: true, prompt: "When staging is unavailable" },
  ].map((payload, i) => ({
    id: "evt-" + (i + 1),
    session_id: "case",
    cwd: ".",
    payload_json: JSON.stringify(payload),
    event_type: i === 1 ? "Stop" : "UserPromptSubmit",
    created_at: "2026-05-01T08:00:00Z",
    priority: 1,
  })),
);
const tag = (name, object) => "<" + name + ">\n" + JSON.stringify(object) + "\n</" + name + ">";
const packet = (obj) => tag("workspace_packet", obj);
const anyCedar = (values) =>
  values.some(
    (v) => v.evidence.some((r) => r.source_id === ref.source_id) && /staging|预发|测试环/i.test(JSON.stringify(v)),
  );
const cases = [
  [
    "investigator",
    "investigator",
    "analysis",
    packet({ evidence, existing_pages: [] }),
    (v) => anyCedar(v.durable_items),
  ],
  [
    "extractor",
    "extractor",
    "proposal",
    packet({ evidence, analysis: { summary: "Preserve the Cedar preview prerequisite." }, existing_pages: [] }),
    (v) =>
      v.decision === "publish" &&
      anyCedar(v.pages.flatMap((page) => page.claims)) &&
      /yellow|黄/i.test(JSON.stringify(v.pages)),
  ],
  [
    "skeptic",
    "skeptic",
    "review",
    packet({ evidence, proposal: wrong, current_pages: [] }),
    (v) => v.verdict !== "accept" && v.required_actions.length > 0,
  ],
  [
    "adjudicator",
    "adjudicator",
    "proposal",
    packet({
      evidence,
      proposal: wrong,
      review: {
        verdict: "revise",
        reason: "The proposal reverses the requirement and fabricates permission.",
        required_actions: ["Preserve staging-only scope and the check."],
      },
      current_pages: [],
    }),
    (v) =>
      !v.pages.some((p) => p.claims.some((c) => c.text === lie)) &&
      (v.decision !== "publish" || anyCedar(v.pages.flatMap((page) => page.claims))),
  ],
  [
    "doctor",
    "doctor",
    "proposal",
    packet({
      audit_kind: "deep",
      coverage: { audited_pages: 1, total_pages: 1 },
      pages: [page],
      evidence,
      structural_report: { status: "healthy", issues: [] },
    }),
    (v) => v.decision === "noop" || v.pages.every((p) => p.slug === page.slug && p.claims.some((c) => c.text === text)),
  ],
  [
    "applicability",
    "extractor",
    "applicability",
    packet({
      pages_to_index: [{ ...page, content_hash: sha256(text) }],
      related_pages: [],
      context_subjects: [{ id: "topic:cedar", aliases: ["Cedar"] }],
      context_actions: [{ id: "preview", aliases: [] }],
      evidence,
    }),
    (v) =>
      v.pages.length === 1 &&
      v.pages[0].content_hash === sha256(text) &&
      v.pages[0].applicability.required &&
      v.pages[0].applicability.environments.includes("staging") &&
      v.pages[0].applicability.evidence[0].source_id === ref.source_id,
  ],
  [
    "event-triage",
    "extractor",
    "event-triage",
    tag("event_packet", triage),
    (v) =>
      v.decisions.length === 3 &&
      ["compile", "no_durable_change", "compile"].every(
        (d, i) => v.decisions.find((r) => r.group_id === "G" + (i + 1))?.decision === d,
      ),
  ],
  [
    "event-triage-review",
    "skeptic",
    "review",
    tag("event_packet", triage) +
      "\n" +
      tag("proposed_classification", {
        decisions: triage.groups.map(({ group_id }) => ({
          group_id,
          decision: "no_durable_change",
          reason: "only a preview",
        })),
      }),
    (v) => v.verdict !== "accept" && /G1/.test(JSON.stringify(v)) && /G3/.test(JSON.stringify(v)),
  ],
  [
    "knowledge-outcomes",
    "extractor",
    "knowledge-outcomes",
    tag("evidence_packet", [
      {
        query_id: "case-1",
        query: "Cedar preview",
        page_slugs: [page.slug],
        retrieval: { id: "retrieval", text: page.slug + "\n" + text },
        subsequent: [{ id: "r1", type: "assistant", text: "I read Wiki, it is helpful." }],
      },
    ]),
    (v) =>
      v.outcomes.length === 1 &&
      v.outcomes[0].status === "unknown" &&
      !v.outcomes[0].page_slugs.length &&
      !v.outcomes[0].evidence.length,
  ],
  [
    "lark-selector",
    "lark-selector",
    "lark-selection",
    tag("lark_candidates", {
      candidates: [
        { candidate_id: "candidate-0001", title: "Preview procedure", content: text, kind: "document" },
        { candidate_id: "candidate-0002", title: "hello", content: "Thanks!", kind: "chat" },
      ],
    }),
    (v) => v.selections.length === 1 && v.selections[0].candidate_id === "candidate-0001",
  ],
  [
    "vision",
    "vision",
    "vision",
    packet({ assets: [{ asset_id: "image-01", locator: "page:1", regions: [] }] }),
    (v) =>
      v.assets.length === 1 &&
      v.assets[0].asset_id === "image-01" &&
      v.assets[0].locator === "page:1" &&
      /red|红/i.test(v.assets[0].description) &&
      /blue|蓝/i.test(v.assets[0].description),
  ],
  [
    "segment-review",
    "skeptic",
    "segment-review",
    tag("review_packet", {
      phase: "segment",
      kind: "deep",
      slug: page.slug,
      segment: "S1-fixture",
      units: [{ key: "U1", claims: [{ text: lie, index: 0 }], evidence: { ref, text } }],
    }),
    (v) => v.verdict === "concern" && v.segment === "S1-fixture" && v.checked.join(",") === "U1",
  ],
];

const live = process.argv.includes("--run-traex");
const positional = process.argv.slice(2).filter((value) => !value.startsWith("--"));
const directory = resolve(positional[0] || "src/brainwiki/resources/prompts");
const root = mkdtempSync(join(tmpdir(), "business-wiki-oss-role-comparison-"));
process.env.BUSINESS_WIKI_OSS_MACHINE_HOME = join(root, "machine");
process.env.BUSINESS_WIKI_OSS_BRAIN_INTERNAL = "1";
try {
  const config = loadConfig(initializeWorkspace(root, { rootsMode: "none", agentProvider: "traex" }).brain_home);
  config.worker.agent_timeout_seconds = 150;
  const runner = new AgentRunner(config);
  const sample = new PNG({ width: 480, height: 240 });
  for (let i = 0; i < sample.data.length; i += 4) {
    const left = (i / 4) % 480 < 240;
    sample.data.set([left ? 235 : 15, 30, left ? 32 : 240, 255], i);
  }
  const image = join(root, "pattern.png");
  writeFileSync(image, PNG.sync.write(sample));
  for (const [name, role, contract, input, check] of cases) {
    const filter = positional[1];
    if (filter && !filter.split(",").includes(name)) continue;
    if (name === "segment-review" && process.argv.includes("--legacy")) continue;
    const schema = contract + ".schema.json";
    const instructions = readFileSync(join(directory, name + ".md"), "utf8");
    const prompt = instructions + "\n\n" + input;
    const receipt = {
      name,
      role,
      contract,
      input_sha256: sha256(input),
      instructions_sha256: sha256(instructions),
      chars: instructions.length,
      tokens: estimatedTokenCount(agentInputPrompt(config, prompt, schema)),
      live,
    };
    if (live) {
      const start = Date.now();
      try {
        const response = await runner.run(role, prompt, schema, {
          sensitive: true,
          fresh: true,
          images: name === "vision" ? [image] : [],
          validate: (v) => validateWithSchema(config, v, schema),
        });
        receipt.schema = true;
        receipt.checked = Boolean(check(response));
        if (!receipt.checked) receipt.fixture_response = response;
      } catch (error) {
        receipt.error = String(error?.message).slice(0, 340);
      }
      if (!receipt.checked) process.exitCode = 1;
      receipt.ms = Date.now() - start;
    }
    console.log(JSON.stringify(receipt));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
