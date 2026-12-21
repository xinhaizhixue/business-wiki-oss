# TypeScript runtime contracts

The single bundled runtime owns CLI entry points, machine registration, SQLite migration, retrieval, evidence ingestion, MCP, Hooks, compilation, diagnostics, scheduling and recovery. There is no Python bridge. Keep generated output synchronized with the TypeScript sources and test each actual package.

## Source layout

```text
runtime/src/
  store/schema       SQLite compatibility and repositories
  retrieval/semantic query planning, FTS, vectors, graph and reranking
  pipeline/publisher proposals, review gates and Generations
  media/ingest       documents, visual assets and immutable evidence
  lark/connectors    bounded collectors and plugin protocols
  federation         encrypted team sync and reference server
  worker/doctor      one-shot orchestration and health sweeps
  installer/updater  Hook, scheduler, update and rollback ownership
  ui-server/mcp/cli  human and Agent interfaces
ui/                  browser TypeScript source
src/brainwiki/resources/
                     bundled runtime, UI, schemas, prompts and templates
```

## Non-negotiable compatibility

- IDs and content hashes remain byte-for-byte stable.
- Existing paths and private permissions remain valid.
- Published Generations stay readable and historical snapshots stay immutable.
- Existing `.bwk`, SQLite and Generation artifacts remain readable without a
  data conversion step.
- The foreground Hook remains model-free and does not require a Node package
  install inside a workspace.
- Background Agents remain read-only Proposal producers. Deterministic code
  keeps publication authority.

## Verification matrix

| Area | Required proof |
| --- | --- |
| Store | Existing SQLite fixtures and migration rollback |
| Retrieval | Same gold-suite hit/rank gates and bounded latency |
| Publication | Stable page/claim hashes and idempotent Generation output |
| Agents | TraeX, Codex and Claude Code structured output and sandbox regression tests |
| Scheduler | launchd/systemd install, contention, update and rollback tests |
| Exchange | TypeScript `.bwk` round-trip and conflict tests |
| Security | Redaction vectors, symlink/path traversal and secret gates |
