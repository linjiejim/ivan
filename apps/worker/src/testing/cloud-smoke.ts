/** Exercise the actual local Wrangler binding, including the Docker container. No external data. */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Canonical } from "@ivan/core/node";

const url = "http://localhost:" + (process.env.IVAN_TEST_PORT ?? "8787");
const fixtures = readFileSync(process.argv[2]!, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
let cookie = "";
async function api(path: string, body?: unknown, expect = 200) {
  const response = await fetch(url + path, {
    method: body ? "POST" : "GET",
    headers: { cookie, origin: url, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45_000),
  });
  const text = await response.text();
  assert.equal(response.status, expect, path + " " + (response.ok ? "" : text.slice(0, 130)));
  if (response.headers.get("set-cookie"))
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return text ? JSON.parse(text) : null;
}
async function until<T>(fn: () => Promise<T>) {
  for (let i = 0; i < 100; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(400);
  }
  throw Error("timeout");
}
await until(async () => (await fetch(url + "/api/setup").catch(() => null))?.ok);
assert.match(await (await fetch(url + "/")).text(), /<html/);
assert.equal((await fetch(url + "/internal/health")).status, 404);
assert.equal(
  (
    await fetch(url + "/api/runs", {
      method: "POST",
      headers: { origin: "https://untrusted.example" },
    })
  ).status,
  403,
);
const streamed = new ReadableStream({
  start(c) {
    c.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
    c.close();
  },
});
assert.equal(
  (
    await fetch(url + "/api/runs", {
      method: "POST",
      body: streamed,
      duplex: "half",
    } as RequestInit)
  ).status,
  413,
);
await api("/api/me", undefined, 401);
await api("/api/auth/sign-in/email", {
  email: "fixture@example.com",
  password: process.env.IVAN_TEST_PASSWORD,
});
assert.equal((await api("/api/me")).user.role, "admin");
console.log("static, origin, auth and private routes OK");
for (const [code, before, effective] of [
  ["600001.SH", "2025-04-14", "2025-04-15"],
  ["00001.HK", "2025-03-28", "2025-03-31"],
]) {
  const report = async (day: string) => {
    const { dossier } = await api("/api/securities/" + code + "/evidence?decisionDate=" + day);
    return dossier.items.find((x: { key: string }) => x.key === "fin_report_date").value;
  };
  assert.equal(await report(before), null);
  assert.equal(await report(effective), "2024-12-31");
  console.log("point-in-time", code, before, effective);
}
async function run(k: number) {
  const { market, versionId, params, inputHash, metrics, trades } = fixtures[k % 2];
  const start = Date.now();
  const { runId } = await api("/api/runs", {
    versionId,
    start: params.start,
    end: params.end,
    capital: params.capital,
    oosMonths: 0,
  });
  const r = await until(async () => {
    const run = await api("/api/runs/" + runId);
    assert.notEqual(run.status, "failed", run.error);
    return run.status === "done" && run;
  });
  assert.equal(r.inputHash, inputHash);
  assert.equal(sha256Canonical(r.metrics), metrics);
  assert.equal((await api("/api/runs/" + runId + "/trades")).total, trades);
  console.log({ market, k, ms: Date.now() - start, trades, match: true });
}
if (process.argv[3] !== "restart") {
  assert.equal((await api("/api/admin/data")).quality.open.length, 1);
  await api("/api/admin/data-issues/1/resolve", {});
  for (let i = 0; i < 3; i++) await run(i);
  await Promise.all([3, 4, 5].map(run));
  for (const payload of [
    { kind: "settle", market: "A" },
    { kind: "settle", market: "HK" },
    { kind: "brief" },
  ]) {
    const { jobId } = await api("/api/admin/etl", payload);
    await until(async () => {
      const job = (await api("/api/admin/data")).jobs.find((j: { id: string }) => j.id === jobId);
      assert.notEqual(job.status, "failed", job.error);
      return job.status === "done";
    });
  }
  for (let i = 0; i < 2; i++) {
    const dispatched = await fetch(
      url + "/cdn-cgi/local/explorer/api/local/scheduled?worker=ivan",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cron: "*/5 * * * *",
          scheduled_time: Date.parse("2099-01-05T11:00:00Z") + i * 300_000,
        }),
      },
    );
    assert.equal(
      ((await dispatched.json()) as { result: { outcome: string } }).result.outcome,
      "ok",
    );
  }
  await until(async () =>
    (await api("/api/admin/data")).jobs.some(
      (j: { id: string; status: string }) => j.id.startsWith("cron_") && j.status === "done",
    ),
  );
}
const status = await api("/api/admin/data");
assert.equal(status.quality.open.length, 0);
assert.equal((await api("/api/runs")).length, 6);
if (process.argv[3] === "restart") {
  assert.equal(
    status.jobs.filter(
      (j: { id: string; status: string }) => j.id.startsWith("cron_") && j.status === "done",
    ).length,
    1,
  );
}
for (const fixture of fixtures) {
  const t = await api("/api/trackings/" + fixture.trackingId);
  assert(t.days.length > 0);
  console.log(fixture.market, "tracking", t.days.length);
}
const verdict = await api("/api/ledger/verify", {});
assert(verdict.ok && verdict.checked === 4);
console.log("ledger", verdict.checked);
