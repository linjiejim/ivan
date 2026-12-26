import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- workers-types module augmentation for ctx.exports
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { Storage: typeof Storage };
    }
  }
}

interface Env {
  IVAN: DurableObjectNamespace<Ivan>;
  DB: D1Database;
  STORE: R2Bucket;
  ASSETS: Fetcher;
  PUBLIC_URL: string;
  BETTER_AUTH_SECRET: string;
  LLM_API_KEY?: string;
  LLM_PROVIDER?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_MODEL_BRIEF?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  TRIAL_NOTIFY_TO?: string;
  TRIAL_REQUESTS_ENABLED?: string;
}

const digest = /^[a-f0-9]{64}$/;
const empty = (status: number) => new Response(null, { status });

// Only the container's outbound binding reaches this entrypoint. No public storage route,
// user-supplied SQL, bucket listing, delete, account API token or S3 credentials.
export class Storage extends WorkerEntrypoint<Env> {
  override async fetch(req: Request): Promise<Response> {
    const { DB, STORE } = this.env;
    const { pathname } = new URL(req.url);
    if (pathname === "/head") {
      if (req.method === "GET") {
        const head = await DB.prepare("SELECT revision FROM live WHERE id=1").first<string>(
          "revision",
        );
        return head ? new Response(head) : empty(404);
      }
      if (req.method !== "PUT") return empty(405);
      const { from, to, wake } = await req.json<{
        from: string;
        to: string;
        wake: number | null;
      }>();
      if (!digest.test(from) || !digest.test(to) || (wake !== null && !Number.isSafeInteger(wake)))
        return empty(400);
      if (!(await STORE.head("manifest/" + to))) return empty(422);
      const result = await DB.prepare(
        "UPDATE live SET revision=?, wake_at=?,updated_at=? WHERE id=1 AND revision=?",
      )
        .bind(to, wake, Date.now(), from)
        .run();
      if (result.meta.size_after >= 7_000_000_000)
        console.warn({ event: "capacity", resource: "d1", bytes: result.meta.size_after });
      // A lost response may cause one more PUT of the same generation.
      if (
        !result.meta.changes &&
        (await DB.prepare("SELECT revision FROM live WHERE id=1").first("revision")) !== to
      )
        return empty(409);
      return empty(204);
    }
    const m = /^\/(app|market|manifest)\/([a-f0-9]{64})$/.exec(pathname);
    if (!m) return empty(404);
    const [, kind, hash] = m;
    const key = pathname.slice(1);
    if (req.method === "GET") {
      const body =
        kind === "app"
          ? await DB.prepare("SELECT data FROM app_blocks WHERE hash=?")
              .bind(hash)
              .first<number[]>("data")
          : (await STORE.get(key))?.body;
      return body ? new Response(Array.isArray(body) ? new Uint8Array(body) : body) : empty(404);
    }
    if (req.method !== "PUT") return empty(405);
    const bytes = await req.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > (kind === "app" ? 32768 : 8 * 1024 * 1024))
      return empty(413);
    const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
    if (actual !== hash) return empty(422);
    if (kind === "app") {
      await DB.prepare("INSERT OR IGNORE INTO app_blocks(hash,data) VALUES(?,?)")
        .bind(hash, bytes)
        .run();
    } else {
      await STORE.put(key, bytes, { sha256: hash });
    }
    return empty(204);
  }
}

export class Ivan extends DurableObject<Env> {
  private starting?: Promise<void>;
  private async boot(container: Container) {
    if (container.running) return;
    const { BETTER_AUTH_SECRET: secret, PUBLIC_URL } = this.env;
    if (
      !secret ||
      secret.length < 32 ||
      secret.startsWith("change-me") ||
      new URL(PUBLIC_URL).origin !== PUBLIC_URL ||
      (!PUBLIC_URL.startsWith("https://") &&
        !["localhost", "127.0.0.1"].includes(new URL(PUBLIC_URL).hostname))
    )
      throw Error("invalid configuration");
    const env: Record<string, string> = {
      PUBLIC_URL,
      BETTER_AUTH_SECRET: secret,
      INTERNAL_SECRET: crypto.randomUUID(),
      DUCKDB_MEMORY_LIMIT: "256MB",
      DUCKDB_THREADS: "2",
      BACKTEST_PANEL_MB: "256",
      BACKTEST_POOL_SIZE: "1",
      SCHEDULER_ENABLED: "false",
    };
    for (const k of [
      "LLM_API_KEY",
      "LLM_BASE_URL",
      "LLM_PROVIDER",
      "LLM_MODEL",
      "LLM_MODEL_BRIEF",
      "RESEND_API_KEY",
      "MAIL_FROM",
      "TRIAL_NOTIFY_TO",
      "TRIAL_REQUESTS_ENABLED",
    ] as const) {
      if (this.env[k]) env[k] = this.env[k]!;
    }
    await container.interceptOutboundHttp("storage.ivan", this.ctx.exports.Storage({ props: {} }));
    container.start({
      image: container.images.app,
      instance: "standard-3",
      enableInternet: true,
      env,
    });
    await container.setInactivityTimeout(15 * 60_000);
  }

