import { defaultExec, StrategySpecSchema } from "@ivan/core";
import { expect, it } from "vitest";
import { seedSyntheticMarket } from "../testing/seed.ts";
import { Warehouse } from "../warehouse/db.ts";
import { buildSimInput } from "./backtest.ts";
import { compileSelection, runSelectionScored } from "./selection.ts";

it("分批（D113）后保留完整行业横截面、同分排名与跨批边界的全部价格", async () => {
  const wh = await Warehouse.open(":memory:");
  try {
    const stocks = Array.from({ length: 257 }, (_, k) => ({
      code: 600000 + k + ".SH",
      name: String(k),
      industry_l1: String(k % 6),
      close: (i: number) => k + i + 1,
      factors: (i: number) => ({ pe_ttm: ((i + k) % 17) + 1 }),
    }));
    const { calendar } = await seedSyntheticMarket(wh, {
      market: "A",
      start: "2025-01-01",
      days: 51,
      stocks,
    });
    const spec = StrategySpecSchema.parse({
      name: "跨批",
      market: "A",
      rank: {
        terms: [{ factor: "pe_ttm", weight: 1, better: "low", neutral: true }],
        top: 6,
        maxPerIndustry: 2,
      },
    });
    const all = await wh.all(compileSelection(spec, calendar, 6));
    const split = await runSelectionScored(wh, spec, [...calendar, calendar[0]!].reverse(), 6, undefined, 24);
    expect(split.size).toBe(51);
    expect([...split].flatMap(([date, rows]) => rows.map((r) => ({ date, ...r })))).toEqual(all);
    const params = {
      start: calendar[5]!,
      end: calendar.at(-1)!,
      capital: 1e6,
      exec: defaultExec("A"),
      oosMonths: 0,
    };
    const signals = stocks.map((s) => ({ code: s.code, date: params.start })).reverse();
    await expect(buildSimInput(wh, spec, params, { signals, maxPanelBytes: 1, batchCells: 1 })).rejects.toThrow(
      "行情",
    );
    const { input, stats } = await buildSimInput(wh, spec, params, { signals, batchCells: 51 * 100 });
    expect(stats.priceRows).toBe(257 * 51);
    expect(input.prices.size).toBe(257);
    expect(input.prices.get("600255.SH")!.close.at(-1)).toBe(306);
    expect(input.prices.get("600256.SH")!.close.at(-1)).toBe(307);
  } finally {
    wh.close();
  }
});
