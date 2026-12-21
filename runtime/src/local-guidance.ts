import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { BusinessWikiConfig } from "./contracts.js";
import { pathContains } from "./config.js";

export interface DirectoryGuidance {
  workspace_root: string;
  cwd: string;
  cwd_inside_workspace: boolean;
  guide_paths: string[];
  omitted_paths: number;
  meaning: string;
}

/** Route to current enclosing guides without reading, ingesting or executing them. */
export function directoryGuidance(config: BusinessWikiConfig, cwd: string): DirectoryGuidance {
  const root = realpathSync(config._workspace_root);
  let current = resolve(cwd);
  try { current = realpathSync(current); if (!lstatSync(current).isDirectory()) current = dirname(current); } catch {}
  const inside = pathContains(root, current);
  const directories = new Set<string>([root]);
  if (inside) {
    const parents: string[] = [];
    for (let path = current, depth = 0; depth < 64; depth++) {
      parents.push(path);
      if (path === root || dirname(path) === path) break;
      path = dirname(path);
    }
    for (const path of parents.reverse()) directories.add(path);
  }
  const paths = [...directories].flatMap(path => {
    const file = join(path, "AGENTS.md");
    try { const stat = lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && pathContains(root, realpathSync(file)) ? [file] : []; }
    catch { return []; }
  });
  const selected = paths.length <= 16 ? paths : [paths[0]!, ...paths.slice(-15)];
  return { workspace_root: root, cwd: current, cwd_inside_workspace: inside, guide_paths: selected,
    omitted_paths: paths.length - selected.length,
    meaning: "Current directory association and existing enclosing guide paths only; contents and applicability have not been checked. These routing references are not evidence selected by the query's filters. A registered Wiki workspace may contain multiple repositories. Inspect relevant current guides and target-component rules before selecting among historical procedural paths. Outside-workspace directories are not traversed." };
}

export function renderDirectoryGuidance(value: DirectoryGuidance, budget: number): string {
  if (budget < 600 || !value.guide_paths.length) return "";
  const header = `## Current directory association\nRegistered Wiki workspace (may contain multiple repositories): ${JSON.stringify(value.workspace_root)}\nTask cwd: ${JSON.stringify(value.cwd)}\nCurrent enclosing guides to inspect before choosing a workflow (paths only; content not read):\n`;
  const footer = "These are routing references, not query-scoped evidence. Check applicable conditions and exceptions in these current files and the target component; one historical instance does not select every future path.\n\n";
  let result = header;
  for (const path of value.guide_paths) {
    const line = `- ${JSON.stringify(path)}\n`;
    if (result.length + line.length + footer.length > budget) break;
    result += line;
  }
  return result === header || result.length + footer.length > budget ? "" : result + footer;
}
