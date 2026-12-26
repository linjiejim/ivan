/** Offline only. Never read a live SQLite/DuckDB pair. Default transport is local Wrangler. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseConfigFileTextToJson } from "typescript";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { SCHEMA_VERSION, Warehouse, latestDataVersion } from "@ivan/data";
import { schema, verifyUserChain } from "@ivan/db";
import {
  hash,
  readManifest,
  restore,
  saveManifest,
  stage,
  type Store,
  validHash,
} from "./snapshot.ts";

function checkFiles(dir: string) {
  const app = join(dir, "app.sqlite");
  const market = join(dir, "market.duckdb");
  for (const f of [app + "-wal", app + "-journal", market + ".wal"])
    if (existsSync(f) && statSync(f).size)
      throw Error("Uncheckpointed database. Stop writers first.");
  return { app, market };
}
async function inspect(dir: string, offline: boolean, checkCapacity = offline) {
  const { app, market } = checkFiles(dir);
  if (checkCapacity && statSync(app).size >= 224 * 2 ** 20)
    throw Error("Application database needs compaction or more capacity before cutover");
  const sqlite = new Database(app, { readonly: true, fileMustExist: true });
  try {
    if (
      sqlite.pragma("integrity_check", { simple: true }) !== "ok" ||
      (sqlite.pragma("foreign_key_check") as unknown[]).length
    )
      throw Error("SQLite check failed");
    if (!sqlite.prepare("SELECT 1 FROM user WHERE role='admin'").get())
      throw Error("Bootstrap requires an existing administrator");
    if (offline && sqlite.prepare("SELECT 1 FROM jobs WHERE status='running'").get())
      throw Error("Drain jobs before transfer");
    const db = drizzle(sqlite, { schema });
    for (const { user_id } of sqlite
      .prepare("SELECT DISTINCT user_id FROM ledger_entries")
      .all() as { user_id: string }[])
      if (!verifyUserChain({ db, sqlite }, user_id).ok) throw Error("Ledger check failed");
    const wh = await Warehouse.open(market, { readOnly: true, threads: 1, memoryLimit: "256MB" });
    try {
      if (
        (await wh.meta("schema_version")) !== String(SCHEMA_VERSION) ||
        (await wh.pendingHeavyMigration())
      )
        throw Error("Upgrade warehouse offline first");
      if (await wh.scalar("SELECT count(*) FROM data_versions WHERE status='open'"))
        throw Error("Unfinished market version");
      const counts: Record<string, number> = {};
      for (const table of [
        "user",
        "strategies",
        "runs",
        "trackings",
        "ledger_entries",
        "brief_editions",
      ])
        counts[table] = Number(
          sqlite
            .prepare("SELECT count(*) FROM " + table)
            .pluck()
            .get(),
        );
      for (const table of ["bars_daily", "factors_daily", "financials", "share_changes"])
        counts[table] = Number(await wh.scalar("SELECT count(*) FROM " + table));
      const versions = await wh.all<{ id: number; market: string; as_of: string }>(
        "SELECT id,market,as_of::VARCHAR AS as_of FROM data_versions WHERE coalesce(status,'ok')='ok'",
      );
      const byId = new Map(versions.map((v) => [v.id, v]));
      for (const market of ["A", "HK"]) {
        const { asOf } = await latestDataVersion(wh, market);
        if (
          !asOf ||
          !(await wh.scalar(
            "SELECT 1 FROM factors_daily WHERE market=$m AND date=$d::DATE LIMIT 1",
            { m: market, d: asOf },
          )) ||
          !(await wh.scalar(
            "SELECT 1 FROM bars_daily b JOIN securities s USING(code) WHERE s.market=$m AND b.date=$d::DATE LIMIT 1",
            { m: market, d: asOf },
          ))
        )
          throw Error("Missing committed prices or factors: " + market);
      }
      const refs = sqlite
        .prepare(
          `SELECT DISTINCT r.data_version AS id,r.data_as_of AS as_of,s.market FROM runs r LEFT JOIN strategies s ON s.id=r.strategy_id WHERE r.data_version IS NOT NULL
        UNION SELECT p.data_version,p.data_as_of,t.market FROM plan_snapshots p LEFT JOIN trackings t ON t.id=p.tracking_id WHERE p.data_version IS NOT NULL`,
        )
        .all() as typeof versions;
      for (const ref of refs) {
        const v = byId.get(ref.id);
        if (!v || v.market !== ref.market || (ref.as_of && v.as_of !== ref.as_of))
          throw Error("Mismatched app/market versions: " + ref.id);
      }
      console.log({
        counts,
        A: await latestDataVersion(wh, "A"),
        HK: await latestDataVersion(wh, "HK"),
      });
    } finally {
      wh.close();
    }
  } finally {
    sqlite.close();
  }
}

function folder(dir: string): Store {
  return {
    get: (key) => readFile(join(dir, key)),
    put: async (key, bytes) => {
      await mkdir(join(dir, key.split("/")[0]!), { recursive: true, mode: 0o700 });
      await writeFile(join(dir, key), bytes, { mode: 0o600 });
    },
  };
}
const [op, source, target, ...flags] = process.argv.slice(2);
const remote = flags.includes("--remote");
const config = process.env.IVAN_CF_CONFIG ?? "wrangler.jsonc";
async function storageBindings(name: string) {
  const parsed = parseConfigFileTextToJson(config, await readFile(config, "utf8"));
  if (parsed.error) throw Error("Expected a valid Wrangler JSONC configuration");
  const db = parsed.config.d1_databases?.find((b: { binding: string }) => b.binding === "DB");
  const bucket = parsed.config.r2_buckets?.find(
    (b: { binding: string }) => b.binding === "STORE",
  )?.bucket_name;
  if (
    name !== db?.database_name ||
    !bucket ||
    (remote && (!db.database_id || db.database_id.startsWith("00000000-")))
  )
    throw Error("Check DB/STORE bindings and destination database name");
  return bucket as string;
}
const mode = remote ? "--remote" : "--local";
const state =
  !remote && process.env.IVAN_CF_LOCAL_STATE
    ? ["--persist-to", process.env.IVAN_CF_LOCAL_STATE]
    : [];
if (
  !source ||
  !target ||
  flags.some((f) => f !== "--remote") ||
  !["pack", "restore", "publish", "pull", "gc-plan"].includes(op!)
)
  throw Error(
    "pack SOURCE ARCHIVE | restore ARCHIVE NEW_DIR | publish ARCHIVE DB | pull DB NEW_DIR [--remote] | gc-plan PULLED_DIR NEW_SQL",
  );
process.umask(0o077);
const work = mkdtempSync(join(tmpdir(), "ivan-transfer-"));
function cli(...args: string[]) {
  try {
    return execFileSync(
      resolve("node_modules/.bin/wrangler"),
      [...args, mode, ...state, "--config", config],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );
  } catch {
    // Wrangler stderr may include SQL/blob contents or account details.
    throw Error(
      "Wrangler " +
        args.slice(0, 2).join(" ") +
        " failed (" +
        mode +
        "). Check bindings and permissions.",
    );
  }
}
function sql(name: string, statement: string) {
  const file = join(work, "transfer.sql");
  writeFileSync(file, statement);
  const result = JSON.parse(cli("d1", "execute", name, "--file", file, "--json", "--yes"));
  if (!result.length || result.some((r: { success: boolean }) => !r.success))
    throw Error("D1 transfer failed");
  return result.at(-1).results;
}
function current(db: string): string | undefined {
  // Remote D1 file imports are for writes. Keep SELECT on --command.
  return JSON.parse(
    cli("d1", "execute", db, "--json", "--command", "SELECT revision FROM live WHERE id=1"),
  )[0].results[0]?.revision;
}
async function publish(dir: string, db: string) {
  const bucket = await storageBindings(db);
  const store = folder(dir);
  const id = (await readFile(join(dir, "revision"), "utf8")).trim();
  const m = await readManifest(store, id);
  const live = current(db);
  if (live && live !== id) throw Error("Destination already initialized. Refusing overwrite.");
  for (const key of [...new Set(m.market.hashes.map((h) => "market/" + h)), "manifest/" + id]) {
    if (hash(await store.get(key)) !== key.split("/")[1]) throw Error("Damaged archive");
    cli("r2", "object", "put", bucket + "/" + key, "--file", join(dir, key));
  }
  const pages = [...new Set(m.app.hashes)];
  for (let i = 0; i < pages.length; i += 32) {
    let lines = "";
    for (const h of pages.slice(i, i + 32)) {
      const data = await store.get("app/" + h);
      if (hash(data) !== h) throw Error("Damaged archive");
      lines += `INSERT OR IGNORE INTO app_blocks VALUES('${h}',x'${data.toString("hex")}');\n`;
    }
    sql(db, lines);
  }
  sql(
    db,
    `INSERT OR IGNORE INTO live(id,revision,wake_at,updated_at) VALUES(1,'${id}',0,${Date.now()});`,
  );
  if (current(db) !== id) throw Error("Activation conflict");
  console.log({ mode, revision: id, blocks: pages.length });
}
async function pull(db: string, dir: string) {
  const bucket = await storageBindings(db);
  const id = current(db);
  if (!id || !validHash(id)) throw Error("Missing head");
  const store: Store = {
    async get(key) {
      const [kind, h] = key.split("/");
      if (!validHash(h!)) throw Error("Bad block");
      if (kind === "app") {
        const row = JSON.parse(
          cli(
            "d1",
            "execute",
            db,
            "--json",
            "--command",
            `SELECT hex(data) AS bytes FROM app_blocks WHERE hash='${h}'`,
          ),
        )[0].results[0];
        return Buffer.from(row.bytes, "hex");
      }
      const f = join(work, h!);
      cli("r2", "object", "get", bucket + "/" + key, "--file", f);
      return readFile(f);
    },
    async put() {
      throw Error("Read only");
    },
  };
  const manifest = await restore(store, id, dir);
  await inspect(dir, false);
  await writeFile(join(dir, "backup.json"), JSON.stringify({ id, manifest }));
  console.log({ revision: id });
}
// Generate only. Operator must stop writers and keep the verified paired backup.
// Each statement is bounded and guarded by the revision that was just pulled.
async function gcPlan(dir: string, file: string) {
  const { id, manifest } = JSON.parse(await readFile(join(dir, "backup.json"), "utf8"));
  const raw = Buffer.from(JSON.stringify(manifest));
  const m = await readManifest(
    {
      get: async () => raw,
      put: async () => {
        throw Error("Read only");
      },
    },
    id,
  );
  await inspect(dir, true, false);
  const verify: Store = {
    get: async () => {
      throw Error("Offline");
    },
    put: async () => {
      throw Error("Backup contents differ");
    },
  };
  for (const kind of ["app", "market"] as const) {
    const local = await stage(
      verify,
      kind,
      join(dir, kind === "app" ? "app.sqlite" : "market.duckdb"),
      m[kind],
    );
    if (local.bytes !== m[kind].bytes) throw Error("Truncated backup");
  }
  const keep = "gc_" + id;
  const guard = "EXISTS (SELECT 1 FROM live WHERE id=1 AND revision='" + id + "')";
  const pages = [...new Set(m.app.hashes)];
  const lines = ["CREATE TABLE IF NOT EXISTS " + keep + "(hash TEXT PRIMARY KEY);"];
  for (let i = 0; i < pages.length; i += 500)
    lines.push(
      "INSERT OR IGNORE INTO " +
        keep +
        " VALUES " +
        pages
          .slice(i, i + 500)
          .map((h) => "('" + h + "')")
          .join(",") +
        ";",
    );
  lines.push(
    "DELETE FROM app_blocks WHERE " +
      guard +
      " AND (SELECT count(*) FROM " +
      keep +
      " JOIN app_blocks USING(hash))=" +
      pages.length +
      " AND hash NOT IN (SELECT hash FROM " +
      keep +
      ");",
    "DELETE FROM releases WHERE " + guard + " AND revision<>'" + id + "';",
    "DROP TABLE " + keep + ";",
  );
  await writeFile(file, lines.join("\n"), { flag: "wx" });
}
try {
  if (op === "gc-plan") await gcPlan(source, target);
  else if (op === "publish") await publish(source, target);
  else {
    await mkdir(target, { mode: 0o700 });
    if (op === "pack") {
      const stamp = () =>
        ["app.sqlite", "market.duckdb"]
          .map((n) => {
            const stat = statSync(join(source, n));
            return [stat.ino, stat.size, stat.mtimeMs].join("/");
          })
          .join(",");
      const before = stamp();
      await inspect(source, true);
      const store = folder(target);
      const app = await stage(store, "app", join(source, "app.sqlite"));
      const market = await stage(store, "market", join(source, "market.duckdb"));
      const id = await saveManifest(store, { format: 1, parent: null, app, market });
      if (stamp() !== before) throw Error("Source changed during transfer");
      checkFiles(source);
      await writeFile(join(target, "revision"), id);
      console.log({ revision: id, app: app.bytes, market: market.bytes });
    } else if (op === "restore") {
      await restore(
        folder(source),
        (await readFile(join(source, "revision"), "utf8")).trim(),
        target,
      );
      await inspect(target, true);
    } else await pull(source, target);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
