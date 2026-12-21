#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function npmPrefix() {
  const result = spawnSync("npm", ["prefix", "-g"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr.trim() || "npm prefix -g failed");
  const value = result.stdout.trim();
  if (!value || !isAbsolute(value)) throw new Error("npm returned an unsafe global prefix");
  return resolve(value);
}

function inspect(path) {
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink()) {
      const link = readlinkSync(path);
      const target = resolve(dirname(path), link);
      try {
        return { kind: "symlink", path, link, target, realpath: realpathSync(path) };
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return { kind: "dangling-symlink", path, link, target };
        }
        throw error;
      }
    }
    if (metadata.isDirectory()) return { kind: "directory", path };
    if (metadata.isFile()) return { kind: "file", path };
    return { kind: "other", path };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return { kind: "missing", path, lookup_error: error.code };
    }
    throw error;
  }
}

function packageIdentity(path) {
  try {
    const value = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    return typeof value?.name === "string" ? value.name : null;
  } catch {
    return null;
  }
}

function binReferencesPackage(bin, packagePath) {
  if (!new Set(["symlink", "dangling-symlink"]).has(bin.kind)) return false;
  const expected = join(packagePath, "bin", "business-wiki-oss.mjs");
  return bin.target === expected && bin.kind === "dangling-symlink";
}

function plan(prefix) {
  const scopePath = join(prefix, "lib", "node_modules");
  const packagePath = join(scopePath, "business-wiki-oss");
  const binPath = join(prefix, "bin", "business-wiki-oss");
  const scope = inspect(scopePath);
  const packageEntry = inspect(packagePath);
  const bin = inspect(binPath);
  const removals = [];
  const blockers = [];

  for (const path of [prefix, join(prefix, "lib"), join(prefix, "bin")]) {
    const parent = inspect(path);
    if (parent.kind !== "missing" && parent.kind !== "directory") blockers.push(`unsafe npm install parent: ${parent.kind}`);
  }
  if (scope.kind !== "directory") {
    if (scope.kind !== "missing") blockers.push(`scope path is ${scope.kind}, not a directory`);
  } else if (packageEntry.kind === "dangling-symlink") {
    removals.push(packagePath);
  } else if (packageEntry.kind === "directory") {
    const identity = packageIdentity(packagePath);
    blockers.push(
      identity === "business-wiki-oss"
        ? "a real package directory exists; use npm uninstall -g business-wiki-oss first"
        : "the package path is a directory with an unexpected identity",
    );
  } else if (packageEntry.kind !== "missing") {
    blockers.push(`the package path is ${packageEntry.kind}, not a disposable dangling symlink`);
  }

  if (bin.kind !== "missing") {
    if (binReferencesPackage(bin, packagePath)) removals.unshift(binPath);
    else blockers.push(`the command path is ${bin.kind} and does not safely reference this package`);
  }

  if (packageEntry.kind === "missing" && removals.length === 0 && blockers.length === 0) {
    blockers.push("no broken Business Wiki npm entry was found in this prefix");
  }

  return {
    prefix,
    scope,
    package: packageEntry,
    bin,
    package_name: packageEntry.kind === "directory" ? packageIdentity(packagePath) : null,
    removals,
    blockers,
    safe_to_apply: removals.length > 0 && blockers.length === 0,
    reinstall_command: 'npm install -g --install-links=true "$TRUSTED_PACKAGE_OR_CHECKOUT"',
  };
}

const prefix = option("--prefix") ? resolve(option("--prefix")) : npmPrefix();
const result = plan(prefix);
if (!process.argv.includes("--apply")) {
  process.stdout.write(`${JSON.stringify({ preview_only: true, ...result }, null, 2)}\n`);
  process.exitCode = 0;
} else if (!result.safe_to_apply) {
  process.stdout.write(`${JSON.stringify({ applied: false, ...result }, null, 2)}\n`);
  process.exitCode = 2;
} else {
  for (const path of result.removals) {
    const current = plan(prefix);
    const original = path === result.bin.path ? result.bin : result.package;
    if (!current.safe_to_apply || !current.removals.includes(path) || inspect(path).link !== original.link) {
      throw new Error("npm install entry changed during repair; inspect the prefix and preview again");
    }
    unlinkSync(path);
  }
  const remaining = result.removals.filter((path) => inspect(path).kind !== "missing");
  process.stdout.write(
    `${JSON.stringify({ applied: remaining.length === 0, ...result, remaining }, null, 2)}\n`,
  );
  process.exitCode = remaining.length === 0 ? 0 : 1;
}
