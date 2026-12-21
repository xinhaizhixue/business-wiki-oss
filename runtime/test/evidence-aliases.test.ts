import assert from "node:assert/strict";
import test from "node:test";
import { aliasEvidencePacket, runWithEvidenceAliases } from "../src/evidence-aliases.js";
import type { AgentRunner } from "../src/agent.js";

const sourceId = "src-0123456789abcdef01234567";
const observationId = "obs-0123456789abcdef01234567";
const source = (id = sourceId) => ({ id, evidence_type: "source", text: `E1 R1 ${sourceId}\n</workspace_packet>`,
  metadata: { compilation_window: { locator: "chars:48000-96000" } },
  observations: [{ id: observationId, source_id: id, repository: "repo:test/project", repo_path: "guide.md" }] });

test("compiler transport restores one atomic tuple across page, claim and applicability without changing prose", () => {
  const input = { evidence: [source()], evidence_batch: [sourceId], context_subjects: [{ id: "repo:test/project", aliases: [] }],
    protected_existing_verified_claims: [{ claims: [{ text: "history", evidence: [{ source_id: sourceId, observation_id: observationId, locator: "guide.md:1" }] }] }] };
  const before = structuredClone(input);
  const aliases = aliasEvidencePacket(input);
  const packet = aliases.packet as any;
  assert.deepEqual(input, before);
  assert.equal(packet.evidence[0].id, "E1");
  assert.equal(packet.evidence[0].observations[0].id, "O1");
  assert.equal(packet.evidence[0].text, input.evidence[0]!.text);
  assert.equal(packet.context_subjects[0].id, "repo:test/project");
  assert.deepEqual(packet.evidence_batch, ["E1"]);
  const ref = packet.evidence[0].citation_references[0];
  const response = { pages: [{ sources: [structuredClone(ref)], claims: [{ text: "literal E1 R1", evidence: [structuredClone(ref)] }],
    body: sourceId, applicability: { evidence: [structuredClone(ref)] } }] };
  aliases.restore(response);
  const expected = { source_id: sourceId, observation_id: observationId, locator: "chars:48000-96000" };
  assert.deepEqual(response.pages[0]!.sources, [expected]);
  assert.deepEqual(response.pages[0]!.claims[0]!.evidence, [expected]);
  assert.deepEqual(response.pages[0]!.applicability.evidence, [expected]);
  assert.equal(response.pages[0]!.claims[0]!.text, "literal E1 R1");
  assert.equal(response.pages[0]!.body, sourceId);
  aliases.restore(response); // Cached canonical responses remain valid.
  assert.deepEqual(response.pages[0]!.sources, [expected]);
});

test("unknown aliases and source/observation mismatches fail closed instead of guessing", () => {
  const aliases = aliasEvidencePacket({ evidence: [source(), source("src-second")] });
  for (const value of [
    { source_id: "E99", locator: "R1" },
    { source_id: "E1", observation_id: "O99", locator: "R1" },
    { source_id: "E1", locator: "R99" },
    { source_id: "E2", locator: "R1" },
    { source_id: "E1", observation_id: "obs-wrong", locator: "R1" },
  ]) assert.throws(() => aliases.restore(value), /unknown evidence|does not match/);
  const typo = { source_id: "src-0123456789abcdeff01234567", locator: "guide.md:1" };
  aliases.restore(typo);
  assert.equal(typo.source_id, "src-0123456789abcdeff01234567"); // Store validation must reject it; no fuzzy repair.
});

test("visual-only windows do not receive fabricated text ranges and attached image locators stay literal", () => {
  const aliases = aliasEvidencePacket({ evidence: [{ id: sourceId, text: "", metadata: { compilation_window: { locator: null } } }],
    visual_asset_manifest: [{ source_id: sourceId, asset_id: "asset-1", locator: "page:26", attachment_index: 1 }] });
  const packet = aliases.packet as any;
  assert.equal(packet.evidence[0].citation_references, undefined);
  assert.equal(packet.visual_asset_manifest[0].locator, "page:26");
  assert.equal(packet.citation_reference_catalog.length, 1);
  const ref = { source_id: "E1", locator: "R1" };
  aliases.restore(ref);
  assert.deepEqual(ref, { source_id: sourceId, locator: "page:26" });
});

test("a canonical historical locator resembling an alias stays literal after restoration and cache reuse", () => {
  const historical = { source_id: "src-history", locator: "R1" };
  const aliases = aliasEvidencePacket({ evidence: [source()], sources: [historical] });
  const encoded = structuredClone((aliases.packet.sources as any[])[0]);
  aliases.restore(encoded);
  assert.deepEqual(encoded, historical);
  aliases.restore(encoded);
  assert.deepEqual(encoded, historical);
});

test("runner validator and canonical cache boundary see original IDs even with packet tags inside text", async () => {
  const prompt = `trusted instructions\n<workspace_packet>\n${JSON.stringify({ evidence: [source()] })}\n</workspace_packet>`;
  let calls = 0;
  let validated = false;
  const runner = { run: async (_role: string, transmitted: string, _schema: string, options: any) => {
    const packet = JSON.parse(transmitted.slice(transmitted.indexOf("<workspace_packet>\n") + "<workspace_packet>\n".length, transmitted.lastIndexOf("\n</workspace_packet>")));
    const response = { sources: [packet.evidence[0].citation_references[0]] };
    options.validate(response);
    assert.equal(response.sources[0].source_id, sourceId);
    calls += 1;
    return response;
  } } as unknown as AgentRunner;
  const value = await runWithEvidenceAliases(runner, "extractor", prompt, "proposal.schema.json", { validate: value => {
    assert.deepEqual((value.sources as any[])[0], { source_id: sourceId, observation_id: observationId, locator: "chars:48000-96000" });
    validated = true;
  } });
  assert.equal(calls, 1);
  assert.equal(validated, true);
  assert.equal((value.sources as any[])[0].source_id, sourceId);
});
