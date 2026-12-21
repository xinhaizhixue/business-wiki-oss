import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = async path => JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));
const version = (await read("package.json")).version;
assert.equal(typeof version, "string", "root package version is missing");
for (const path of ["runtime/package.json", "ui/package.json", "package-lock.json", "ui/package-lock.json"]) {
  assert.equal((await read(path)).version, version, `${path} version must match the root package`);
}
const runtimeVersion = await readFile(new URL("../runtime/src/version.ts", import.meta.url), "utf8");
assert.equal(/export const VERSION = "([^"]+)";/.exec(runtimeVersion)?.[1], version, "Runtime identity must match the installable package");
const rootLock = await read("package-lock.json");
for (const name of ["", "runtime", "ui"]) {
  assert.equal(rootLock.packages[name]?.version, version, `root lock entry ${name || "root"} version must match the root package`);
}
assert.equal((await read("ui/package-lock.json")).packages[""]?.version, version, "UI lock root version must match the root package");
console.log(`Release version metadata matches (${version}).`);