  override async fetch(req: Request) {
    const container = this.ctx.container!;
    this.starting ??= this.boot(container).finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    const port = container.getTcpPort(8080);
    // Never replay a user request on connection error. Only probe the read-only readiness route.
    for (let i = 0; i < 24; i++) {
      const ready = await port
        .fetch("http://ivan/api/health", { headers: { connection: "close" } })
        .catch(() => null);
      if (ready?.ok) {
        await ready.text();
        const url = new URL(req.url);
        const headers = new Headers();
        for (const name of [
          "cookie",
          "origin",
          "content-type",
          "x-forwarded-for",
          "x-invite-code",
          "accept",
          "user-agent",
        ])
          if (req.headers.has(name)) headers.set(name, req.headers.get(name)!);
        return container.getTcpPort(8080).fetch("http://ivan" + url.pathname + url.search, {
          method: req.method,
          headers,
          body: req.body,
          redirect: "manual",
        });
      }
      if (ready) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return Response.json(
      { error: "行情仓正在恢复，请稍后再试" },
      { status: 503, headers: { "retry-after": "5", "x-ivan-recovering": "1" } },
    );
  }
}

function engine(env: Env) {
  return env.IVAN.getByName("primary");
}

async function scheduled({ scheduledTime: slot }: ScheduledController, env: Env) {
  const { DB } = env;
  // Catch up short gaps, including delayed or repeated delivery of the same Cron event.
  const interval = 5 * 60_000;
  for (let i = 0; i < 4; i++) {
    const at = (Math.floor(slot / interval) - i) * interval;
    const date = new Date(at);
    const dow = date.getUTCDay();
    const hm = date.toISOString().slice(11, 16);
    const weekday = dow > 0 && dow < 6;
    // UTC Saturday 19:00 = Sunday 03:00 in Shanghai.
    const task = weekday
      ? ({ "09:30": "A", "10:00": "HK", "11:00": "brief" } as Record<string, string>)[hm]
      : dow === 6 && hm === "19:00"
        ? "check"
        : undefined;
    if (task)
      await DB.prepare(
        "INSERT OR IGNORE INTO schedules(slot,task) SELECT ?,? FROM live WHERE id=1 AND activated_at<=?",
      )
        .bind(at, task, at)
        .run();
  }
  const due = await DB.prepare(
    `UPDATE schedules SET attempts=attempts+1 WHERE slot=(
    SELECT slot FROM schedules WHERE delivered IS NULL AND attempts<4 ORDER BY slot LIMIT 1
  ) RETURNING slot,task,attempts`,
  ).first<{ slot: number; task: string; attempts: number }>();
  if (!due && !(await DB.prepare("SELECT 1 FROM live WHERE wake_at<=?").bind(slot).first())) return;
  const response = await engine(env).fetch("http://ivan/tick", {
    method: "POST",
    body: JSON.stringify(due),
  });
  if (!response.ok) {
    console.error({
      event: "wake_failed",
      slot: due?.slot,
      attempt: due?.attempts,
      status: response.status,
    });
    throw Error("schedule not acknowledged");
  }
  if (due)
    await DB.prepare("UPDATE schedules SET delivered=? WHERE slot=?")
      .bind(Date.now(), due.slot)
      .run();
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/version.json") {
      const res = await env.ASSETS.fetch(req);
      const out = new Response(res.body, res);
      out.headers.set("cache-control", "no-cache");
      return out;
    }
    if (!url.pathname.startsWith("/api/")) return empty(404);
    const limit = 2 * 1024 * 1024;
    if (Number(req.headers.get("content-length")) > limit) return empty(413);
    if (!["GET", "POST", "DELETE"].includes(req.method)) return empty(405);
    if (
      req.method !== "GET" &&
      req.headers.has("origin") &&
      req.headers.get("origin") !== env.PUBLIC_URL
    )
      return empty(403);
    const headers = new Headers(req.headers);
    for (const h of [
      "x-internal-secret",
      "forwarded",
      "x-forwarded-host",
      "x-forwarded-for",
      "x-real-ip",
      "x-forwarded-proto",
    ])
      headers.delete(h);
    headers.set("x-forwarded-for", req.headers.get("cf-connecting-ip") ?? "unknown");
    let body: BodyInit | null = req.body;
    if (req.body && !req.headers.has("content-length")) {
      // HTTP/2 and streamed uploads can omit Content-Length. Bound them before waking the engine.
      const reader = req.body.getReader();
      const buffer = new Uint8Array(limit);
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > limit) {
          await reader.cancel();
          return empty(413);
        }
        buffer.set(value, offset);
        offset += value.length;
      }
      body = buffer.subarray(0, offset);
      headers.delete("transfer-encoding");
    }
    const res = await engine(env).fetch(
      new Request(req.url, { method: req.method, body, headers, redirect: "manual" }),
    );
    const out = new Response(res.body, res);
    out.headers.set("cache-control", "private, no-store");
    return out;
  },
  scheduled,
} satisfies ExportedHandler<Env>;
