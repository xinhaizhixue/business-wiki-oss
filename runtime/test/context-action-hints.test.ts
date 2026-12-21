import assert from "node:assert/strict";
import test from "node:test";
import { contextActionHints, knownContextActions } from "../src/context-identity.js";
import type { Store } from "../src/store.js";
import { preserveVerifiedClaims, protectedExistingClaims } from "../src/normalization.js";
import type { WikiProposal } from "../src/contracts.js";

test("compiler action hints have a character bound and prioritize relevant names without editing the catalog", () => {
  const pages = Array.from({ length: 220 }, (_, index) => ({ applicability: { actions: [{
    id: `action-${String(index).padStart(3, "0")}`,
    aliases: Array.from({ length: 24 }, (_, alias) => `operation ${index} alternative ${alias} with detailed naming guidance`),
  }] } }));
  pages[219]!.applicability.actions[0]!.aliases.push("Associate ticket before release");
  // Put the relevant alias inside the ordinary canonical per-action limit.
  pages[219]!.applicability.actions[0]!.aliases[0] = "Associate ticket before release";
  const store = { contextCatalog: () => pages } as unknown as Store;
  const before = JSON.stringify(pages), catalog = knownContextActions(store);
  assert.ok(JSON.stringify(catalog).length > 100000);
  const hints = contextActionHints(store, "Associate ticket before release; then validate the binding.");
  assert.ok(JSON.stringify(hints.actions).length <= 6000);
  assert.equal(hints.actions[0]!.id, "action-219");
  assert.equal(hints.coverage.total, 220);
  assert.equal(hints.coverage.supplied, hints.actions.length);
  assert.equal(hints.coverage.complete, false);
  assert.equal(JSON.stringify(pages), before);
  for (const action of hints.actions) assert.deepEqual(action, catalog.find(item => item.id === action.id));
});

test("a small action catalog remains complete and is only a naming hint", () => {
  const store = { contextCatalog: () => [{ applicability: { actions: [{ id: "bind", aliases: ["关联"] }] } }] } as unknown as Store;
  const hints = contextActionHints(store, "关联之后发布");
  assert.deepEqual(hints.actions, [{ id: "bind", aliases: ["关联"] }]);
  assert.equal(hints.coverage.complete, true);
  assert.match(hints.coverage.meaning, /not source evidence, permissions, required context/);
});

test("a noop requires no full-library page/claim scan to preserve protected history", () => {
  const store = { currentWikiPages: () => { throw new Error("unexpected full-library scan"); },
    wikiPage: () => { throw new Error("a noop updates no page"); } } as unknown as Store;
  const proposal: WikiProposal = { decision: "noop", risk: "low", reason: "no new durable evidence", pages: [], issues: [] };
  assert.deepEqual(preserveVerifiedClaims(store, proposal), proposal);
  assert.deepEqual(protectedExistingClaims(store, proposal), []);
});
