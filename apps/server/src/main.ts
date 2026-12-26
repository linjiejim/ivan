/**
 * ivan-server：对外唯一端口。启动顺序：配置 → 应用库迁移 → 鉴权表迁移 → HTTP。
 */
import { serve } from "@hono/node-server";
import { placeholderSecrets } from "@ivan/core/config";
import { createApp } from "./app.ts";
import { createAuth, migrateAuth } from "./auth.ts";
import { env } from "./env.ts";
import { registerChat } from "./routes/chat.ts";

const { cfg, app: db } = env();
const weak = placeholderSecrets(cfg);
if (weak.length) {
  console.error(
    `${weak.join("、")} 还是示例里的占位值，对外提供服务不安全，先不启动。` +
      `在 .env 里换成随机值（openssl rand -base64 32）再启动。`,
  );
  process.exit(1);
}
const deps = { sqlite: db.sqlite, secret: cfg.authSecret, baseURL: cfg.publicUrl };
await migrateAuth(deps);
const auth = createAuth(deps);
const app = createApp(auth, registerChat);

serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info) => {
  console.log(`ivan-server 已启动：http://localhost:${info.port}（数据目录 ${cfg.dataDir}）`);
});
