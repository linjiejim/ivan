import { type WorkerEnv } from "../env.ts";
import { type Manifest, type Store, saveManifest, stage } from "./snapshot.ts";

// Virtual hostname intercepted by the Durable Object. Never forward credentials or follow redirects.
async function request(key: string, body?: Buffer): Promise<Buffer> {
  for (let n = 0; ; n++) {
    const res = await fetch("http://storage.ivan/" + key, {
      method: body ? "PUT" : "GET",
      body: body ? new Uint8Array(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (res?.ok) return Buffer.from(await res.arrayBuffer());
    if (n >= 2 || (res && res.status < 500 && res.status !== 429))
      throw Error(`Storage ${key.split("/")[0]}: ${res?.status ?? "unreachable"}`);
    await new Promise((r) => setTimeout(r, 500 * 2 ** n));
  }
}
export const remote: Store = {
  get: (key) => request(key),
  put: async (key, bytes) => {
    await request(key, bytes);
  },
};

export function persistence(e: WorkerEnv, revision: string, manifest: Manifest) {
  const { sqlite } = e.app;
  const counter = sqlite.prepare("SELECT total_changes()").pluck();
  const next = sqlite
    .prepare(
      `SELECT min(CASE WHEN status='running' THEN 0 ELSE coalesce(not_before,0) END) FROM jobs WHERE status IN ('queued','running')`,
    )
    .pluck();
  let saved = -1;
  let tail = Promise.resolve();
  // One publication chain. A failed CAS or write poisons the writer. No later response may acknowledge
  // this speculative state. The next container must restore from the last committed pair.
  return function commit(marketDirty = false) {
    tail = tail.then(async () => {
      const t = Date.now();
      if (marketDirty) await e.wh.checkpoint();
      const market = marketDirty
        ? await stage(remote, "market", e.cfg.warehousePath, manifest.market)
        : manifest.market;
      const changes = Number(counter.get());
      if (!marketDirty && changes === saved) return;
      const wake = next.get() as number | null;
      // SQLite serialize includes committed WAL pages. Both applications use the same handle.
      if (
        Number(sqlite.pragma("page_count", { simple: true })) *
          Number(sqlite.pragma("page_size", { simple: true })) >
        256 * 2 ** 20
      )
        throw Error("application image exceeds limit");
      const app = await stage(remote, "app", sqlite.serialize(), manifest.app);
      const updated: Manifest = { format: 1, parent: revision, app, market };
      const to = await saveManifest(remote, updated);
      await request("head", Buffer.from(JSON.stringify({ from: revision, to, wake })));
      manifest = updated;
      revision = to;
      saved = changes;
      console.log(
        JSON.stringify({
          event: "committed",
          revision: to.slice(0, 12),
          ms: Date.now() - t,
          app: app.bytes,
          market: market.bytes,
          wake,
        }),
      );
    });
    return tail;
  };
}
