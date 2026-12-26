import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const cold = () => new Response(null, { status: 503, headers: { "x-ivan-recovering": "1" } });

it("仅恢复中的 GET 等待重试", async () => {
  vi.useFakeTimers();
  const send = vi
    .fn()
    .mockResolvedValueOnce(cold())
    .mockResolvedValueOnce(Response.json({ ready: true }));
  vi.stubGlobal("fetch", send);
  const result = api.get("/api/setup");
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toEqual({ ready: true });
  expect(send).toHaveBeenCalledTimes(2);
});
it("不重放写操作和普通 503", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(cold())
    .mockResolvedValueOnce(cold())
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", send);
  await expect(api.post("/api/runs")).rejects.toMatchObject({ status: 503 });
  await expect(api.del("/api/tracking")).rejects.toMatchObject({ status: 503 });
  await expect(api.get("/api/me")).rejects.toMatchObject({ status: 503 });
  expect(send).toHaveBeenCalledTimes(3);
});
