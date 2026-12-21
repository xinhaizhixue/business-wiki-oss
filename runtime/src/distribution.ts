import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DISTRIBUTION = "business-wiki-oss";
export const INSTANCE_DIRECTORY = "." + DISTRIBUTION;

function reject(): never {
  throw new Error("This path belongs to a different Business Wiki installation. Choose an independent workspace or import an explicitly exported knowledge package.");
}

export function assertDistribution(value: unknown): void {
  if (value !== undefined && value !== DISTRIBUTION) reject();
}

// Resolve existing ancestors too. A custom path must not tunnel through a
// symlink into a different installation, even if its final child is new.
export function independentPath(input: string): string {
  const path = resolve(input);
  let base = path;
  for (;;) {
    const metadata = lstatSync(base, { throwIfNoEntry: false });
    if (metadata) {
      if (metadata.isSymbolicLink() && base === path) reject();
      const canonical = realpathSync(base);
      for (const candidate of [path, canonical]) {
        if (/(?:^|\/)\.business-wiki(?:\/|$)|(?:^|\/)\.config\/business-wiki(?:\/|$)/i.test(candidate)) reject();
      }
      break;
    }
    const parent = dirname(base);
    if (base === parent) break;
    base = parent;
  }
  return path;
}

export function distributionHome(): string {
  const path = independentPath(process.env.BUSINESS_WIKI_OSS_MACHINE_HOME ?? join(homedir(), ".config", DISTRIBUTION));
  if (lstatSync(join(path, ".business-wiki-launcher.json"), { throwIfNoEntry: false })) reject();
  return path;
}

export function distributionRegistry(userHome = homedir()): string {
  return independentPath(process.env.BUSINESS_WIKI_OSS_REGISTRY || join(userHome, ".config", DISTRIBUTION, "instances.json"));
}

export function assertWorkspaceDistribution(home: string, parsedConfig?: unknown): void {
  independentPath(home);
  const install = join(home, "state", "install.json");
  const receipt = lstatSync(install, { throwIfNoEntry: false });
  if (receipt) {
    if (!receipt.isFile() || receipt.nlink !== 1) reject();
    assertDistribution(JSON.parse(readFileSync(install, "utf8")).owner);
  }
  // Old version 1/2 configuration is still accepted in an independent home.
  const config = join(home, "config.json");
  const metadata = lstatSync(config, { throwIfNoEntry: false });
  if (metadata) {
    if (!metadata.isFile() || metadata.nlink !== 1) reject();
    const parsed = parsedConfig ?? JSON.parse(readFileSync(config, "utf8"));
    assertDistribution(parsed?.distribution);
  }
}
