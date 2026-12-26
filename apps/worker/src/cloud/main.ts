/**
 * One Cloudflare Container, one application connection, one warehouse owner.
 * The public port is reachable only via the named DO. Never start with an empty database.
 */
import { serve } from "@hono/node-server";
import { loadConfig } from "@ivan/core/config";
import { WAREHOUSE_WRITERS } from "@ivan/db";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../../server/src/app.ts";
import { createAuth, migrateAuth } from "../../../server/src/auth.ts";
import { bindServer } from "../../../server/src/env.ts";
import { registerChat } from "../../../server/src/routes/chat.ts";
import { initEnv } from "../env.ts";
import { createInternalApp } from "../internal.ts";
import { claim, execute, recoverStale } from "../runner.ts";
import { startPool } from "../sim-pool.ts";
import { persistence, remote } from "./persistence.ts";
import { restore } from "./snapshot.ts";

const begun = Date.now();
process.env.DATA_DIR = await mkdtemp(join(tmpdir(), "ivan-"));
const cfg = loadConfig();
if (!process.env.INTERNAL_SECRET || !process.env.BETTER_AUTH_SECRET) throw Error("Missing secrets");
const revision = (await remote.get("head")).toString();
const manifest = await restore(remote, revision, cfg.dataDir);
const e = await initEnv({ migrate: "light" });
if (e.wh.maintenance) throw Error("Offline warehouse upgrade required");
const { sqlite } = e.app;
// Leave room for running jobs, failure status and administrative recovery. SQLite refuses
// an oversized transaction before it can make the next image impossible to publish.
const pageBytes = Number(sqlite.pragma("page_size", { simple: true }));
sqlite.pragma("max_page_count=" + Math.floor((256 * 2 ** 20) / pageBytes));
const nearLimit = () =>
  Number(sqlite.pragma("page_count", { simple: true })) * pageBytes >= 224 * 2 ** 20;
const deps = { sqlite, secret: cfg.authSecret, baseURL: cfg.publicUrl };
await migrateAuth(deps);
if (!sqlite.prepare("SELECT 1 FROM user WHERE role='admin' LIMIT 1").get())
  throw Error("Missing administrator");
const persist = persistence(e, revision, manifest);
function abort(err: unknown): never {
  console.error(
    JSON.stringify({
      event: "persistence_failed",
      error: err instanceof Error ? err.name : "unknown",
    }),
  );
  process.exit(1);
}
const commit = (market = false) => persist(market).catch(abort);

bindServer(cfg, e.app, () => commit());
const stale = recoverStale();
await commit();
startPool(1, { timeoutMs: cfg.backtestTimeoutMs, maxOldGenMb: cfg.backtestThreadMemoryMb });
const app = createApp(createAuth(deps), registerChat);
const internal = createInternalApp();
serve({ fetch: internal.fetch, port: cfg.workerPort, hostname: "127.0.0.1" });

let writing = false;
const insert =
  sqlite.prepare(`INSERT OR IGNORE INTO jobs(id,kind,payload,status,progress,created_at)
  VALUES (?,?,?,'queued',0,?)`);
serve({
  port: 8080,
  hostname: "0.0.0.0",
  fetch: async (req, bindings) => {
    const url = new URL(req.url);
    if (req.method === "POST" && nearLimit() && !url.pathname.startsWith("/api/auth/")) {
      console.error(JSON.stringify({ event: "capacity", resource: "sqlite" }));
      return Response.json({ error: "应用库需要扩容，已暂停新任务" }, { status: 507 });
    }
    if (url.pathname === "/tick" && req.method === "POST") {
      const slot = (await req.json()) as { slot: number; task: string } | null;
      if (slot) {
        const { task } = slot;
        if (!Number.isSafeInteger(slot.slot) || !["A", "HK", "brief", "check"].includes(task))
          return new Response(null, { status: 400 });
        const etl = task === "A" || task === "HK";
        insert.run(
          "cron_" + slot.slot,
          etl ? "etl" : task,
          JSON.stringify(etl ? { market: task } : {}),
          Date.now(),
        );
        await commit();
      }
      return new Response(null, { status: 204 });
    }
    if (!url.pathname.startsWith("/api/")) return new Response(null, { status: 404 });
    const resolve =
      req.method === "POST" && /^\/api\/admin\/data-issues\/[^/]+\/resolve$/.test(url.pathname);
    if (resolve && writing)
      return Response.json({ error: "行情更新中，请稍后再核对" }, { status: 409 });
    if (resolve) writing = true;
    try {
      const response = await app.fetch(req, bindings);
      await commit(resolve && response.ok);
      return response;
    } finally {
      if (resolve) writing = false;
    }
  },
});
console.log(
  JSON.stringify({
    event: "ready",
    revision: revision.slice(0, 12),
    ms: Date.now() - begun,
    stale,
  }),
);

// Durable admission and completion. Cron can wake a sleeping instance for a future not_before.
// Never retry a user operation or a partially completed settlement after a crash.
for (;;) {
  const job = writing ? undefined : (claim("etl") ?? claim("compute"));
  if (!job) {
    await new Promise((r) => setTimeout(r, 500));
    continue;
  }
  const dirty = WAREHOUSE_WRITERS.has(job.kind) || job.kind === "events";
  if (dirty) {
    writing = true;
    // Handlers publish before enqueueing dependent jobs or settling. The runner also waits
    // for the same fence before making the terminal status visible to any app-only snapshot.
    let fence: Promise<void> | undefined;
    e.publishMarket = () => (fence ??= commit(true));
  }
  await commit();
  await execute(job);
  await commit();
  if (dirty) {
    writing = false;
    e.publishMarket = undefined;
  }
  console.log(
    JSON.stringify({
      event: "job_end",
      kind: job.kind,
      attempt: job.attempt,
      ms: Date.now() - job.startedAt!,
      peakKiB: process.resourceUsage().maxRSS,
    }),
  );
}
