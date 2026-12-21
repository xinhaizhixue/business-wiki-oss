import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "smol-toml";

// TraeX merges CLI overrides into its TOML settings. An empty table is a no-op.
// Override the enabled flag for each native service without copying transports,
// arguments or credentials. Keep native model, environment and auth resolution.
export function disabledTraexServers(environment: NodeJS.ProcessEnv): string[] {
  const home = environment.TRAE_HOME || join(homedir(), ".trae");
  if (!isAbsolute(home)) throw new Error("Set TRAE_HOME to an absolute directory for background execution.");
  const file = join(home, "traecli.toml");
  if (!existsSync(file)) return [];
  const invalid = new Error("Cannot isolate user MCP services. Check the TraeX configuration in traecli.toml.");
  try {
    const config = parse(readFileSync(file, "utf8"));
    const servers = config.mcp_servers;
    if (servers === undefined) return [];
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw invalid;
    const names = Object.keys(servers).sort();
    if (names.some(name => !/^[A-Za-z0-9_-]+$/.test(name))) throw invalid;
    const fields = names.map(name => JSON.stringify(name) + "={enabled=false}");
    return fields.length ? ["--config", "mcp_servers={" + fields.join(",") + "}"] : [];
  } catch {
    // Parser errors can quote adjacent lines, including the user's credentials.
    throw invalid;
  }
}

// A trusted project can independently enable its own services. Keep both the
// process working directory and TraeX's -C outside the project. The compiler
// already receives its schema, evidence and visual inputs explicitly.
export function privateTraexDirectory(workspace: string): string {
  const root = realpathSync(resolve(workspace));
  for (const base of new Set([tmpdir(), "/tmp"])) {
    if (!isAbsolute(base) || !existsSync(base)) continue;
    const parent = realpathSync(base);
    const path = relative(root, parent);
    if (path !== ".." && !path.startsWith(".." + sep)) continue;
    return mkdtempSync(join(parent, "business-wiki-oss-traex-"));
  }
  throw new Error("Select a temporary directory outside this workspace to isolate background TraeX.");
}
