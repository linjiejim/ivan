import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readManifest, restore, saveManifest, sizes, stage, type Store } from "./snapshot.ts";

it("only changed pages are uploaded, and the old revision remains restorable", async () => {
  const blocks = new Map<string, Buffer>();
  const store: Store = {
    async get(key) {
      return blocks.get(key)!;
    },
    async put(key, bytes) {
      blocks.set(key, Buffer.from(bytes));
    },
  };
  const source = Buffer.alloc(sizes.app + 7, 1);
  const before = await stage(store, "app", source);
  const market = await stage(store, "market", Buffer.from("test"));
  const v1 = await saveManifest(store, { format: 1, parent: null, app: before, market });
  source[0] = 2;
  const count = blocks.size;
  const after = await stage(store, "app", source, before);
  expect(blocks.size).toBe(count + 1);
  const v2 = await saveManifest(store, { format: 1, parent: v1, app: after, market });
  const dir = await mkdtemp(join(tmpdir(), "ivan-snapshot-"));
  try {
    await restore(store, v1, dir);
    expect((await readFile(join(dir, "app.sqlite")))[0]).toBe(1);
    blocks.set("app/" + after.hashes[0], Buffer.alloc(sizes.app, 3));
    await expect(restore(store, v2, dir)).rejects.toThrow("Corrupt app block");
    expect((await readFile(join(dir, "app.sqlite")))[0]).toBe(1);
    blocks.set("manifest/" + v2, Buffer.from("changed"));
    await expect(readManifest(store, v2)).rejects.toThrow("checksum");
    await expect(readManifest(store, "../bad")).rejects.toThrow("Invalid revision");
    const bad = await saveManifest(store, {
      format: 1,
      parent: null,
      app: { ...after, bytes: 257 * 2 ** 20 },
      market,
    });
    await expect(readManifest(store, bad)).rejects.toThrow("Invalid app size");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("重复块的并行上传只写一次，索引保留每个位置", async () => {
  const writes: string[] = [];
  const index = await stage(
    {
      async get() {
        throw Error("unexpected read");
      },
      async put(key) {
        writes.push(key);
      },
    },
    "market",
    Buffer.alloc(2 * sizes.market),
  );
  expect(writes).toHaveLength(1);
  expect(index.hashes).toEqual([index.hashes[0], index.hashes[0]]);
});
