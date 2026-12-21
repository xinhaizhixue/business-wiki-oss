import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function ownedText(path: string): string | null {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null;
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    return readFileSync(path, "utf8").trim();
  } catch { return null; }
}

/** Require Git's admin directory and backlink, not a matching remote or basename. */
export function linkedWorktree(cwd: string): { root: string; commonDir: string } | null {
  let root: string;
  try { root = realpathSync(cwd); } catch { return null; }
  for (;;) {
    const marker = join(root, ".git");
    let info;
    try {
      info = lstatSync(marker);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) return null;
      const parent = dirname(root);
      if (parent === root) return null;
      root = parent;
      continue;
    }
    try {
      if (!info.isFile() || info.isSymbolicLink()) return null;
      const value = ownedText(marker);
      if (!value?.startsWith("gitdir: ")) return null;
      const admin = realpathSync(resolve(root, value.slice(8)));
      const common = ownedText(join(admin, "commondir"));
      const backlink = ownedText(join(admin, "gitdir"));
      if (!common || !backlink) return null;
      const commonDir = realpathSync(resolve(admin, common));
      if (basename(dirname(admin)) !== "worktrees" || realpathSync(dirname(dirname(admin))) !== commonDir) return null;
      if (realpathSync(resolve(admin, backlink)) !== realpathSync(marker)) return null;
      return { root, commonDir };
    } catch { return null; }
  }
}
