#!/usr/bin/env node
import { readerPage } from "./corrections.js";
import { VERSION } from "./version.js";
import { assertLocalInstance, assertLocalTarget, LOCAL_TARGET_ERROR } from "./local-instance.js";
import { isSharedAgentSession } from "./lark-native-provider.js";

import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync, statSync } from "node:fs";

import { buildDigest, buildBrief, buildSearchContext, knowledgeValueReport, suggestRunbooks } from "./intelligence.js";
import { assessKnowledgeUse } from "./knowledge-outcomes.js";
import { loadConfig, resolveActiveBrainHome } from "./config.js";
import { refreshUpdateNotice, requestUpdateNotice } from "./update-notice.js";
import { queryOptions, queryOutput } from "./query-contract.js";
import type { BusinessWikiConfig, SearchFilters } from "./contracts.js";
import { captureHook } from "./hook.js";
import { serveMcp } from "./mcp.js";
import { proposeCorrection, remember } from "./sources.js";
import { queueRemember } from "./spool.js";
import { addPath, addText, addUrl, ingestExternalText } from "./ingest.js";
import { Store } from "./store.js";
import { recordInteraction } from "./query-usage.js";
import { contextIndexStatus, indexApplicability } from "./context-index.js";
import { Worker, WorkerBusy } from "./worker.js";
import { workerReceipt } from "./worker-receipt.js";
import { connectorCatalog, runConnector } from "./connectors.js";
import { applyPackage, buildPackage, clipboardText, previewPackage, readPackage } from "./exchange.js";
import {
  generateFederationKeys,
  publishDirectory,
  publishPlainDirectory,
  publishRemote,
  pullDirectory,
  pullPlainDirectory,
  pullRemote,
} from "./federation.js";
import { serveFederation } from "./federation-server.js";
import { Doctor } from "./doctor.js";
import { repairKnowledgeNavigation } from "./knowledge-maintenance.js";
import { compileReviewedEvents, triageQueuedEvents } from "./event-triage.js";
import { replayOriginalEvent } from "./event-replay.js";
import { storageFootprint } from "./storage-footprint.js";
import { ExclusiveLease } from "./lease.js";
import { join } from "node:path";
import { initializeWorkspace } from "./bootstrap.js";
import { agentStatus, installInstance, installPortableSkill, setAgentModel, setAgentProvider, uninstallInstance } from "./installer.js";
import {
  agentEnvironmentStatus,
  clearAgentEnvironmentResolver,
  clearAgentEnvironmentScope,
  removeAgentEnvironmentVariable,
  setAgentEnvironmentResolver,
  setAgentEnvironmentVariable,
  testAgentEnvironment,
  type AgentAdapter,
} from "./agent-settings.js";
import { pruneUpdateHistory, updateRuntime } from "./updater.js";
import { modelHealthStatus, nodeRuntimeInfo, runtimeStatus } from "./status.js";
import { deleteSource, previewSourceDeletion } from "./deletion.js";
import {
  collectLarkAll,
  collectorHealth,
  collectorPlan,
  importLarkDocument,
  larkGroupPolicy,
  listLarkGroups,
  setLarkEnabled,
  setLarkGroupMode,
  LARK_STREAMS,
} from "./lark.js";
import { LarkSharing, LARK_SHARE_KINDS, LARK_SHARING_NOTICE } from "./lark-sharing.js";
import { larkSharingManagementLink, parseLarkShareList } from "./lark-sharing-intent.js";
import { requestLarkOnboarding } from "./lark-onboarding-client.js";
import { answerTemplateFile, evaluateFile, goldCandidatesFromTraces, writeEvaluation } from "./evaluation.js";
import { sourceCoverageReport, sourceExcerpt } from "./source-coverage.js";
import { sourcePageArguments, sourcePages } from "./source-pages.js";
import { refreshClaimFreshness } from "./freshness.js";
import { serveUi } from "./ui-server.js";
import { activeInstances, instanceId as registryInstanceId } from "./registry.js";
import { AgentRunner } from "./agent.js";
import { Pipeline } from "./pipeline.js";
import { validateWithSchema } from "./validation.js";
import {
  applyPageTierPlan,
  applyPhysicalStoragePlan,
  pageTierPlan,
  physicalStoragePlan,
  physicalStorageStatus,
  rehydrateArchive,
} from "./physical-storage.js";
import { applyGenerationHistoryPlan, generationHistoryPlan, generationHistoryPlanSummary } from "./history-compaction.js";

import { verifySourceQuotes } from "./citations.js";
import { backfillSources } from "./source-backfill.js";

const TYPESCRIPT_COMMANDS = new Set([
  "skill",
  "version",
  "instances",
  "status",
  "search",
  "brief",
  "context",
  "value",
  "feedback",
  "hook",
  "remember",
  "correct",
  "digest",
  "runbook",
  "mcp",
  "work",
  "queue",
  "add",
  "ingest-external",
  "connector",
  "export",
  "import",
  "federate",
  "storage",
  "doctor",
  "init",
  "install",
  "uninstall",
  "update",
  "upgrade",
  "delete",
  "retry",
  "reprocess",
  "collect-lark",
  "lark",
  "import-lark-doc",
  "eval",
  "coverage",
  "citation",
  "freshness",
  "ui",
  "agent",
  "probe-models",
]);

interface ParsedGlobal {
  brainHome?: string;
  registeredCwd?: string;
  command?: string;
  commandArgs: string[];
  versionFlag?: boolean;
}

function parseGlobal(args: string[]): ParsedGlobal {
  const result: ParsedGlobal = { commandArgs: [] };
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--brain-home") {
      const next = args[++index];
      if (!next) throw new Error("--brain-home requires a path");
      result.brainHome = next;
      continue;
    }
    if (value === "--registered-cwd") {
      const next = args[++index];
      if (!next) throw new Error("--registered-cwd requires a path");
      result.registeredCwd = next;
      continue;
    }
    if (!result.command && value && !value.startsWith("-")) {
      result.command = value;
      result.commandArgs = args.slice(index + 1);
      break;
    }
    if (value === "--version") {
      result.command = "version";
      result.commandArgs = [];
      result.versionFlag = true;
      break;
    }
  }
  return result;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function has(args: string[], name: string): boolean {
  return args.includes(name);
}

function options(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) values.push(args[index + 1]!);
  }
  return values;
}

function positional(args: string[]): string[] {
  const optionsWithValues = new Set([
    "--subject",
    "--action",
    "--context-offset",
    "--gap-offset",
    "--preview-id",
    "--context-id",
    "--limit",
    "--max-chars",
    "--mode",
    "--workspace",
    "--environment",
    "--version-filter",
    "--project",
    "--since",
    "--until",
    "--status-filter",
    "--scope",
    "--days",
    "--title",
    "--kind",
    "--query-id",
    "--rating",
    "--note",
    "--page",
    "--outcome",
    "--url",
    "--text",
    "--claim",
    "--source-uri",
    "--source-version",
    "--file",
    "--output",
    "-o",
    "--directory",
    "--remote",
    "--private-key",
    "--public-key",
    "--config",
    "--member",
    "--role",
    "--warm-after-days",
    "--cold-after-days",
    "--rehydrate-source",
    "--rehydrate-generation",
    "--name",
    "--purpose",
    "--repos",
    "--root",
    "--agent",
    "--frontends",
    "--source",
    "--event",
    "--table",
    "--error-contains",
    "--path",
    "--stream",
    "--group-chat-id",
    "--set-group-mode",
    "--gold",
    "--host",
    "--port",
    "--revision",
    "--wait-seconds",
  ]);
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (!value) continue;
    if (optionsWithValues.has(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) result.push(value);
  }
  return result;
}

