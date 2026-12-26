/** Offline, deterministic backtest reproduction. Run seed separately so the high-water mark is for reads. */
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultExec, StrategySpecSchema } from "@ivan/core";
import { sha256Canonical } from "@ivan/core/node";
import { buildSimInput, hashSimInput, Warehouse } from "@ivan/data";
import { runSimulation, startPool, stopPool } from "../sim-pool.ts";
import { syntheticCalendar, seedSyntheticMarket } from "@ivan/data/testing";
const path = resolve("data/bench/rotation.duckdb");
const days = 3000;
const count = 5500;
const start = "2015-01-01";
const calendar = syntheticCalendar(start, days);
const seed = process.argv[2] === "seed";
if (seed) await mkdir("data/bench", { recursive: true });
const wh = await Warehouse.open(path, {
  threads: 2,
  memoryLimit: seed ? "512MB" : (process.env.DUCKDB_MEMORY_LIMIT ?? "256MB"),
  readOnly: !seed,
});
try {
  if (seed) {
    if (await wh.scalar("select count(*) from trade_calendar"))
      throw new Error("use an empty benchmark warehouse");
    await seedSyntheticMarket(wh, { market: "A", start, days, stocks: [] });
    await wh.run(
      `CREATE TEMP TABLE universe AS SELECT i, (600000+i)::VARCHAR || '.SH' AS code FROM range(${count}) t(i)`,
    );
    await wh.run(
      "INSERT INTO securities (code,market,name,board,lot_size) SELECT code,'A',code,'main',100 FROM universe",
    );
    await wh.run(
      "CREATE TEMP TABLE days AS SELECT date,row_number() OVER (ORDER BY date) AS n FROM trade_calendar",
    );
    for (let offset = 0; offset < count; offset += 100) {
      const from = ` FROM universe CROSS JOIN days WHERE i BETWEEN ${offset} AND ${offset + 99} ORDER BY code,date`;
      await wh.run(`INSERT INTO bars_daily(code,date,open,high,low,close,volume,amount,adj)
 SELECT code,date,10+n*0.001,11+n*0.001,9+n*0.001,10+n*0.001,1e7,1e8,1 ${from}`);
      await wh.run(`INSERT INTO factors_daily(code,date,market,close,board,industry_l1,pe_ttm,turnover_20d,volatility_60d)
 SELECT code,date,'A',10+n*0.001,'main','s'||(i%24)::VARCHAR,(i+n*47)%1700+1+(i//1700)*2000,1,20 ${from}`);
    }
    await wh.run("CHECKPOINT");
  } else {
    const stream = wh.streamColumns.bind(wh);
    let explained = false;
    wh.streamColumns = async (sql, params, cb) => {
      if (!explained) {
        explained = true;
        const plan = await wh.all<{ explain_value: string }>("EXPLAIN " + sql, params);
        console.log(
          "panel",
          plan[0]?.explain_value.match(/(HASH_JOIN|ORDER_BY|SEQ_SCAN|TABLE_SCAN)/g),
        );
      }
      try {
        return await stream(sql, params, cb);
      } catch (e) {
        throw new Error("panel: " + String(e), { cause: e });
      }
    };
    startPool(1, { maxOldGenMb: 160 });
    const spec = StrategySpecSchema.parse({
      name: "rotation",
      market: "A",
      rank: {
        terms: [
          { factor: "pe_ttm", weight: 1, better: "low", neutral: true },
          { factor: "pe_ttm", weight: 2, better: "low" },
        ],
        maxPerIndustry: 5,
        top: 30,
      },
      rebalance: { every: "week", buffer: 1 },
    });
    async function run(i: number) {
      const then = Date.now();
      try {
        const built = await buildSimInput(
          wh,
          spec,
          {
            start: calendar[15]!,
            end: calendar.at(-1)!,
            capital: 1e6,
            oosMonths: 0,
            exec: defaultExec("A"),
          },
          { maxPanelBytes: 256 * 2 ** 20 },
        );
        const { inputHash } = hashSimInput(built.input);
        const { result } = await runSimulation(built.input);
        console.log(
          JSON.stringify({
            i,
            ...built.stats,
            inputHash,
            result: sha256Canonical(result),
            totalMs: Date.now() - then,
            peakKiB: process.resourceUsage().maxRSS,
          }),
        );
      } catch (e) {
        process.exitCode = 1;
        console.log({
          i,
          error: String(e).split("\n")[0],
          totalMs: Date.now() - then,
          peakKiB: process.resourceUsage().maxRSS,
        });
      }
    }
    if (process.argv[2] === "concurrent") await Promise.all([0, 1, 2].map(run));
    else for (let i = 0; i < Number(process.argv[2] ?? 3); i++) await run(i);
  }
} finally {
  await stopPool(1000);
  wh.close();
}
