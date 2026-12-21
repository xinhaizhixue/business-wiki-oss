import { VERSION } from "./version.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { BusinessWikiConfig } from "./contracts.js";
import { contextIndexStatus } from "./applicability-schedule.js";
import { progressSummary } from "./maintenance-progress.js";
import { agentStatus, installationStatus } from "./installer.js";
import { registeredInstance } from "./registry.js";
import { physicalStorageStatus } from "./physical-storage.js";
import { providerFailureCategory } from "./retry-policy.js";
import { Store } from "./store.js";
import { sourceCoverageReport } from "./source-coverage.js";
import { updateStatus } from "./updater.js";

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function nodeRuntimeInfo(): { node_version: string; node_executable: string } {
  return { node_version: process.version, node_executable: process.execPath };
}

export function runtimeStatus(config: BusinessWikiConfig): Record<string, unknown> {
  const store = new Store(config, { readOnly: true });
  const health = Object.fromEntries(
    ["structural", "semantic", "deep"].map((kind) => {
      const row = store.latestHealth(kind);
      let report: unknown = null;
      try {
        report = row ? JSON.parse(String(row.report_json ?? "{}")) : null;
      } catch {
        report = null;
      }
      return [kind, row ? { ...row, report } : null];
    }),
  );
  const modelHealth = modelHealthStatus(config);
  return {
    name: "business-wiki-oss",
    version: VERSION,
    version_label: VERSION,
    primary_runtime: "typescript",
    compatibility_bridge: "none",
    runtime: nodeRuntimeInfo(),
    brain_home: config._brain_home,
    workspace_root: config._workspace_root,
    workspace: config.workspace ?? {},
    roots: config.roots ?? config.repositories ?? [],
    current_generation: store.getState("current_generation"),
    initialized_at: store.getState("initialized_at"),
    stats: store.stats(),
    queue: store.queueCounts(),
    retry_summary: store.retryScheduleSummary(),
    queue_failures: store.queueFailureSummary(7),
    source_coverage: sourceCoverageReport(store),
    pending: store.readyWorkCount(),
    health,
    model_health: modelHealth,
    maintenance:maintenanceStatus(store),
    installation: installationStatus(config),
    registration: registeredInstance(config._brain_home),
    physical_storage: physicalStorageStatus(store),
    update: updateStatus(),
    wake_signal: existsSync(join(config._brain_home, "state", "wakeup.signal")),
  };
}

export function modelHealthStatus(config:BusinessWikiConfig) {
  const rawModelHealth = readJson(join(config._brain_home, "state", "model-health.json")) ?? {};
  const modelHealth = Object.fromEntries(Object.entries(rawModelHealth).flatMap(([role, value]) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || !String((value as Record<string, unknown>).provider ?? "")) return [];
    const record = value as Record<string, unknown>;
    const error = String(record.error ?? "");
    return [[role, {
      provider: record.provider,
      last_good: record.last_good ?? null,
      last_good_provider: record.last_good_provider ?? null,
      last_success_at: record.last_success_at ?? null,
      model_source: record.model_source ?? null, model_alias: record.model_alias ?? null, backend_model: null,
      duration_ms: record.duration_ms ?? null, invocation_started: record.invocation_started ?? null,
      interrupted_invocations: record.interrupted_invocations ?? null,
      last_interruption_at: record.last_interruption_at ?? null,
      invocations: record.invocations ?? null, failed_invocations: record.failed_invocations ?? null,
      last_failure: record.last_failure ?? null,
      last_failure_provider: record.last_failure_provider ?? null,
      last_failure_at: record.last_failure_at ?? null,
      last_failure_category: record.last_failure_category ?? null,
      checked_at: record.checked_at ?? null,
      status: record.last_outcome === "interrupted" ? "interrupted" : error ? "failed" : "healthy",
      error_category: error && record.last_outcome !== "interrupted" ? record.last_failure_category ?? providerFailureCategory(error) : null,
    }]];
  }));
  return modelHealth;
}

export function backgroundStatus(config:BusinessWikiConfig) {
  const agent=agentStatus(config);
  const roles=Object.values(modelHealthStatus(config));
  const latest=(key:"checked_at"|"last_success_at"|"last_failure_at")=>roles.filter(role=>role[key]).sort((a,b)=>String(b[key]).localeCompare(String(a[key])))[0];
  const last=latest("checked_at"), success=latest("last_success_at"), failure=latest("last_failure_at");
  const current=roles.filter(role=>role.invocations!=null);
  const pending=(agent.provider_circuits as Record<string,Record<string,unknown>>)[String(agent.selected ?? agent.configured)];
  const selected=String(agent.selected ?? agent.configured);
  const model=(agent.models as Record<string,Record<string,unknown>>)[selected];
  return { configured:agent.configured, selected:agent.selected, fallback_allowed:agent.fallback_allowed,
    model_mode:model?.mode ?? null, model_alias:model?.effective_model ?? null, backend_model:null,
    last_provider:last?.provider ?? null,last_attempt_at:last?.checked_at ?? null, last_success_at:success?.last_success_at ?? null,
    last_success_provider:success?.last_good_provider ?? null,last_failure_at:failure?.last_failure_at ?? null,
    last_failure_provider:failure?.last_failure_provider ?? null,last_failure_category:failure?.last_failure_category ?? null,
    retry_at:pending?.status==="cooling-down" ? pending.retry_at:null,
    invocations:current.length ? current.reduce((n,row)=>n+Number(row.invocations),0):null,
    failed_invocations:current.length ? current.reduce((n,row)=>n+Number(row.failed_invocations ?? 0),0):null,
    interrupted_invocations:current.length ? current.reduce((n,row)=>n+Number(row.interrupted_invocations ?? 0),0):null };
}

export function maintenanceStatus(store:Store) {
  return {semantic:progressSummary(store,"semantic"),deep:progressSummary(store,"deep"),index:contextIndexStatus(store,{limit:5})};
}
