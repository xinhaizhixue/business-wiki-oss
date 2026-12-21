import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

export function executable(name: string): string | null {
  if (name.includes("/")) {
    const path = resolve(name);
    return runnable(path) ? path : null;
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, name);
    if (runnable(path)) return path;
  }
  const stable =
    name === "traex"
      ? [
          join(homedir(), ".local", "bin", "traex"),
          join(homedir(), ".trae", "bin", "traex"),
          join(homedir(), ".local", "share", "traex", "current", "traex"),
        ]
      : name === "codex"
        ? [
            join(homedir(), ".local", "bin", "codex"),
            "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
            "/Applications/Codex.app/Contents/Resources/codex",
          ]
        : name === "claude"
          ? [join(homedir(), ".local", "bin", "claude")]
          : [];
  for (const path of stable) if (runnable(path)) return path;
  return null;
}
