#!/usr/bin/env node
/** Offline checks for the boundaries used by the CLI, update channel and docs. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = name => readFileSync(join(root, name), "utf8");
const json = name => JSON.parse(read(name));
const manifest = json("package.json");
const prefix = "src/brainwiki/resources/";
const build = json(prefix + "runtime-ts/runtime-build.json");
assert.equal(build.distribution, manifest.name);
assert.equal(build.version, manifest.version);
assert.deepEqual(manifest.bin, { [manifest.name]: "bin/" + manifest.name + ".mjs" });
assert.equal(json(prefix + "default-config.json").distribution, manifest.name);
assert.equal(manifest.publishConfig.registry, "https://registry.npmjs.org");
assert.equal(manifest.publishConfig.tag, manifest.version.includes("-") ? "next" : "latest");
assert.equal(manifest.publishConfig.access, "public");
assert.equal(manifest.engines.node, ">=22.17");
for (const stage of ["preinstall", "install", "postinstall", "prepare"]) {
  assert(!Object.hasOwn(manifest.scripts,stage), "unexpected install side effect: " + stage);
}
const dependencies = new Set();
for (const file of ["package-lock.json","ui/package-lock.json"]) {
  const lock = json(file);
  for (const [path,item] of Object.entries(lock.packages)) {
    if (!path.includes("node_modules/")) continue;
    if (item.link) {
      assert(file === "package-lock.json" && ["runtime","ui"].includes(item.resolved));
      assert.equal(path, "node_modules/" + json(item.resolved + "/package.json").name);
      continue;
    }
    const url = new URL(item.resolved);
    assert(url.origin === "https://registry.npmjs.org" && !url.username && !url.password && !url.search && !url.hash,
      "verify registry for " + path);
    assert.match(item.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/, path);
    assert(item.license, "missing license declaration for " + path);
    dependencies.add(item.resolved);
  }
}
const help = read(prefix + "ui/docs.html");
assert(!help.includes("__WIKI_RELEASE__"));
assert(help.includes(manifest.name + "-" + manifest.version + ".tgz"));
assert(help.includes("<strong>" + manifest.version + "</strong>"));
const documents = ["README.md","README.zh-CN.md","SECURITY.md","CONTRIBUTING.md","CHANGELOG.md","ROADMAP.md",
  "examples/night-garden/README.md",
  ...readdirSync(join(root,"docs")).filter(name=>name.endsWith(".md")).map(name=>"docs/"+name)];
let count=0;
for (const file of documents) {
  for (const match of read(file).matchAll(/\]\(([^()\s]+)\)/g)) {
    const target=match[1];
    if (/^https?:\/\//i.test(target)) continue;
    const path=resolve(root,dirname(file),target.split("#")[0] || file.split("/").at(-1));
    assert(!relative(root,path).startsWith("..") && existsSync(path), "invalid documentation link in " + file + " to " + target);
    count++;
  }
}
console.log("Distribution identity and help match. Checked " + dependencies.size + " registry artifacts and " + count + " local links.");
