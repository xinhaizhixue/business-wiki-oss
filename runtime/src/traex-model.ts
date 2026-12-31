import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";

const qualified = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/**
 * A native TraeX catalog may give a model an opaque invocation ID while
 * traecli.toml still names it by the qualified alias in "label · family/name".
 * Only resolve an exact match on the user's own provider. Never choose by
 * position, display name, fuzzy substring, or a different provider's default.
 */
export function inheritedTraexModel(configPath: string, alias: string, provider: string): string | undefined {
  if (!provider || !qualified.test(alias) || alias.length > 200) return;
  try {
    const settings = parse(readFileSync(configPath, "utf8"));
    if (settings.profile || settings.model !== alias || settings.model_provider !== provider) return;
    const file = join(dirname(configPath), "cli", "models_cache.json");
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024 || (info.mode & 0o022) ||
        (process.getuid && info.uid !== process.getuid())) return;
    const catalog: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!catalog || typeof catalog !== "object" || !("models" in catalog) || !Array.isArray(catalog.models)) return;
    const rows: Array<Record<string, unknown>> = catalog.models;
    const suffix = " · " + alias;
    const matches = rows.filter(row => row.model_provider_id === provider &&
      typeof row.description === "string" && row.description.endsWith(suffix) &&
      /^[^·\r\n]+$/.test(row.description.slice(0, -suffix.length)));
    const row = matches[0];
    if (matches.length !== 1 || !row || row.visibility !== "list" || row.supported_in_api !== true ||
        row.used_fallback_model_metadata === true || typeof row.slug !== "string" ||
        !modelId.test(row.slug) || row.slug === "default") return;
    if (rows.some(other => other.slug === alias || (other !== row && other.slug === row.slug))) return;
    return row.slug;
  } catch {
    // Optional native files may be unavailable or in the middle of a refresh.
    // Leave resolution to the CLI and keep configuration text out of errors.
    return;
  }
}

/** An explicit failure before a thread exists, never a model response. */
export class TraexMetadataUnavailable extends Error {}

/** A backend rejecting the transport itself, not a bad schema or model output. */
export class TraexSchemaUnsupported extends Error {}

export function rejectedTraexSchema(summary: string): boolean {
  try {
    const message = JSON.parse(summary)?.error?.message;
    return typeof message === "string" &&
      /^The parameter [\x60'"]?response_format\.type[\x60'"]?[^\r\n]{0,100}[\x60'"]?json_schema[\x60'"]? is not supported by this model\b/i.test(message);
  } catch {
    return false;
  }
}

export function rejectedTraexModel(stderr: string, requested: string): boolean {
  const match = /^Error: thread\/start: thread\/start failed: model \x60([^\x60\r\n]+)\x60 is unavailable because its metadata could not be resolved(?: \(code -?\d+\))?$/.exec(stderr.trim());
  return match !== null && match[1] === requested;
}
