import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./store.js";

// Enumerate on demand outside the HTTP event loop. One invocation counts
// shared hard links once. No shell, symlink following or user-provided paths.
const roots = {
  database: ["state/wiki.db", "state/wiki.db-shm", "state/wiki.db-wal", "state/wiki.db-journal"],
  raw: ["raw"],
  generations: ["generations"],
  archives: ["archives"],
  temporary: ["staging", "tmp", "state/event-spool", "state/pending-corrections"],
  logs: ["logs"],
};
type Bucket = keyof typeof roots;
interface Footprint {
  measured_at: string;
  allocated_bytes: Record<Bucket, number | null>;
  complete: boolean;
}
const recent = new Map<string, { expires: number; measurement: Promise<Footprint> }>();

function measure(home: string): Promise<Footprint> {
  const map = new Map<string, Bucket>();
  const buckets = Object.fromEntries(Object.keys(roots).map((key) => [key, 0])) as Footprint["allocated_bytes"];
  for (const [bucket, paths] of Object.entries(roots)) {
    for (const path of paths) {
      try {
        let dir = home;
        for (const part of path.split("/")) {
          dir = join(dir, part);
          if (lstatSync(dir).isSymbolicLink()) throw new Error("symlink");
        }
        map.set(path, bucket as Bucket);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path === "state/wiki.db")
          buckets[bucket as Bucket] = null;
      }
    }
  }
  const finish = (): Footprint => ({
    measured_at: new Date().toISOString(),
    allocated_bytes: buckets,
    complete: Object.values(buckets).every((v) => v !== null),
  });
  if (!map.size) return Promise.resolve(finish());
  return new Promise((resolve) => {
    execFile(
      "du",
      ["-sk", ...map.keys()],
      {
        cwd: home,
        timeout: 35000,
        maxBuffer: 262144,
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      },
      (error, out) => {
        for (const row of (out || "").split("\n")) {
          const match = /^(\d+)\s+(.+)$/.exec(row);
          if (!match) continue;
          const path = match[2]!,
            key = map.get(path);
          if (!key) continue;
          if (buckets[key] !== null) buckets[key] += Number(match[1]) * 1024;
          map.delete(path);
        }
        for (const key of map.values()) buckets[key] = null;
        const result = finish();
        // Incomplete directory reads can produce a partial number. Never label
        // that number as the measured size of a readable tree.
        if (error) {
          result.complete = false;
          for (const key of Object.keys(buckets) as Bucket[]) if (buckets[key]) buckets[key] = null;
        }
        resolve(result);
      },
    );
  });
}

export function storageFootprint(store: Store): Promise<Footprint> {
  const home = store.config._brain_home;
  const now = Date.now();
  const cached = recent.get(home);
  if (cached && now < cached.expires) return cached.measurement;
  for (const [k, v] of recent) if (v.expires <= now) recent.delete(k);
  const measurement = measure(home);
  recent.set(home, { expires: now + 120000, measurement });
  void measurement.then((value) => {
    if (!value.complete) recent.delete(home);
  });
  return measurement;
}
