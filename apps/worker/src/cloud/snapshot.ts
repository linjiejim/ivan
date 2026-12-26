import { createHash } from "node:crypto";
import { open, rename, stat } from "node:fs/promises";
import { join } from "node:path";

export const sizes = { app: 32 * 1024, market: 8 * 1024 * 1024 };
const caps = { app: 256 * 1024 * 1024, market: 11_000_000_000 };
type Kind = keyof typeof sizes;
interface FileIndex {
  bytes: number;
  hashes: string[];
}
export interface Manifest {
  format: 1;
  parent: string | null;
  app: FileIndex;
  market: FileIndex;
}
export interface Store {
  get(key: string): Promise<Buffer>;
  put(key: string, bytes: Buffer): Promise<void>;
}

export function hash(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}
export const validHash = (s: string) => /^[a-f0-9]{64}$/.test(s);
function checkSize(kind: Kind, n: number) {
  if (!Number.isSafeInteger(n) || n <= 0 || n > caps[kind])
    throw Error(`Invalid ${kind} size: ${n}`);
}

async function batches(n: number, fn: (i: number) => Promise<void>) {
  for (let i = 0; i < n; i += 4)
    await Promise.all(Array.from({ length: Math.min(4, n - i) }, (_, j) => fn(i + j)));
}

// Only read immutable input (offline files, serialized SQLite, or the sealed DuckDB checkpoint).
export async function stage(
  store: Store,
  kind: Kind,
  source: string | Buffer,
  prev?: FileIndex,
): Promise<FileIndex> {
  const bytes = typeof source === "string" ? (await stat(source)).size : source.length;
  checkSize(kind, bytes);
  const file = typeof source === "string" ? await open(source, "r") : null;
  const size = sizes[kind];
  const hashes: string[] = [];
  // Sparse files can contain many identical blocks. R2 limits writes to the same key.
  const uploading = new Set<string>();
  try {
    await batches(Math.ceil(bytes / size), async (i) => {
      const offset = i * size;
      const len = Math.min(size, bytes - offset);
      const block =
        typeof source === "string"
          ? Buffer.allocUnsafe(len)
          : source.subarray(offset, offset + len);
      if (file && (await file.read(block, 0, len, offset)).bytesRead !== len)
        throw Error("short read");
      const h = hash(block);
      hashes[i] = h;
      if (prev?.hashes[i] !== h && !uploading.has(h)) {
        uploading.add(h);
        await store.put(kind + "/" + h, block);
      }
    });
    return { bytes, hashes };
  } finally {
    await file?.close();
  }
}

export async function saveManifest(store: Store, manifest: Manifest) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const revision = hash(bytes);
  await store.put("manifest/" + revision, bytes);
  return revision;
}

export async function readManifest(store: Store, revision: string): Promise<Manifest> {
  if (!validHash(revision)) throw Error("Invalid revision");
  const raw = await store.get("manifest/" + revision);
  if (hash(raw) !== revision) throw Error("Manifest checksum mismatch");
  const m: Manifest = JSON.parse(raw.toString());
  if (m.format !== 1) throw Error("Unknown snapshot format");
  for (const kind of ["app", "market"] as const) {
    checkSize(kind, m[kind].bytes);
    const hashes = m[kind].hashes;
    if (hashes.length !== Math.ceil(m[kind].bytes / sizes[kind]) || !hashes.every(validHash))
      throw Error("Invalid block index");
  }
  return m;
}

// Destination is always new. A failed restore can never truncate the source or promote a partial file.
export async function restore(store: Store, revision: string, dir: string) {
  const manifest = await readManifest(store, revision);
  for (const kind of ["app", "market"] as const) {
    const { bytes, hashes } = manifest[kind];
    const path = join(dir, kind === "app" ? "app.sqlite" : "market.duckdb");
    const file = await open(path + ".part", "wx", 0o600);
    try {
      await batches(hashes.length, async (i) => {
        const block = await store.get(kind + "/" + hashes[i]);
        const offset = i * sizes[kind];
        if (block.length !== Math.min(sizes[kind], bytes - offset) || hash(block) !== hashes[i])
          throw Error(`Corrupt ${kind} block ${i}`);
        if ((await file.write(block, 0, block.length, offset)).bytesWritten !== block.length)
          throw Error("short write");
      });
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(path + ".part", path);
  }
  return manifest;
}
