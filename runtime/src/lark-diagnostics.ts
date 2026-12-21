type ObjectValue = Record<string, unknown>;

/** Only protocol metadata is safe to persist. Never include CLI bodies or messages. */
export interface LarkDiagnostic {
  operation: string;
  reason: string;
  attempt?: number;
  exit_code?: number;
  process_code?: string;
  native_type?: string;
  native_subtype?: string;
  native_code?: number;
  native_log_id?: string;
  missing_scopes?: string[];
}

export class LarkNativeError extends Error {
  constructor(readonly category: string, message: string, readonly diagnostic?: LarkDiagnostic) {
    super(message);
  }
}

function object(value: unknown): ObjectValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
}

export function larkJsonPayloads(value: string): ObjectValue[] {
  const candidates = [value.trim(), ...value.split("\n").map(line => line.trim()).filter(line => line.startsWith("{") && line.endsWith("}"))];
  const payloads: ObjectValue[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payloads.push(parsed as ObjectValue);
    } catch { /* Progress lines are not error envelopes. */ }
  }
  return payloads;
}

export function nativeLarkFailure(value: unknown, operation: string): { category: string; diagnostic: LarkDiagnostic } | null {
  const error = object(object(value).error);
  if (Object.keys(error).length === 0) return null;
  const type = String(error.type ?? ""), subtype = String(error.subtype ?? "");
  const category = /scope|permission|access_denied/.test(subtype) || [99991672, 99991663, 99991679].includes(Number(error.code)) || ["authorization", "permission", "policy"].includes(type)
    ? "permission"
    : ["authentication", "auth"].includes(type) ? "auth"
      : ["rate_limit", "rate-limit"].includes(type) || error.code === 429 ? "rate-limit"
        : ["network", "transport", "timeout"].includes(type) ? "transient"
          : ["validation", "parse", "usage"].includes(type) ? "parse" : "process";
  const diagnostic: LarkDiagnostic = { operation, reason: "native-error" };
  if (["authentication", "auth", "authorization", "permission", "policy", "rate_limit", "rate-limit", "network", "transport", "timeout", "validation", "parse", "usage", "internal", "upstream", "not_found"].includes(type)) diagnostic.native_type = type;
  if (["missing_scope", "permission_denied", "access_denied", "unauthorized", "invalid_token", "token_expired", "token_revoked", "refresh_token_expired", "login_required", "not_logged_in", "invalid_grant", "rate_limited", "rate_limit", "timeout", "connection_failed", "invalid_argument", "invalid_parameter", "missing_parameter", "invalid_response", "not_found", "dpop_required", "dpop_key_unavailable", "keychain_unavailable", "storage_error", "parse_error"].includes(subtype)) diagnostic.native_subtype = subtype;
  if (Number.isSafeInteger(error.code)) diagnostic.native_code = error.code as number;
  const logId = String(error.log_id ?? "");
  if (/^\d{14}[A-Z0-9]{6,64}$/.test(logId)) diagnostic.native_log_id = logId;
  if (Array.isArray(error.missing_scopes)) {
    const scopes = error.missing_scopes.filter((scope): scope is string => typeof scope === "string" && scope.length <= 160 && /^(?:offline_access|[a-z][a-z0-9_.]*(?::[a-z0-9_.]+)+)$/.test(scope));
    if (scopes.length) diagnostic.missing_scopes = [...new Set(scopes)].slice(0, 100);
  }
  return { category, diagnostic };
}
