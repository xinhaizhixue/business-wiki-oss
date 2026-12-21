#!/usr/bin/env node

import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "app-server") process.exit(1);
const outputIndex = args.indexOf("--output-last-message");
if (outputIndex >= 0 && args[outputIndex + 1]) {
  writeFileSync(args[outputIndex + 1], JSON.stringify({ ok: true, message: "test agent" }));
  process.exit(0);
}
process.exit(1);
