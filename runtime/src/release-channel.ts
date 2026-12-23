import { DISTRIBUTION } from "./distribution.js";
import { VERSION } from "./version.js";

/** Stable updates use the public npm package. A revision explicitly selects Git. */
export const RELEASE_CHANNEL = Object.freeze({
  package: DISTRIBUTION,
  confirmed: true as boolean,
  registry: "https://registry.npmjs.org",
  tag: VERSION.includes("-") ? "next" : "latest",
  gitRemote: "https://github.com/xinhaizhixue/business-wiki-oss.git" as string,
});

export function releaseRegistry(explicit?: string): string | undefined {
  const selected = explicit ?? process.env.BUSINESS_WIKI_OSS_NPM_REGISTRY ??
    (RELEASE_CHANNEL.confirmed ? RELEASE_CHANNEL.registry : undefined);
  if (selected === undefined) return undefined;
  let url: URL;
  try { url = new URL(selected); } catch { throw new Error("invalid npm registry URL"); }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("use an HTTPS npm registry (HTTP only on loopback) without embedded credentials, query or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export function updateGitSource(explicit?: string, revision?: string): string | undefined {
  const remote = explicit ?? process.env.BUSINESS_WIKI_OSS_UPDATE_REMOTE ??
    (revision && RELEASE_CHANNEL.confirmed ? RELEASE_CHANNEL.gitRemote : undefined);
  if (!remote) {
    if (revision !== undefined || explicit !== undefined) {
      throw new Error("--revision requires a trusted --remote or BUSINESS_WIKI_OSS_UPDATE_REMOTE until a Git source is configured");
    }
    return undefined;
  }
  // No option-like arguments, remote helpers or tokens embedded in URLs.
  if (/^[\s-]|[\x00-\x1f\x7f]/.test(remote) ||
      !/^(?:https:\/\/|ssh:\/\/|file:\/\/|\/|\.\.?\/|[\w.-]+@[\w.-]+:)/.test(remote)) {
    throw new Error("choose a trusted HTTPS, SSH or local Git repository");
  }
  if (remote.includes("://")) {
    let url: URL;
    try { url = new URL(remote); } catch { throw new Error("invalid Git source URL"); }
    if (url.password || url.search || url.hash || (url.username && url.protocol !== "ssh:")) {
      throw new Error("use Git's credential manager instead of embedding credentials in a Git URL");
    }
  }
  if (revision !== undefined && (!revision || /^[\s-]|[\x00-\x20\x7f:]/.test(revision))) {
    throw new Error("Git revision must be a branch, tag or commit");
  }
  return remote;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (value: string): RegExpMatchArray | null => value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  const a = parse(candidate); const b = parse(current);
  if (!a || !b) return false;
  for (let index = 1; index <= 3; index += 1) if (Number(a[index]) !== Number(b[index])) return Number(a[index]) > Number(b[index]);
  if (a[4] === b[4]) return false;
  if (!a[4]) return true;
  if (!b[4]) return false;
  const left = a[4].split("."); const right = b[4].split(".");
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index]; const y = right[index];
    if (x === y) continue;
    if (x === undefined) return false;
    if (y === undefined) return true;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) > Number(y);
    if (xn !== yn) return !xn;
    return x > y;
  }
  return false;
}
