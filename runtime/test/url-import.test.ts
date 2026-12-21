import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { initializeWorkspace } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { addUrl } from "../src/ingest.js";
import { Store } from "../src/store.js";

test("URL intake bounds the decoded stream, retains redirect attribution and leaves no failed evidence", async t => {
  const root = mkdtempSync(join(tmpdir(), "wiki-url-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = loadConfig(String(initializeWorkspace(root, { rootsMode: "none" }).brain_home));
  const store = new Store(config, { readOnly: false });
  store.initialize();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!);
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/print" }).end();
    } else if (request.url === "/print") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.write("Store the indigo print");
      response.end(" in a dry drawer.");
    } else if (request.url === "/compressed") {
      response.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      response.end(gzipSync(Buffer.alloc(10_000_001, 65)));
    } else if (request.url === "/chunked") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write(Buffer.alloc(10_000_001, 66)); // Intentionally leave the stream open.
    } else {
      response.writeHead(503).end("Unavailable");
    }
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const ingest = (path: string) => addUrl(config, store, base + path, "Indigo");
  await assert.rejects(addUrl(config, store, "file:///not-an-http-source"), /http or https/);
  await assert.rejects(ingest("/unavailable"), /HTTP 503/);
  for (const path of ["/compressed", "/chunked"]) await assert.rejects(ingest(path), /10 MB URL limit/);
  assert.equal(store.stats().sources, 0);
  const source = await ingest("/redirect");
  assert.ok(source.inserted);
  const record = store.evidenceRecords([source.source_id])[0]!;
  assert.equal(record.original_uri, base + "/redirect");
  assert.match(record.text, /indigo print in a dry drawer/);
  assert.equal((await ingest("/redirect")).inserted, false);
  assert.equal(store.stats().sources, 1);
  assert.deepEqual(requests, ["/unavailable", "/compressed", "/chunked", "/redirect", "/print", "/redirect", "/print"]);
});
