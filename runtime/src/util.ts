import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, relative, resolve } from "node:path";

const SECRET_PATTERNS: RegExp[] = [
  /([#?&]onboarding=)[a-f0-9]{64}\b/giu,
  /((?:["']?(?:onboarding[_-]?receipt|receipt)["']?\s*[=:]\s*["']?|--receipt\s+["']?))[a-f0-9]{64}\b/giu,
  /((?:账号名|账户名|用户名|账号|账户|密码|口令|密钥)(?:为|是)?\s*[：:=]\s*)[^\s,;，；。]+/gu,
  /((?:access|refresh|id)[_-]?token\s*[=:]\s*)[^\s,;]+/giu,
  /((?:api[_-]?key|client[_-]?secret|app[_-]?secret|password|passwd|pwd|secret(?:[_-]?key)?)\s*[=:]\s*)[^\s,;]+/giu,
  /((?:proxy-)?authorization\s*[:=]\s*)[^\r\n]+/giu,
  /((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/giu,
  /([?&](?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|app[_-]?secret|code|sig|signature|session[_-]?(?:id|token))=)[^&#\s"']+/giu,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function utcNow(): string {
  return isoTimestamp(Date.now());
}

export function isoTimestamp(epochMilliseconds: number): string {
  return new Date(epochMilliseconds).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function uuid5Url(value: string): string {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const digest = createHash("sha1").update(namespace).update(value, "utf8").digest().subarray(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

/** Deterministic compact JSON used by stable IDs, hashes and package contracts. */
export function stableJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

export function redactText(value: string, allowedValues: ReadonlySet<string> = new Set()): string {
  let result = value;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (...args: unknown[]) => {
      const prefix = typeof args[1] === "string" ? args[1] : "";
      const literal = String(args[0]).slice(prefix.length);
      if (allowedValues.has(literal) || allowedValues.has(literal.replace(/^[\'"`]+|[\'"`]+$/g, ""))) return String(args[0]);
      return `${prefix}[REDACTED]`;
    });
  }
  return result;
}

/** Literal exceptions are derived only from locally authorized immutable evidence. */
export function sensitiveLiterals(value: string): string[] {
  const literals = new Set<string>();
  for (const pattern of SECRET_PATTERNS) {
    for (const match of value.matchAll(pattern)) {
      const literal = match[0].slice((match[1] ?? "").length);
      if (literal && literal !== "[REDACTED]") {
        literals.add(literal);
        literals.add(literal.replace(/^[\'"`]+|[\'"`]+$/g, ""));
      }
    }
  }
  return [...literals];
}

const SENSITIVE_KEYS = new Set([
  "accesstoken", "refreshtoken", "idtoken", "clientsecret", "appsecret", "apikey", "password", "passwd", "pwd",
  "secret", "secretkey", "auth", "authorization", "proxyauthorization", "identitytoken", "registrytoken", "sessionid",
  "sessiontoken", "cookie", "setcookie", "accountkey", "sharedaccesssignature", "awssecretaccesskey", "awssessiontoken",
  "awsaccesskeyid",
]);

export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([rawKey, item]) => {
        const key = redactText(rawKey);
        const normalized = key.toLocaleLowerCase().replace(/[^a-z0-9]+/g, "");
        const onboardingCapability = ["receipt", "onboardingreceipt"].includes(normalized) && typeof item === "string" && /^[a-f0-9]{64}$/i.test(item);
        return [key, SENSITIVE_KEYS.has(normalized) || onboardingCapability ? "[REDACTED]" : redactValue(item)];
      }),
    );
  }
  return value;
}

export function safeSlug(value: string): string {
  let slug = value.normalize("NFKC").toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) slug = `page-${sha256(value).slice(0, 12)}`;
  return slug.slice(0, 80).replace(/-+$/g, "");
}

/** Emit complete identifiers before their components, then Han tokens.
 * Every emitted term is a literal substring of this normalized input. */
function scanTokens(normalized: string, add: (term: string) => void): void {
  const words = /[a-z0-9][a-z0-9_.:/-]*/gi;
  const han = /[\p{Script=Han}]+/gu;
  let match;
  while ((match = words.exec(normalized))) {
    const word = match[0];
    if (word.length <= 1) continue;
    add(word);
    if (/[_.:/-]/.test(word)) {
      for (const part of word.split(/[_.:/-]+/)) if (part.length > 1 && !/^\d+$/.test(part)) add(part);
    }
  }
  while ((match = han.exec(normalized))) {
    const sequence = match[0];
    if (sequence.length === 1) add(sequence);
    else {
      for (let index = 0; index < sequence.length - 1; index += 1) add(sequence.slice(index, index + 2));
      if (sequence.length > 2 && sequence.length <= 8) add(sequence);
    }
  }
}

export function searchTokens(value: string): string[] {
  const tokens = new Set<string>();
  scanTokens(value.normalize("NFKC").toLocaleLowerCase(), term => tokens.add(term));
  return [...tokens];
}

/** Intersect a field with the query without retaining unrelated tokens.
 * A negative substring test proves no overlap. A positive test still needs
 * exact tokenization. Long queries skip the precheck, never any terms. */
export function matchingTokenPositions(value: string, positions: ReadonlyMap<string, number>): number[] {
  if (!value || !positions.size) return [];
  const normalized = value.normalize("NFKC").toLocaleLowerCase();
  if (positions.size < 48) {
    let possible = false;
    for (const term of positions.keys()) {
      if (normalized.includes(term)) { possible = true; break; }
    }
    if (!possible) return [];
  }
  const hits = new Set<number>();
  scanTokens(normalized, term => {
    const position = positions.get(term);
    if (position !== undefined) hits.add(position);
  });
  return [...hits].sort((a, b) => a - b);
}

export function searchBlob(...values: string[]): string {
  const original = values.join("\n");
  return `${original}\n${searchTokens(original).join(" ")}`;
}

export function within(path: string, parent: string): boolean {
  const resolvedPath = resolve(path);
  const resolvedParent = resolve(parent);
  const child = relative(resolvedParent, resolvedPath);
  return child === "" || (!child.startsWith("..") && !child.startsWith("/"));
}

export function atomicWrite(path: string, value: string | Uint8Array, mode = 0o600): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, value, { flag: "wx", mode });
    renameSync(temporary, path);
    chmodSync(path, mode);
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

export function ensureWakeSignal(brainHome: string, reason: string): boolean {
  const path = resolve(brainHome, "state", "wakeup.signal");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const descriptor = openSync(path, "wx", 0o600);
    try {
      writeFileSync(descriptor, `${utcNow()} ${redactText(reason).slice(0, 500)}\n`);
    } finally {
      closeSync(descriptor);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function refreshWakeSignal(brainHome: string, reason: string): void {
  const path = resolve(brainHome, "state", "wakeup.signal");
  atomicWrite(path, `${utcNow()} ${redactText(reason).slice(0, 500)}\n`, 0o600);
}

export function estimatedTokenCount(value: string): number {
  return Math.ceil(Buffer.byteLength(value, "utf8") / 4);
}

export function cloneJson<T>(value: T): T {
  return structuredClone(value);
}
