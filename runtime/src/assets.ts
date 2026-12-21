import { existsSync, lstatSync, realpathSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function candidates(): string[] {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  return [
    process.env.BUSINESS_WIKI_OSS_PACKAGE_RESOURCES ?? "",
    resolve(moduleDirectory, ".."),
    resolve(moduleDirectory, "../../../src/brainwiki/resources"),
    resolve(moduleDirectory, "../../../../src/brainwiki/resources"),
    resolve(process.cwd(), "src/brainwiki/resources"),
  ].filter(Boolean);
}

export function packageResources(): string {
  for (const candidate of candidates()) {
    try {
      const path = realpathSync(candidate);
      const metadata = lstatSync(path);
      if (metadata.isDirectory() && !metadata.isSymbolicLink() && existsSync(join(path, "default-config.json")) && existsSync(join(path, "schema"))) {
        return path;
      }
    } catch {
      // Continue to the next supported installation layout.
    }
  }
  throw new Error("Business Wiki package resources could not be located");
}

export function packageResource(...parts: string[]): string {
  return join(packageResources(), ...parts);
}

/** Only serve JavaScript chunks imported by the requested built entry.
 * The public sharing page does not grant access to owner assets. */
export function uiChunk(pathname: string, entries: readonly ("app" | "docs" | "lark-sharing")[]): string | null {
  if (!/^\/chunks\/[a-zA-Z0-9_-]+\.js$/.test(pathname)) return null;
  const name = pathname.slice(1);
  const manifest = JSON.parse(readFileSync(packageResource("ui", "ui-build.json"), "utf8")) as {chunks?: Record<string, string[]>};
  if (!entries.some(entry=>manifest.chunks?.[entry]?.includes(name))) return null;
  const path = packageResource("ui", name);
  return lstatSync(path).isFile() ? path : null;
}