function filters(args: string[]): SearchFilters {
  const pairs: Array<[keyof SearchFilters, string | undefined]> = [
    ["workspace", option(args, "--workspace")],
    ["project", option(args, "--project")],
    ["environment", option(args, "--environment")],
    ["version", option(args, "--version-filter")],
    ["since", option(args, "--since")],
    ["until", option(args, "--until")],
    ["status", option(args, "--status-filter")],
    ["scope", option(args, "--scope")],
  ];
  return Object.fromEntries(pairs.filter((pair): pair is [keyof SearchFilters, string] => Boolean(pair[1]))) as SearchFilters;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Explicit per-operation adapter selection; native profiles and instance config stay intact. */
function maintenanceRunner(config: BusinessWikiConfig, args: string[]): AgentRunner | undefined {
  const provider = option(args, "--provider");
  if (!provider) return undefined;
  if (!["auto", "traex", "codex", "claude"].includes(provider)) throw new Error("maintenance provider must be auto, traex, codex or claude");
  return new AgentRunner({ ...config, agent: { ...(config.agent ?? {}), provider } });
}

function help(command?: string): void {
  const usage: Record<string, string> = {
    version: "business-wiki-oss version (JSON runtime information) or business-wiki-oss --version",
    status: "business-wiki-oss status",
    uninstall: "business-wiki-oss uninstall (remove managed integrations for this instance and keep its knowledge)",
    hook: "business-wiki-oss hook --agent traex|codex|claude --event NAME < EVENT.json",
    mcp: "business-wiki-oss mcp [--allow-writes] (stdio; every write also requires confirmed=true)",
    "probe-models": "business-wiki-oss probe-models (calls the selected provider for each configured role)",
    connector: "business-wiki-oss connector list | run --id ID",
    digest: "business-wiki-oss digest [--days N] [--json]",
    feedback: "business-wiki-oss feedback --query-id ID --rating useful|partial|unhelpful|misled|unknown|outdated|incorrect [--note TEXT]",
    freshness: "business-wiki-oss freshness (refresh claim validity checks)",
    runbook: "business-wiki-oss runbook list | suggest QUERY [--limit N] | record --page SLUG --outcome success|failure|partial|cancelled [--environment NAME] [--note TEXT]",
    delete: "business-wiki-oss delete --source ID [--apply] (preview first)",
    retry: "business-wiki-oss retry [--table sources|events] [--quarantined] [--processing] [--error-contains TEXT] [--limit N]",
    reprocess: "business-wiki-oss reprocess --source ID [--source ID …] | --event ID [--event ID …]",

    instances: "business-wiki-oss instances (read-only machine inventory; no workspace selection required)",
    init: "business-wiki-oss init [--workspace PATH] [--repos auto|none] [--root PATH] [--enable-lark] [--agent auto|traex|codex|claude]",
    install: "business-wiki-oss install [--manual-scheduler] [--frontends none|auto|both|all|traex,codex,claude] [--skill-directory PATH] [--claude-desktop]",
    skill: "business-wiki-oss skill install --directory ABSOLUTE_SKILL_DIRECTORY (any Skill + CLI Agent; no hooks or native configuration)",
    update: "business-wiki-oss update [--check] [--package-version VERSION] [--keep-update-history] [--pin-provider traex|codex|claude with explicit --brain-home] [--registry URL] [--remote GIT_URL [--revision REF]] [--rollback] [--prune-history --keep N --apply]",
    add: "business-wiki-oss add PATH | --text TEXT --title TITLE | --url URL [--allow-plaintext]",
    "ingest-external": "business-wiki-oss ingest-external --stdin|--file FILE --source-uri URI --title TITLE [--allow-plaintext]",
    "import-lark-doc": "business-wiki-oss import-lark-doc URL [--title TITLE] [--allow-plaintext]",
    remember: "business-wiki-oss remember [TEXT | --stdin] --title TITLE [--kind KIND] [--allow-plaintext] [--queue]",
    correct: "business-wiki-oss correct SLUG --stdin [--revision CONTENT_HASH] [--claim N]  (1-based, review required)",
    work: "business-wiki-oss work [--force] [--no-health] [--max-rounds N] [--receipt]",
    queue: "business-wiki-oss queue triage --plan|--run [--apply] [--enable] [--reconsider] [--limit N] [--max-chars N] [--provider auto|traex|codex|claude] | queue compile --run [--limit N] [--provider auto|traex|codex|claude] | queue replay --event ID [--plan|--run] [--max-windows N] [--offset N] [--expected-sha256 HASH] [--provider auto|traex|codex|claude]",
    doctor: "business-wiki-oss doctor [--repair] [--repair-knowledge] [--semantic|--deep] [--fresh]",
    import: "business-wiki-oss import PACKAGE|--stdin [--apply --preview-id ID]",
    export: "business-wiki-oss export --output PATH|--clipboard",
    context: "business-wiki-oss context status [--context-offset N --limit N] | context page SLUG [--query-id ID] | context source ID [--query-id ID] [--query QUERY | --offset N] [--max-chars N] | context citations ID [--limit N] [--cursor CURSOR] [--generation ID] [--project NAME --environment ENV --version-filter V] | context index [--page SLUG] [--limit N] [--preview]",
    coverage: "business-wiki-oss coverage [backfill --source ID --max-windows N --provider auto|traex|codex|claude]",
    citation: "business-wiki-oss citation verify --file REQUEST.json",
    eval: "business-wiki-oss eval --gold FILE [--answers FILE | --answer-template] [--output FILE] | --from-traces [--days N]",
    search: "business-wiki-oss search QUERY [--context] [--limit N] [--mode MODE] [--project NAME] [--environment ENV] [--version-filter V] [--json] [--compact] [--no-record]",
    brief: "business-wiki-oss brief QUERY [--subject ID_OR_ALIAS] [--action ID_OR_ALIAS] [--context-id ID --context-offset N --gap-offset N] [--max-chars N] [--project NAME] [--environment ENV] [--version-filter V] [--limit N] [--json] [--compact] [--no-record]",
    value: "business-wiki-oss value [--days N] [--assess --limit N]",
    ui: "business-wiki-oss [--brain-home PATH] ui [--host ADDRESS] [--port N] [--strict-port] [--open]\n  An explicitly selected, unregistered local instance opens for this UI session only.",
    agent: "business-wiki-oss agent [--provider auto|traex|codex|claude] [--adapter traex|codex|claude --model ID|--inherit-model] | agent env status|set|unset|clear|resolver|test",
    "collect-lark": "business-wiki-oss collect-lark --enable|--disable|--run|--plan|--health|--group-policy|--list-groups|--set-group-mode unmuted|selected [--group-chat-id ID] [--stream STREAM]",
    lark: "business-wiki-oss lark onboarding offer [--receipt RECEIPT] [--share CATEGORIES] [--explicit] | onboarding status|skip --receipt RECEIPT | initial status|adopt|sharing set|pause|resume|disconnect (trusted host only; preserves existing native grant) | setup|invite|connect|finish|status|sharing set|pause|resume|disconnect",
    storage: "business-wiki-oss storage [--apply] [--archive] [--status] [--compact-history --history-limit N --history-max-bytes N] [--rehydrate-source ID|--rehydrate-generation ID]",
    federate: "business-wiki-oss federate publish (--directory PATH | --remote NAME) [--scope SCOPE] [--member ID] [--role ROLE] [--include-events] [--group-readable]\n  federate pull (--directory PATH | --remote NAME) [--apply]\n  federate keygen --private-key FILE --public-key FILE | serve --config FILE",
  };
  if (command === "upgrade") command = "update";
  process.stdout.write(
    command && usage[command]
      ? `${usage[command]}\n`
      : [
          "Business Wiki TypeScript runtime",
          "Usage: business-wiki-oss [--brain-home PATH | --registered-cwd PATH] COMMAND [options]",
          "Start here: business-wiki-oss init --workspace PATH",
          "Use business-wiki-oss COMMAND --help for details.",
          "",
          `Commands: ${[...TYPESCRIPT_COMMANDS].sort().join(", ")}`,
          "",
        ].join("\n"),
  );
}

async function main(): Promise<number> {
  const originalArgs = process.argv.slice(2);
  if (originalArgs.some(arg => /^--(?:connection|library)(?:=|$)/.test(arg))) throw new Error(LOCAL_TARGET_ERROR);
  const parsed = parseGlobal(originalArgs);
  // Misplaced or ambiguous selectors previously fell through to the current
  // workspace, including on commands that save evidence.
  const selectors = originalArgs.filter(arg => /^--(?:brain-home|registered-cwd)(?:=|$)/.test(arg));
  // Recall has two independent inputs: a library and the directory whose
  // task rules should be applied. Preserve this combination for queries only.
  const scopedQuery = selectors.length === 2 && parsed.brainHome && parsed.registeredCwd &&
    (parsed.command === "brief" || parsed.command === "search" ||
      (parsed.command === "context" && ["status", "citations", "page", "source"].includes(parsed.commandArgs[0] ?? "status")));
  if ((selectors.length > 1 && !scopedQuery) || selectors.some(arg => arg.includes("=") || parsed.commandArgs.includes(arg)) ||
      parsed.brainHome?.startsWith("--") || parsed.registeredCwd?.startsWith("--")) {
    throw new Error("use one --brain-home PATH or --registered-cwd PATH before the command");
  }
  if (parsed.brainHome) assertLocalInstance(parsed.brainHome);
  if (scopedQuery && parsed.brainHome && parsed.registeredCwd) {
    const registered = resolveActiveBrainHome(parsed.registeredCwd, undefined, { linkedWorktrees: true });
    if (registered && registered !== realpathSync(parsed.brainHome)) throw new Error("the specified library conflicts with the registered task directory");
  }
  const command = parsed.command;
  if (command === "__update-notice") { refreshUpdateNotice(); return 0; }
  if (command === "ui" || (process.stderr.isTTY && !new Set(["hook", "work", "mcp", "init", "install", "update", "upgrade"]).has(command ?? ""))) requestUpdateNotice(VERSION, Boolean(process.stderr.isTTY));
  if (command && TYPESCRIPT_COMMANDS.has(command) && has(originalArgs, "--help")) {
    help(command);
    return 0;
  }
  if (!command || command === "help" || has(originalArgs, "--help") && !TYPESCRIPT_COMMANDS.has(command)) {
    help();
    return command && !TYPESCRIPT_COMMANDS.has(command) ? 2 : 0;
  }
  if (!TYPESCRIPT_COMMANDS.has(command)) {
    throw new Error(`unknown command: ${command}`);
  }
  if (command === "version") {
    if (parsed.versionFlag) {
      process.stdout.write(`business-wiki-oss ${VERSION}\n`);
      return 0;
    }
    printJson({
      name: "business-wiki-oss",
      version: VERSION,
      version_label: VERSION,
      release_channel: VERSION.includes("-") ? "prerelease" : "stable",
      primary_runtime: "typescript",
      compatibility_bridge: "none",
      runtime: nodeRuntimeInfo(),
    });
    return 0;
  }
  if (command === "instances") {
    printJson({ scope: "machine", version: VERSION, runtime: nodeRuntimeInfo(),
      instances: activeInstances().map(entry => ({ instance_id: entry.instance_id, workspace_id: entry.workspace_id,
        workspace_root: entry.workspace_root, brain_home: entry.brain_home, active: true })),
      selection: "No library was selected or queried. Use the matching workspace_root with --registered-cwd before status or knowledge queries." });
    return 0;
  }
  if (command === "skill") {
    const target = option(parsed.commandArgs, "--directory");
    if (parsed.commandArgs[0] !== "install" || !target) throw new Error("skill install requires --directory ABSOLUTE_SKILL_DIRECTORY");
    printJson(installPortableSkill(target)); return 0;
  }
  if (command === "init") {
    const workspace = option(parsed.commandArgs, "--workspace") ?? process.cwd();
    const repos = option(parsed.commandArgs, "--repos") as "auto" | "none" | undefined;
    const agent = option(parsed.commandArgs, "--agent") as "auto" | "traex" | "codex" | "claude" | undefined;
    if (has(parsed.commandArgs, "--agent") && (!agent || options(parsed.commandArgs, "--agent").length !== 1))
      throw new Error("Choose exactly one --agent auto, traex, codex or claude.");
    printJson(
      initializeWorkspace(workspace, {
        ...(option(parsed.commandArgs, "--name") ? { name: option(parsed.commandArgs, "--name")! } : {}),
        ...(option(parsed.commandArgs, "--purpose") ? { purpose: option(parsed.commandArgs, "--purpose")! } : {}),
        ...(repos ? { rootsMode: repos } : {}),
        ...(options(parsed.commandArgs, "--root").length > 0 ? { roots: options(parsed.commandArgs, "--root") } : {}),
        enableLark: has(parsed.commandArgs, "--enable-lark"),
        ...(agent ? { agentProvider: agent } : {}),
      }),
    );
    return 0;
  }
  if (command === "update" || command === "upgrade") {
    if (has(parsed.commandArgs, "--prune-history")) {
      printJson(await pruneUpdateHistory({ apply: has(parsed.commandArgs, "--apply"), keep: Number(option(parsed.commandArgs, "--keep") ?? 1) }));
      return 0;
    }
    const pin = option(parsed.commandArgs, "--pin-provider");
    if (has(parsed.commandArgs,"--pin-provider") && (!parsed.brainHome || (pin!=="traex" && pin!=="codex" && pin!=="claude")))
      throw new Error("--pin-provider requires a specific adapter and an explicit --brain-home");
    printJson(
      await updateRuntime({
        ...(parsed.brainHome && (pin==="traex" || pin==="codex" || pin==="claude")
          ? { pinProvider:{brainHome:parsed.brainHome,provider:pin} } : {}),
        keepHistory: has(parsed.commandArgs, "--keep-update-history"),
        ...(option(parsed.commandArgs, "--package-version") ? { packageVersion: option(parsed.commandArgs, "--package-version")! } : {}),
        ...(option(parsed.commandArgs, "--registry") ? { registry: option(parsed.commandArgs, "--registry")! } : {}),
        ...(option(parsed.commandArgs, "--remote") ? { remote: option(parsed.commandArgs, "--remote")! } : {}),
        ...(option(parsed.commandArgs, "--revision") ? { revision: option(parsed.commandArgs, "--revision")! } : {}),
        check: has(parsed.commandArgs, "--check"),
        rollback: has(parsed.commandArgs, "--rollback"),
        skipCandidateTests: has(parsed.commandArgs, "--skip-candidate-tests"),
        waitSeconds: Number(option(parsed.commandArgs, "--wait-seconds") ?? 60),
      }),
    );
    return 0;
  }
  if (command === "ui") {
    let selected: string | undefined;
    const selectedHome = parsed.brainHome ?? resolveActiveBrainHome(parsed.registeredCwd ?? process.cwd(), undefined, { linkedWorktrees: true });
    if (parsed.registeredCwd && !selectedHome) throw new Error("no registered Business Wiki instance found for the requested directory");
    if (selectedHome) selected = registryInstanceId(loadConfig(selectedHome));
    return serveUi({
      host: option(parsed.commandArgs, "--host") ?? "0.0.0.0",
      port: Number(option(parsed.commandArgs, "--port") ?? 8765),
      strictPort: has(parsed.commandArgs, "--strict-port"),
      open: has(parsed.commandArgs, "--open"),
      ...(selected ? { selectedInstance: selected } : {}),
      ...(parsed.brainHome ? { explicitHome: parsed.brainHome } : {}),
    });
  }
  if (command === "hook") {
    return captureHook(
      option(parsed.commandArgs, "--event") ?? "",
      option(parsed.commandArgs, "--agent") ?? "traex",
      has(parsed.commandArgs, "--managed"),
    );
  }
  if (command === "federate" && parsed.commandArgs[0] === "keygen") {
    const privateKey = option(parsed.commandArgs, "--private-key");
    const publicKey = option(parsed.commandArgs, "--public-key");
    if (!privateKey || !publicKey) throw new Error("federate keygen requires --private-key and --public-key");
    printJson(generateFederationKeys(privateKey, publicKey));
    return 0;
  }
  if (command === "federate" && parsed.commandArgs[0] === "serve") {
    const serverConfig = option(parsed.commandArgs, "--config");
    if (!serverConfig) throw new Error("federate serve requires --config");
    await serveFederation(serverConfig);
    return 0;
  }

  const linkedQuery = ["brief", "search", "status", "digest"].includes(command)
    || (command === "context" && ["page", "source", "citations", "status"].includes(parsed.commandArgs[0] ?? ""))
    || (command === "mcp" && !has(parsed.commandArgs, "--allow-writes"))
    || (command === "coverage" && parsed.commandArgs[0] !== "backfill")
    || (command === "citation" && parsed.commandArgs[0] === "verify");
  const brainHome = parsed.brainHome ?? (parsed.registeredCwd ? resolveActiveBrainHome(parsed.registeredCwd, undefined, { linkedWorktrees: linkedQuery }) : undefined);
  if (parsed.registeredCwd && !brainHome) throw new Error("no registered Business Wiki instance found for the requested directory");
  const config = loadConfig(brainHome ?? undefined);
  if (command === "install") {
    printJson(await installInstance(config, {
      claudeDesktop: has(parsed.commandArgs, "--claude-desktop"),
      scheduler: has(parsed.commandArgs, "--manual-scheduler") ? "manual" : "managed",
      frontends: option(parsed.commandArgs, "--frontends") ?? "auto",
      ...(option(parsed.commandArgs, "--skill-directory") ? { skillDirectory: option(parsed.commandArgs, "--skill-directory")! } : {}),
    }));
    return 0;
  }
  if (command === "context") {
    const action = parsed.commandArgs[0] ?? "status";
    const queryId = option(parsed.commandArgs,"--query-id");
    const track = (kind:string,target:string)=>{
      if (!queryId || has(parsed.commandArgs,"--no-record")) return;
      recordInteraction(new Store(config,{readOnly:false}),queryId,kind,target,"ts-cli");
    };
    if (action === "status") printJson(contextIndexStatus(new Store(config), { offset: Number(option(parsed.commandArgs, "--context-offset") ?? 0), limit: Number(option(parsed.commandArgs, "--limit") ?? 20) }));
    else if (action === "citations") {
      printJson(sourcePages(new Store(config), sourcePageArguments(parsed.commandArgs.slice(1)), parsed.registeredCwd ?? process.cwd()));
    }
    else if (action === "page") {
      const page = readerPage(new Store(config), parsed.commandArgs[1] ?? "");
      if (!page) throw new Error("context page requires an existing page slug");
      printJson(page);
      track("page",page.slug);
    }
    else if (action === "source") {
      const id = parsed.commandArgs[1] ?? "";
      const offset = Number(option(parsed.commandArgs, "--offset") ?? 0);
      const maxChars = Number(option(parsed.commandArgs, "--max-chars") ?? 50_000);
      const query = option(parsed.commandArgs, "--query");
      printJson(sourceExcerpt(new Store(config), id, offset, maxChars, query));
      track("source", id);
    }
    else if (action === "index") {
      const store = new Store(config, { readOnly: false });
      store.initialize();
      const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
      printJson(await lease.run(() => indexApplicability(store, {
        preview: has(parsed.commandArgs, "--preview"), pages: options(parsed.commandArgs, "--page"), limit: Number(option(parsed.commandArgs, "--limit") ?? 2),
        cwd: parsed.registeredCwd ?? process.cwd(),
      })));
    } else throw new Error("context requires status, page, source, citations or index");
    return 0;
  }
  if (command === "agent") {
    if (parsed.commandArgs[0] === "env") {
      const action = parsed.commandArgs[1] ?? "status";
      const scope = option(parsed.commandArgs, "--scope") ?? "";
      if (action === "status") printJson(agentEnvironmentStatus(config));
      else if (action === "set") {
        const name = option(parsed.commandArgs, "--name");
        const inline = option(parsed.commandArgs, "--value");
        if (!scope || !name) throw new Error("agent env set requires --scope and --name");
        if ((inline === undefined) === !has(parsed.commandArgs, "--stdin")) throw new Error("agent env set requires exactly one of --value or --stdin");
        const value = has(parsed.commandArgs, "--stdin") ? readFileSync(0, "utf8").replace(/\r?\n$/, "") : inline!;
        printJson(setAgentEnvironmentVariable(config, scope, name, value, !has(parsed.commandArgs, "--plain")));
      } else if (action === "unset") {
        const name = option(parsed.commandArgs, "--name");
        if (!scope || !name) throw new Error("agent env unset requires --scope and --name");
        printJson(removeAgentEnvironmentVariable(config, scope, name));
      } else if (action === "clear") {
        if (!scope) throw new Error("agent env clear requires --scope");
        printJson(clearAgentEnvironmentScope(config, scope));
      } else if (action === "resolver") {
        const resolverAction = parsed.commandArgs[2] ?? "";
        if (!scope) throw new Error("agent env resolver requires --scope");
        if (resolverAction === "set") {
          const executable = option(parsed.commandArgs, "--executable");
          if (!executable) throw new Error("agent env resolver set requires --executable");
          printJson(setAgentEnvironmentResolver(
            config,
            scope,
            executable,
            options(parsed.commandArgs, "--arg"),
            Number(option(parsed.commandArgs, "--timeout-seconds") ?? 5),
          ));
        } else if (resolverAction === "clear") printJson(clearAgentEnvironmentResolver(config, scope));
        else throw new Error("agent env resolver requires set or clear");
      } else if (action === "test") {
        const adapter = option(parsed.commandArgs, "--adapter");
        if (adapter !== "traex" && adapter !== "codex" && adapter !== "claude") throw new Error("agent env test requires --adapter traex|codex|claude");
        printJson(await testAgentEnvironment(config, adapter));
      } else throw new Error("agent env requires status, set, unset, clear, resolver, or test");
      return 0;
    }
    const provider = option(parsed.commandArgs, "--provider");
    const adapter = option(parsed.commandArgs, "--adapter");
    const model = option(parsed.commandArgs, "--model");
    if (provider) printJson(await setAgentProvider(config, provider as "auto" | "traex" | "codex" | "claude"));
    else if (adapter && (model || has(parsed.commandArgs, "--inherit-model"))) printJson(await setAgentModel(config, adapter as AgentAdapter, model));
    else if (adapter || model || has(parsed.commandArgs, "--inherit-model")) throw new Error("agent model changes require --adapter traex|codex|claude and --model ID or --inherit-model");
    else if (parsed.commandArgs.length > 0) throw new Error("unrecognized agent arguments; run business-wiki-oss agent --help");
    else printJson(agentStatus(config));
    return 0;
  }
  if (command === "probe-models") {
    const status = agentStatus(config);
    if (!status.selected) {
      if (status.configured !== "auto") throw new Error("The selected background CLI (" + status.configured + ") is unavailable. Check its executable or change the policy with agent --provider. No other provider was called.");
      throw new Error("No supported Agent CLI was found. Install TraeX, Codex or Claude Code to compile knowledge.");
    }
    const roles = Array.isArray(status.roles) && status.roles.length > 0 ? status.roles.map(String) : ["doctor"];
    const runner = new AgentRunner(config);
    const probes = [];
    for (const role of roles) {
      const started = performance.now();
      try {
        const response = await runner.run(role, 'Return {"ok":true,"message":"business wiki probe"} and do nothing else.', "probe.schema.json", {
          sensitive: true,
          loginProbe: probes.length === 0,
          validate: (value) => validateWithSchema(config, value, "probe.schema.json"),
        });
        const actual = modelHealthStatus(config)[role]?.provider ?? null;
        probes.push({ role, provider: actual, ok: response.ok === true, error: null, duration_ms: Number((performance.now() - started).toFixed(1)) });
      } catch (error) {
        probes.push({ role, provider: null, ok: false, error: error instanceof Error ? error.message : String(error), duration_ms: Number((performance.now() - started).toFixed(1)) });
      }
    }
    const used = [...new Set(probes.map(probe => probe.provider).filter(Boolean))];
    printJson({ configured: status.configured, selected: status.selected,
      provider: used.length === 1 ? used[0] : used.length > 1 ? "mixed" : status.selected, providers_used: used, probes });
    return probes.some((probe) => probe.ok) ? 0 : 1;
  }
  if (command === "uninstall") {
    printJson(await uninstallInstance(config));
    return 0;
  }
  if (command === "mcp") return serveMcp(config, has(parsed.commandArgs, "--allow-writes"));
  if (command === "export") {
    const store = new Store(config, { readOnly: true });
    const raw = await buildPackage(config, store);
    if (has(parsed.commandArgs, "--clipboard")) process.stdout.write(`${clipboardText(raw)}\n`);
    else {
      const output = option(parsed.commandArgs, "--output") ?? option(parsed.commandArgs, "-o");
      if (!output) throw new Error("export requires --output or --clipboard");
      if (existsSync(output) && !has(parsed.commandArgs, "--force")) throw new Error("export output exists; use --force to replace it");
      writeFileSync(output, raw, { mode: 0o600 });
      chmodSync(output, 0o600);
      printJson({ exported: true, output, size_bytes: raw.byteLength });
    }
    return 0;
  }
  if (command === "import") {
    const input = has(parsed.commandArgs, "--stdin")
      ? readFileSync(0)
      : (() => {
          const path = positional(parsed.commandArgs)[0];
          if (!path) throw new Error("import requires a path or --stdin");
          return readFileSync(path);
        })();
    const knowledgePackage = await readPackage(input);
    const apply = has(parsed.commandArgs, "--apply");
    const store = new Store(config, { readOnly: !apply });
    const previewId = option(parsed.commandArgs, "--preview-id");
    if (has(parsed.commandArgs, "--preview-id") && !/^[a-f0-9]{64}$/.test(previewId ?? "")) throw new Error("--preview-id requires a valid preview receipt");
    if (!apply) printJson(previewPackage(store, knowledgePackage));
    else {
      store.initialize();
      printJson(await applyPackage(config, store, knowledgePackage, knowledgePackage.sha256, previewId));
    }
    return 0;
  }
  if (command === "federate") {
    const [subcommand, ...rest] = parsed.commandArgs;
    const apply = has(rest, "--apply");
    // A misspelled audience or destination must never fall back to defaults.
    const withValues = new Set(["--directory", "--remote"]);
    const flags = new Set(["--json"]);
    if (subcommand === "publish") {
      for (const name of ["--scope", "--role", "--member"]) withValues.add(name);
      for (const name of ["--include-events", "--group-readable"]) flags.add(name);
    } else if (subcommand === "pull") flags.add("--apply");
    else throw new Error("federate requires publish, pull, keygen, or serve");
    for (let index = 0; index < rest.length; index++) {
      const flag = rest[index]!;
      if (flags.has(flag)) continue;
      if (!withValues.has(flag)) throw new Error("unsupported federation option, see federate --help");
      const value = rest[++index];
      if (!value?.trim() || value.startsWith("--")) {
        throw new Error(`${flag} requires a separate, non-empty value`);
      }
    }
    if (options(rest, "--directory").length + options(rest, "--remote").length !== 1) {
      throw new Error("federate requires exactly one --directory or --remote");
    }
    const store = new Store(config, { readOnly: subcommand !== "publish" && !apply });
    if (!store.readOnly) store.initialize();
    const scopeValues = options(rest, "--scope");
    const scopes = new Set(scopeValues.length > 0 ? scopeValues : ["workspace"]);
    const members = options(rest, "--member");
    const roles = options(rest, "--role");
    // Supplying either side replaces the complete audience. Supplying neither
    // must leave the configured audience intact.
    const audience = members.length || roles.length ? { members, roles } : {};
    const directory = option(rest, "--directory");
    const remote = option(rest, "--remote");
    const secure = Boolean((config.federation as Record<string, unknown> | undefined)?.team_id);
    if (subcommand === "publish") {
      if (remote) {
        printJson(await publishRemote(config, store, remote, { scopes, includeEvents: has(rest, "--include-events"), ...audience }));
      } else if (directory && secure) {
        printJson(await publishDirectory(config, store, directory, { scopes, includeEvents: has(rest, "--include-events"), ...audience }));
      } else if (directory) {
        if (members.length || roles.length) throw new Error("member and role restrictions require a protected federation directory");
        printJson(await publishPlainDirectory(config, store, directory, { scopes, includeEvents: has(rest, "--include-events"), groupReadable: has(rest, "--group-readable") }));
      } else throw new Error("federate publish requires --directory or --remote");
      return 0;
    }
    if (subcommand === "pull") {
      if (!directory && !remote) throw new Error("federate pull requires --directory or --remote");
      const result = remote ? await pullRemote(config, store, remote, apply)
        : secure ? await pullDirectory(config, store, directory!, apply)
        : await pullPlainDirectory(config, store, directory!, apply);
      printJson(result);
      return result.safe_to_apply === false && apply ? 1 : 0;
    }
    throw new Error("federate requires publish, pull, keygen, or serve");
  }
  if (command === "storage") {
    const sourceId = option(parsed.commandArgs, "--rehydrate-source");
    const generationId = option(parsed.commandArgs, "--rehydrate-generation");
    if (sourceId || generationId) {
      const store = new Store(config, { readOnly: false });
      store.initialize();
      printJson(await rehydrateArchive(config, store, sourceId ? "source" : "generation", sourceId ?? generationId!));
      return 0;
    }
    if (has(parsed.commandArgs, "--status")) {
      const store = new Store(config, {readOnly:true});
      printJson({...physicalStorageStatus(store),footprint:await storageFootprint(store)});
      return 0;
    }
    if (has(parsed.commandArgs, "--compact-history")) {
      const apply = has(parsed.commandArgs, "--apply");
      const limit = Number(option(parsed.commandArgs, "--history-limit") ?? (config.storage as Record<string, unknown> | undefined)?.generation_history_limit ?? 50);
      const maximumBytes = Number(option(parsed.commandArgs, "--history-max-bytes") ?? (config.storage as Record<string, unknown> | undefined)?.generation_history_max_bytes ?? 2 * 1024 * 1024 * 1024);
      if (!apply) {
        const store = new Store(config, { readOnly: true });
        printJson(generationHistoryPlanSummary(generationHistoryPlan(config, store, limit, maximumBytes)));
        return 0;
      }
      const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
      const result = await lease.run(async () => {
        const store = new Store(config, { readOnly: false });
        store.initialize();
        const plan = generationHistoryPlan(config, store, limit, maximumBytes);
        return { plan: generationHistoryPlanSummary(plan), result: applyGenerationHistoryPlan(config, store, plan, { vacuum: true }) };
      });
      printJson(result);
      return 0;
    }
    const apply = has(parsed.commandArgs, "--apply");
    const store = new Store(config, { readOnly: !apply });
    if (apply) store.initialize();
    const warm = Number(option(parsed.commandArgs, "--warm-after-days") ?? (config.storage as Record<string, unknown> | undefined)?.warm_after_days ?? 30);
    const cold = Number(option(parsed.commandArgs, "--cold-after-days") ?? (config.storage as Record<string, unknown> | undefined)?.cold_after_days ?? 120);
    const tiers = pageTierPlan(store, warm, cold);
    const archiveRequested = has(parsed.commandArgs, "--archive") || (config.storage as Record<string, unknown> | undefined)?.physical_archive === true;
    const archive = { ...physicalStoragePlan(config, store, cold, tiers), enabled: archiveRequested };
    if (!apply) printJson({ preview_only: true, tiers, physical_archive: archive });
    else {
      const tierResult = applyPageTierPlan(store, tiers);
      const archiveResult = archiveRequested
        ? await applyPhysicalStoragePlan(config, store, archive)
        : { applied: false, reason: "pass --archive or enable storage.physical_archive" };
      printJson({ plan: { tiers, physical_archive: archive }, result: { tiers: tierResult, physical_archive: archiveResult } });
    }
    return 0;
  }
  if (command === "connector") {
    const [subcommand, ...rest] = parsed.commandArgs;
    if (subcommand === "list") {
      printJson({ connectors: connectorCatalog(config) });
      return 0;
    }
    if (subcommand === "run") {
      const id = option(rest, "--id");
      if (!id) throw new Error("connector run requires --id");
      const store = new Store(config, { readOnly: false });
      store.initialize();
      const result = await runConnector(config, store, id);
      printJson(result);
      return result.errors.length ? 1 : 0;
    }
    throw new Error("connector requires list or run");
  }
  if (command === "queue") {
    const [subcommand, ...rest] = parsed.commandArgs;
    if (subcommand === "replay") {
      const id = option(rest, "--event");
      if (!id) throw new Error("queue replay requires the exact original --event ID");
      const run = has(rest, "--run");
      if (run && has(rest, "--plan")) throw new Error("choose replay --plan or --run");
      const store = new Store(config, { readOnly: !run });
      if (run) store.initialize();
      const runner = maintenanceRunner(config, rest);
      const expected = option(rest, "--expected-sha256");
      const result = await replayOriginalEvent(store, id, { run, maxWindows: Number(option(rest, "--max-windows") ?? 8),
        offset: Number(option(rest, "--offset") ?? 0), ...(expected ? { expectedSha256: expected } : {}), ...(runner ? { runner } : {}) });
      printJson(result); return run && !result.complete ? 1 : 0;
    }
    if (!["triage", "compile"].includes(subcommand ?? "")) throw new Error("queue requires triage or compile");
    const run = has(rest, "--run"); const apply = has(rest, "--apply");
    if (apply && !run) throw new Error("applying triage requires --run --apply");
    if (subcommand === "compile" && !run) throw new Error("queue compile requires --run; it performs actual compilation");
    const runner = maintenanceRunner(config, rest);
    const store = new Store(config, { readOnly: !run });
    if (run) store.initialize();
    const limit = Number(option(rest, "--limit") ?? (subcommand === "compile" ? 20 : 256));
    const operation = () => subcommand === "compile" ? compileReviewedEvents(store, { limit, ...(runner ? { runner } : {}) }) : triageQueuedEvents(store, {
      limit, run, apply, maxChars: Number(option(rest, "--max-chars") ?? 96000), reconsider: has(rest, "--reconsider"), enable: has(rest, "--enable"), ...(runner ? { runner } : {}),
    });
    const result = run ? await new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker").run(operation) : await operation();
    printJson({ ...result, ...(option(rest, "--provider") ? { requested_provider: option(rest, "--provider") } : {}) }); return 0;
  }
  if (command === "doctor") {
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
    const result = await lease.run(async () => {
      const doctor = new Doctor(config, store, undefined, has(parsed.commandArgs, "--fresh"));
      const maintenance = has(parsed.commandArgs, "--repair-knowledge") ? await repairKnowledgeNavigation(store, true) : null;
      const report = has(parsed.commandArgs, "--deep") ? await doctor.semantic(true) : has(parsed.commandArgs, "--semantic") ? await doctor.semantic(false) : doctor.structural(has(parsed.commandArgs, "--repair"));
      return maintenance ? { ...report, maintenance } : report;
    });
    printJson(result);
    return result.status === "healthy" ? 0 : 1;
  }
  if (command === "add") {
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const kind = option(parsed.commandArgs, "--kind") ?? "document";
    const title = option(parsed.commandArgs, "--title");
    const url = option(parsed.commandArgs, "--url");
    const inline = option(parsed.commandArgs, "--text");
    let sources;
    if (url) sources = [await addUrl(config, store, url, title, { allowPlaintext: has(parsed.commandArgs, "--allow-plaintext") })];
    else if (inline !== undefined) {
      if (!title) throw new Error("--title is required with --text");
      sources = [await addText(config, store, inline, title, kind, { allowPlaintext: has(parsed.commandArgs, "--allow-plaintext") })];
    } else {
      const path = positional(parsed.commandArgs)[0];
      if (!path) throw new Error("add requires a path, --url, or --text");
      sources = await addPath(config, store, path, {
        allowPlaintext: has(parsed.commandArgs, "--allow-plaintext"),
        kind,
        ...(title === undefined ? {} : { title }),
      });
    }
    printJson({ sources });
    return 0;
  }
  if (command === "delete") {
    const source = option(parsed.commandArgs, "--source");
    if (!source) throw new Error("delete requires --source");
    const apply = has(parsed.commandArgs, "--apply");
    const store = new Store(config, { readOnly: !apply });
    if (apply) {
      store.initialize();
      printJson(deleteSource(config, store, source));
    } else printJson(previewSourceDeletion(store, source));
    return 0;
  }
  if (command === "retry") {
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
    const changed = await lease.run(async () => store.retryItems({
      includeQuarantined: has(parsed.commandArgs, "--quarantined"),
      includeProcessing: has(parsed.commandArgs, "--processing"),
      ...(option(parsed.commandArgs, "--table") ? { table: option(parsed.commandArgs, "--table") as "sources" | "events" } : {}),
      ...(option(parsed.commandArgs, "--error-contains") ? { errorContains: option(parsed.commandArgs, "--error-contains")! } : {}),
      ...(option(parsed.commandArgs, "--limit") ? { limit: Number(option(parsed.commandArgs, "--limit")) } : {}),
    }));
    printJson({ retried: changed, queue: store.queueCounts() });
    return 0;
  }
  if (command === "reprocess") {
    const sourceIds = options(parsed.commandArgs, "--source");
    const eventIds = options(parsed.commandArgs, "--event");
    if ((sourceIds.length === 0) === (eventIds.length === 0)) throw new Error("reprocess requires --source or --event");
    const table = sourceIds.length > 0 ? "sources" : "events";
    const ids = sourceIds.length > 0 ? sourceIds : eventIds;
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
    const changed = await lease.run(async () => store.reprocessItems(table, ids));
    printJson({ reprocessed: changed, table, ids, queue: store.queueCounts() });
    return changed === ids.length ? 0 : 1;
  }
  if (command === "ingest-external") {
    const sourceUri = option(parsed.commandArgs, "--source-uri");
    const title = option(parsed.commandArgs, "--title");
    if (!sourceUri || !title) throw new Error("ingest-external requires --source-uri and --title");
    const file = option(parsed.commandArgs, "--file");
    const raw = has(parsed.commandArgs, "--stdin") ? readFileSync(0) : file ? readFileSync(file) : null;
    if (!raw) throw new Error("ingest-external requires --stdin or --file");
    if (raw.byteLength > 2_000_000) throw new Error("external text exceeds 2 MB limit");
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const source = await ingestExternalText(config, store, raw.toString("utf8"), {
      allowPlaintext: has(parsed.commandArgs, "--allow-plaintext"),
      title,
      kind: option(parsed.commandArgs, "--kind") ?? "document",
      originalUri: sourceUri,
      metadata: {
        ingest_mode: "explicit-conversation",
        observed_at: new Date().toISOString(),
        ...(option(parsed.commandArgs, "--source-version") ? { source_version: option(parsed.commandArgs, "--source-version") } : {}),
      },
    });
    printJson({ sources: [source] });
    return 0;
  }
  if ((command === "collect-lark" || command === "import-lark-doc") && isSharedAgentSession()) {
    throw new Error("Lark collection requires the trusted host terminal. Open the Wiki sharing page to connect or manage your own account.");
  }
  if (command === "import-lark-doc") {
    const document = positional(parsed.commandArgs)[0];
    if (!document) throw new Error("import-lark-doc requires a document URL or token");
    const store = new Store(config, { readOnly: false });
    store.initialize();
    printJson(await importLarkDocument(config, store, document, option(parsed.commandArgs, "--title"), option(parsed.commandArgs, "--kind") ?? "document", { allowPlaintext: has(parsed.commandArgs, "--allow-plaintext") }));
    return 0;
  }
  if (command === "lark") {
    if (parsed.commandArgs[0] === "onboarding") {
      const action = parsed.commandArgs[1];
      if (action !== "offer" && action !== "status" && action !== "skip") throw new Error("lark onboarding requires offer, status or skip");
      const args = parsed.commandArgs.slice(2);
      const allowed = new Set(["--receipt", "--share", "--explicit"]);
      const seen = new Set<string>();
      for (let index = 0; index < args.length; index += 1) {
        const flag = args[index]!;
        if (!allowed.has(flag) || seen.has(flag)) throw new Error("invalid or duplicate onboarding option");
        seen.add(flag);
        if (flag !== "--explicit" && (!args[++index] || args[index]!.startsWith("--"))) throw new Error("missing onboarding option value");
      }
      if (action !== "offer" && (seen.has("--share") || seen.has("--explicit"))) throw new Error("--share and --explicit are only valid for onboarding offer");
      const selection = parseLarkShareList(option(args, "--share"));
      if (selection && !LARK_SHARE_KINDS.some(kind => selection[kind])) {
        if (option(args, "--receipt")) {
          printJson(await requestLarkOnboarding({ base: process.env.BUSINESS_WIKI_OSS_UI_URL, instance: registryInstanceId(config), action: "skip", receipt: option(args, "--receipt") }));
        } else printJson({ schema: "business-wiki-oss.lark-onboarding.v1", status: "skipped", should_notify: false, optional: true, required_for_mr: false, enrollment_verified: false, existing_sharing_unchanged: true });
        return 0;
      }
      printJson(await requestLarkOnboarding({ base: process.env.BUSINESS_WIKI_OSS_UI_URL, instance: registryInstanceId(config), action, receipt: option(args, "--receipt"), selection, explicit: has(args, "--explicit") }));
      return 0;
    }
    const manager = new LarkSharing(config);
    const action = parsed.commandArgs[0];
    if (action === "initial") {
      if (isSharedAgentSession()) throw new Error("initial account management requires the trusted host terminal or authenticated Wiki management page");
      const operation = parsed.commandArgs[1];
      if (operation === "status" && parsed.commandArgs.length === 2) { printJson(await manager.initialAccountStatus()); return 0; }
      if (operation === "adopt" && parsed.commandArgs.length === 2) {
        const account = await manager.adoptInitialAccount();
        printJson({ account: manager.publicAccount(account), management_authority: "host-initial-account", existing_authorization_preserved: true, oauth_started: false }); return 0;
      }
      if (["pause", "resume", "disconnect"].includes(operation ?? "") && parsed.commandArgs.length === 2) {
        printJson({ account: await manager.updateInitialAccount(operation as "pause" | "resume" | "disconnect"), existing_authorization_preserved: true, oauth_started: false }); return 0;
      }
      if (operation === "sharing" && parsed.commandArgs[2] === "set") {
        const args = parsed.commandArgs.slice(3), patch: Record<string, boolean> = {};
        for (let index = 0; index < args.length; index += 2) {
          const kind = String(args[index]).slice(2), value = args[index + 1];
          if (!LARK_SHARE_KINDS.includes(kind as typeof LARK_SHARE_KINDS[number]) || args[index] !== `--${kind}` || kind in patch || !["on", "off"].includes(value ?? "")) throw new Error("initial sharing set accepts each of --private-chat, --documents, --group-chat, --meetings once with on or off");
          patch[kind] = value === "on";
        }
        if (!Object.keys(patch).length) throw new Error("select at least one initial account sharing category");
        printJson({ account: await manager.updateInitialAccount("sharing", patch), existing_authorization_preserved: true, oauth_started: false }); return 0;
      }
      throw new Error("lark initial requires status, adopt, sharing set, pause, resume or disconnect");
    }
    if (action === "setup") {
      const configDir = option(parsed.commandArgs, "--config-dir");
      if (!configDir) throw new Error("lark setup requires the native Lark CLI --config-dir; configure the app with lark-cli config init first");
      printJson(await manager.setup({ executable: option(parsed.commandArgs, "--executable") ?? "lark-cli", config_dir: configDir, ...(option(parsed.commandArgs, "--data-dir") ? { data_dir: option(parsed.commandArgs, "--data-dir")! } : {}), ...(option(parsed.commandArgs, "--profile") ? { profile: option(parsed.commandArgs, "--profile")! } : {}) }, { legacyAccount: has(parsed.commandArgs, "--legacy-account") }));
      return 0;
    }
    const shareFlags = parsed.commandArgs.filter(arg => arg === "--share" || arg.startsWith("--share="));
    const rawShares = option(parsed.commandArgs, "--share");
    if (shareFlags.length > 1 || shareFlags.some(arg => arg !== "--share") || (shareFlags.length && (rawShares === undefined || rawShares.startsWith("--")))) {
      throw new Error("use one --share argument followed by known categories or none");
    }
    if (shareFlags.length && action !== "connect" && action !== "invite") throw new Error("--share is only valid with lark connect or invite");
    const selection = parseLarkShareList(rawShares);
    const pageActionOption = option(parsed.commandArgs, "--action");
    const actionFlags = parsed.commandArgs.filter(arg => arg === "--action" || arg.startsWith("--action="));
    if (actionFlags.length && (action !== "invite" || actionFlags.length > 1 || actionFlags.some(arg => arg !== "--action") || !["connect", "manage"].includes(pageActionOption ?? ""))) {
      throw new Error("lark invite --action accepts connect or manage");
    }
    const pageAction = action === "invite" ? pageActionOption ?? "connect" : action === "connect" ? "connect" : "manage";
    if (pageAction === "manage" && selection) throw new Error("management invitations do not accept sharing selections");
    if (action === "invite" || isSharedAgentSession()) {
      if (!["invite", "connect", "finish", "status", "sharing", "pause", "resume", "disconnect"].includes(action ?? "") || (action === "sharing" && parsed.commandArgs[1] !== "set")) {
        throw new Error("lark requires invite, connect, finish, status, sharing set, pause, resume, or disconnect");
      }
      const optional = { schema: "business-wiki-oss.lark-invitation.v1", optional: true, required_for_mr: false, authorization_started: false, enrollment_verified: false };
      if (selection && !LARK_SHARE_KINDS.some(kind => selection[kind])) {
        printJson({ status: "skipped", ...optional, requested_action: action, requested_sharing: selection, existing_sharing_unchanged: true, next_step: "已跳过本次 Wiki 接入；原任务和提 MR 照常继续，已有 Wiki 共享设置不变。" });
        return 0;
      }
      const base = process.env.BUSINESS_WIKI_OSS_UI_URL;
      if (!base) throw new Error("open the native Wiki UI and use 我的飞书共享 to verify and manage your own authorization");
      const link = larkSharingManagementLink(base, registryInstanceId(config), pageAction as "connect" | "manage", selection);
      printJson({ status: "verify_in_browser", ...optional, management_url: link, requested_action: action, page_action: pageAction, ...(selection ? { requested_sharing: selection } : { categories: LARK_SHARE_KINDS }), notice: LARK_SHARING_NOTICE, next_step: "这是可选的 Wiki 共享入口，尚未完成授权或采集接入。本人可在页面选择四类共享范围并确认，也可跳过；不影响原任务或提 MR。凭据不返回 Agent。" });
      return 0;
    }
    if (action === "connect") {
      if (!selection) throw new Error("lark connect requires an explicit --share list (use none for no categories)");
      const request = await manager.begin(selection);
      const id = String(request.result.request_id);
      const path = join(manager.root, "requests", id, "cli-claim.json");
      writeFileSync(path, JSON.stringify({ claim: request.claim }), { mode: 0o600 }); chmodSync(path, 0o600);
      printJson({ ...request.result, ...(request.result.qr_available ? { qr_file: join(manager.root, "requests", id, "authorization.png") } : {}) });
      return 0;
    }
    if (action === "finish") {
      const id = option(parsed.commandArgs, "--request-id");
      if (!id || !/^[a-f0-9]{48}$/.test(id)) throw new Error("lark finish requires --request-id from connect");
      const claim = JSON.parse(readFileSync(join(manager.root, "requests", id, "cli-claim.json"), "utf8")) as { claim: string };
      let result = manager.poll(id, claim.claim);
      // Only this explicit follow-up command waits, after the user has seen the link.
      for (let attempt = 0; attempt < 300 && result.status === "awaiting_user"; attempt += 1) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 1000));
        result = manager.poll(id, claim.claim);
      }
      printJson(result); manager.close();
      return result.status === "ready" ? 0 : 2;
    }
    if (action === "status") {
      const account = manager.verifyHostAccount();
      printJson({ configured: manager.providerReady(), account: account ? manager.publicAccount(account) : null, authorization: account ? manager.authorization(account.id) : null, legacy_collection_unchanged: true, knowledge_visibility: "shared", notice: LARK_SHARING_NOTICE });
      return 0;
    }
    const account = manager.verifyHostAccount();
    if (!account) throw new Error("connect and verify your own Lark account first");
    if (action === "sharing" && parsed.commandArgs[1] === "set") {
      const patch: Record<string, boolean> = {};
      for (const kind of LARK_SHARE_KINDS) {
        const value = option(parsed.commandArgs, `--${kind}`);
        if (value !== null && value !== undefined) {
          if (value !== "on" && value !== "off") throw new Error("sharing switches accept on or off");
          patch[kind] = value === "on";
        }
      }
      if (Object.keys(patch).length === 0) throw new Error("select at least one sharing category to change");
      printJson(await manager.update(account.id, "sharing", patch)); return 0;
    }
    if (action === "pause" || action === "resume" || action === "disconnect") {
      printJson(await manager.update(account.id, action)); return 0;
    }
    throw new Error("lark requires setup, invite, connect, finish, status, sharing set, pause, resume, or disconnect");
  }
  if (command === "collect-lark") {
    if (has(parsed.commandArgs, "--enable") || has(parsed.commandArgs, "--disable")) {
      printJson(await setLarkEnabled(config, has(parsed.commandArgs, "--enable")));
      return 0;
    }
    if (has(parsed.commandArgs, "--group-policy")) {
      printJson(larkGroupPolicy(config));
      return 0;
    }
    if (has(parsed.commandArgs, "--list-groups")) {
      printJson({ groups: listLarkGroups(config), policy: larkGroupPolicy(config) });
      return 0;
    }
    const groupMode = option(parsed.commandArgs, "--set-group-mode");
    if (groupMode) {
      printJson(setLarkGroupMode(config, groupMode as "unmuted" | "selected", options(parsed.commandArgs, "--group-chat-id")));
      return 0;
    }
    const store = new Store(config, { readOnly: !has(parsed.commandArgs, "--run") });
    if (!store.readOnly) store.initialize();
    const streamValues = options(parsed.commandArgs, "--stream");
    const streams = streamValues.length > 0 ? streamValues.filter((stream): stream is (typeof LARK_STREAMS)[number] => (LARK_STREAMS as readonly string[]).includes(stream)) : [...LARK_STREAMS];
    if (has(parsed.commandArgs, "--plan")) {
      printJson(collectorPlan(config, store, streams));
      return 0;
    }
    if (has(parsed.commandArgs, "--health")) {
      printJson(collectorHealth(config, store, true));
      return 0;
    }
    if (has(parsed.commandArgs, "--run")) {
      const collected = await collectLarkAll(config, store, { streams });
      printJson(collected.result);
      return collected.code;
    }
    throw new Error("collect-lark requires --enable, --disable, --run, --plan, --health, or a group policy action");
  }
  if (command === "work") {
    const rounds = option(parsed.commandArgs, "--max-rounds");
    if (rounds !== undefined) {
      const limit = Number(rounds);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("max-rounds must be 1..1000");
      config.worker = { ...(config.worker as Record<string, unknown>), max_ingestion_rounds_per_run: limit };
    }
    const receipt = has(parsed.commandArgs, "--receipt");
    try {
      const store = new Store(config, { readOnly: false });
      store.initialize();
      const result = await new Worker(config, store).runOnce({
        force: has(parsed.commandArgs, "--force"),
        runHealth: !has(parsed.commandArgs, "--no-health"),
      });
      printJson(receipt ? workerReceipt(result) : result);
    } catch (error) {
      if (error instanceof WorkerBusy) {
        if (receipt) printJson(workerReceipt({ skipped: true, reason: "worker-busy" }));
      } else {
        if (!receipt) throw error;
        printJson(workerReceipt({ status: "error", error }));
        return 1;
      }
    }
    return 0;
  }
  if (command === "correct") {
    const [slug, extra] = positional(parsed.commandArgs);
    if (!slug || extra || !has(parsed.commandArgs, "--stdin")) throw new Error("correct requires one page slug and --stdin");
    const store = new Store(config, { readOnly: false });
    store.initialize();
    const claim = option(parsed.commandArgs, "--claim");
    const revision = option(parsed.commandArgs, "--revision");
    if (has(parsed.commandArgs, "--claim") && !/^[1-9]\d*$/.test(claim ?? "")) throw new Error("--claim requires a positive number");
    if (has(parsed.commandArgs, "--revision") && !revision) throw new Error("--revision requires a page content hash");
    printJson(proposeCorrection(store, slug, readFileSync(0, "utf8"), revision,
      claim === undefined ? undefined : Number(claim)));
    return 0;
  }
  if (command === "remember") {
    const title = option(parsed.commandArgs, "--title");
    if (!title) throw new Error("remember requires --title");
    const raw = has(parsed.commandArgs, "--stdin")
      ? readFileSync(0, "utf8")
      : positional(parsed.commandArgs).join(" ");
    if (!raw.trim()) throw new Error("remember requires content or --stdin");
    if (has(parsed.commandArgs, "--queue") || process.env.BUSINESS_WIKI_OSS_REMEMBER_MODE === "queue") {
      printJson(queueRemember(config, raw, title, option(parsed.commandArgs, "--kind") ?? "operation-record", { allowPlaintext: has(parsed.commandArgs, "--allow-plaintext") }));
      return 0;
    }
    const store = new Store(config, { readOnly: false });
    store.initialize();
    printJson(remember(config, store, raw, title, option(parsed.commandArgs, "--kind") ?? "operation-record", { allowPlaintext: has(parsed.commandArgs, "--allow-plaintext") }));
    return 0;
  }
  if (command === "feedback") {
    const queryId = option(parsed.commandArgs, "--query-id");
    const rating = option(parsed.commandArgs, "--rating");
    if (!queryId || !rating) throw new Error("feedback requires --query-id and --rating");
    const store = new Store(config, { readOnly: false });
    store.initialize();
    printJson(store.recordFeedback(queryId, rating, option(parsed.commandArgs, "--note") ?? ""));
    return 0;
  }
  if (command === "status") {
    printJson(runtimeStatus(config));
    return 0;
  }
  if (command === "value") {
    const days = Number(option(parsed.commandArgs, "--days") ?? 30);
    if (has(parsed.commandArgs, "--assess")) {
      const lease = new ExclusiveLease(join(config._brain_home, "state", "worker.lock"), "Business Wiki Worker");
      const assessment = await lease.run(async () => {
        const store = new Store(config, { readOnly: false });
        store.initialize();
        return assessKnowledgeUse(store, { force: true, limit: Number(option(parsed.commandArgs, "--limit") ?? 2) });
      });
      printJson({ ...knowledgeValueReport(new Store(config, { readOnly: true }), days), assessment });
    } else printJson(knowledgeValueReport(new Store(config, { readOnly: true }), days));
    return 0;
  }
  if (command === "freshness") {
    const store = new Store(config, { readOnly: false });
    store.initialize();
    printJson(refreshClaimFreshness(config, store));
    return 0;
  }
  if (command === "eval") {
    const store = new Store(config, { readOnly: true });
    if (has(parsed.commandArgs, "--from-traces")) {
      const candidates = goldCandidatesFromTraces(store, Number(option(parsed.commandArgs, "--days") ?? 90));
      const output = option(parsed.commandArgs, "--output");
      if (output) writeEvaluation(output, candidates);
      printJson({ ...candidates, ...(output ? { output } : {}) });
      return 0;
    }
    const gold = option(parsed.commandArgs, "--gold") ?? join(config._brain_home, "evals", "gold.json");
    if (has(parsed.commandArgs, "--answer-template")) {
      const template = answerTemplateFile(store, gold);
      const output = option(parsed.commandArgs, "--output");
      if (output) writeEvaluation(output, template);
      printJson({ ...template, ...(output ? { output } : {}) });
      return 0;
    }
    const report = evaluateFile(store, gold, option(parsed.commandArgs, "--answers"));
    const output = option(parsed.commandArgs, "--output") ?? join(config._brain_home, "evals", "results", `eval-${new Date().toISOString().replaceAll(/[:.]/g, "-")}.json`);
    writeEvaluation(output, report);
    printJson({ ...report, output });
    return report.passed === true ? 0 : 1;
  }
  if (command === "citation") {
    const path = option(parsed.commandArgs, "--file");
    if (parsed.commandArgs[0] !== "verify" || !path) throw new Error("citation verify requires --file REQUEST.json");
    if (statSync(path).size > 1024 * 1024) throw new Error("citation request exceeds 1 MiB");
    const request = JSON.parse(readFileSync(path, "utf8"));
    assertLocalTarget(request);
    const result = verifySourceQuotes(new Store(config), request);
    printJson(result); return (result as { passed?: boolean }).passed ? 0 : 1;
  }
  if (command === "coverage") {
    if (parsed.commandArgs[0] === "backfill") {
      const runner = maintenanceRunner(config, parsed.commandArgs);
      const store = new Store(config, { readOnly: false }); store.initialize();
      const ids = options(parsed.commandArgs, "--source");
      const result = await backfillSources(store, { maxWindows: Number(option(parsed.commandArgs, "--max-windows") ?? 8), ...(ids.length ? { sourceIds: ids } : {}) }, runner ? new Pipeline(config, store, runner) : undefined);
      printJson({ ...result, ...(option(parsed.commandArgs, "--provider") ? { requested_provider: option(parsed.commandArgs, "--provider") } : {}) });
      return 0;
    }
    printJson(sourceCoverageReport(new Store(config))); return 0;
  }
  if (command === "digest") {
    const result = buildDigest(new Store(config, { readOnly: true }), Number(option(parsed.commandArgs, "--days") ?? 7));
    if (has(parsed.commandArgs, "--json")) printJson(result);
    else process.stdout.write(String(result.markdown ?? ""));
    return 0;
  }
  if (command === "runbook") {
    const [subcommand, ...rest] = parsed.commandArgs;
    if (subcommand === "suggest" || subcommand === "list") {
      const query = subcommand === "list" ? "操作 排障 procedure runbook" : positional(rest).join(" ");
      printJson(suggestRunbooks(new Store(config, { readOnly: true }), query, Number(option(rest, "--limit") ?? 8)));
      return 0;
    }
    if (subcommand === "record") {
      const page = option(rest, "--page");
      const outcome = option(rest, "--outcome");
      if (!page || !outcome) throw new Error("runbook record requires --page and --outcome");
      const store = new Store(config, { readOnly: false });
      store.initialize();
      const recorded = store.recordRunbookOutcome(
        page,
        outcome,
        option(rest, "--environment") ?? "",
        option(rest, "--note") ?? "",
      );
      const evidence = remember(
        config,
        store,
        [
          `Runbook: ${recorded.title} (${page})`,
          `Outcome: ${outcome}`,
          `Environment: ${option(rest, "--environment") ?? "unspecified"}`,
          `Operator note: ${option(rest, "--note") ?? "none supplied"}`,
          "This is an observed execution outcome, not permission to rerun commands.",
        ].join("\n"),
        `Runbook outcome: ${recorded.title}`,
        "operation-record",
      );
      printJson({ ...recorded, ...evidence });
      return 0;
    }
    throw new Error("runbook requires suggest, list, or record");
  }
  const query = positional(parsed.commandArgs).join(" ");
  if (!query) throw new Error(`${command} requires a query`);
  const brief = command==="brief";
  const record = !has(parsed.commandArgs,"--no-record");
  const store = new Store(config,{readOnly:!record});
  const args = parsed.commandArgs;
  const shared = { query, filters:filters(args),subjects:options(args,"--subject"),actions:options(args,"--action"),
    limit:Number(option(args,"--limit") ?? (brief ? 12:config.retrieval?.default_limit ?? 5)),
    mode:option(args,"--mode") ?? (brief ? "brief":"auto"),include_sources:!has(args,"--pages-only"),
    include_ephemeral:has(args,"--include-ephemeral"), compact:has(args,"--compact"),
    max_chars:Number(option(args,"--max-chars") ?? (brief ? 18000:30000)),
    context_offset:Number(option(args,"--context-offset") ?? 0),gap_offset:Number(option(args,"--gap-offset") ?? 0),
    context_id:option(args,"--context-id") };
  const structured = has(args,"--json") || (!brief && !has(args,"--context"));
  const validated = queryOptions(shared,brief);
  const read = { ...validated, record, structured, frontend: "ts-cli", cwd: parsed.registeredCwd ?? process.cwd() };
  const result = queryOutput(brief ? buildBrief(store, query, read) : buildSearchContext(store, query, read), shared.compact && structured);
  if (structured) {
    if (shared.compact) process.stdout.write(JSON.stringify(result)+"\n");
    else printJson(result);
  } else process.stdout.write(result.markdown+(brief ? "":"\n"));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`business-wiki-oss-ts: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
