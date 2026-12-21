import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = resolve(scriptDirectory, "..");
const repositoryRoot = resolve(runtimeRoot, "..");
const outputDirectory = resolve(repositoryRoot, "src/brainwiki/resources/runtime-ts");
const output = resolve(outputDirectory, "business-wiki-oss.mjs");
const runtimeManifest = JSON.parse(await readFile(resolve(runtimeRoot, "package.json"), "utf8"));
const pdfiumWasm = await readFile(
  resolve(repositoryRoot, "node_modules/@hyzyla/pdfium/dist/pdfium.wasm"),
);

await mkdir(outputDirectory, { recursive: true, mode: 0o755 });
const result = await build({
  metafile: true,
  // Module labels must be relative to the source tree, never the caller's cwd.
  absWorkingDir: repositoryRoot,
  entryPoints: [resolve(runtimeRoot, "src/cli.ts")],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  legalComments: "eof",
  banner: {
    js: 'import { createRequire as __businessWikiCreateRequire } from "node:module"; const require = __businessWikiCreateRequire(import.meta.url);',
  },
  define: {
    BUSINESS_WIKI_OSS_PDFIUM_WASM_BASE64: JSON.stringify(pdfiumWasm.toString("base64")),
  },
});
// The notice generator uses the real dependency graph including transitive imports.
await mkdir(resolve(runtimeRoot, "dist"), { recursive: true });
await writeFile(resolve(runtimeRoot, "dist/bundle-inputs.json"),
  JSON.stringify(Object.keys(result.metafile.inputs).sort(), null, 2) + "\n");
await chmod(output, 0o644);
const content = await readFile(output);
const receipt = {
  format: 1,
  distribution: "business-wiki-oss",
  source_language: "typescript",
  version: String(runtimeManifest.version),
  database_compatibility: "backward-compatible-additive-v1",
  entrypoint: "runtime/src/cli.ts",
  output: "business-wiki-oss.mjs",
  sha256: createHash("sha256").update(content).digest("hex"),
  size: content.length,
};
await writeFile(
  resolve(outputDirectory, "runtime-build.json"),
  `${JSON.stringify(receipt, null, 2)}\n`,
  { mode: 0o644 },
);
