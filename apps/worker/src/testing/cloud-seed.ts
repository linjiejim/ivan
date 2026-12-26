/** Entirely synthetic, local-only CF exercise. The password comes from the test harness. */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { defaultExec, StrategySpecSchema } from "@ivan/core";
import { sha256Canonical } from "@ivan/core/node";
import { buildSimInput, hashSimInput, Warehouse } from "@ivan/data";
import { seedSyntheticMarket } from "@ivan/data/testing";
import { openAppDb } from "@ivan/db";
import { simulate } from "@ivan/engine";
import { createAuth, migrateAuth } from "../../../server/src/auth.ts";
import { seedTracking } from "./harness.ts";

const dir = process.argv[2]!;
const password = process.env.IVAN_TEST_PASSWORD;
if (!password) throw Error("Set a disposable IVAN_TEST_PASSWORD");
await mkdir(dir, { mode: 0o700 });
const app = openAppDb(join(dir, "app.sqlite"));
const deps = { sqlite: app.sqlite, secret: crypto.randomUUID(), baseURL: "http://localhost:8787" };
await migrateAuth(deps);
const auth = createAuth(deps);
const { user } = await auth.api.signUpEmail({
  body: { name: "Fixture", email: "fixture@example.com", password },
});
const wh = await Warehouse.open(join(dir, "market.duckdb"));
for (const market of ["A", "HK"] as const) {
  const { calendar } = await seedSyntheticMarket(wh, {
    market,
    start: "2025-01-01",
    days: 225,
    stocks: Array.from({ length: 8 }, (_, k) => ({
      code: market === "A" ? 600001 + k + ".SH" : "0000" + (k + 1) + ".HK",
      name: "股" + k,
      industry_l1: k % 2 ? "金融" : "工业",
      close: (i: number) => 10 + k + i / 100,
      factors: (i: number) => ({
        pe_ttm: ((k + Math.floor(i / 10)) % 8) + 1,
        turnover_20d: 3,
        volatility_60d: 12,
      }),
    })),
  });
  const spec = StrategySpecSchema.parse({
    name: market + " fixture",
    market,
    rank: { terms: [{ factor: "pe_ttm", weight: 1, better: "low" }], top: 2 },
    rebalance: { every: "week", buffer: 1 },
  });
  const params = {
    start: calendar[15]!,
    end: calendar.at(-1)!,
    capital: 1e6,
    oosMonths: 0,
    exec: defaultExec(market),
  };
  const ids = seedTracking(app, { userId: user.id, spec, startDate: params.start });
  const { input } = await buildSimInput(wh, spec, params);
  const result = simulate(input);
  console.log(
    JSON.stringify({
      market,
      ...ids,
      params,
      inputHash: hashSimInput(input).inputHash,
      metrics: sha256Canonical(result.metrics),
      trades: result.trades.length,
    }),
  );
}
await wh.run(`INSERT INTO financials(code, report_date,period,notice_date,eff_date,np) VALUES
  ('600001.SH','2024-12-31','FY','2025-04-15','2025-04-15',1e8),
  ('00001.HK','2024-12-31','FY',NULL,'2025-03-31',1e8)`);
await wh.run(`INSERT INTO share_changes(code,eff_date,total_shares) VALUES
  ('600001.SH','2024-01-01',1e8),('00001.HK','2024-01-01',1e8)`);
await wh.run(`INSERT INTO data_issues(code,rule,severity) VALUES ('600001.SH','test','warn')`);
app.sqlite.close();
await wh.closeGracefully();
