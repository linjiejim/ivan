#!/usr/bin/env node
/**
 * 第一次部署时生成 .env：从 .env.example 拷一份，两个密钥换成随机值，只有自己可读。
 * 已经有 .env 就什么都不动。用法：pnpm init-env
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = `${root}.env`;
if (existsSync(target)) {
  console.log(".env 已经有了，没有改动。");
  process.exit(0);
}
let text = readFileSync(`${root}.env.example`, "utf8");
for (const key of ["BETTER_AUTH_SECRET", "INTERNAL_SECRET"]) {
  const line = new RegExp(`^${key}=.*$`, "m");
  if (!line.test(text)) throw new Error(`.env.example 里没有 ${key}`);
  text = text.replace(line, `${key}=${randomBytes(32).toString("base64url")}`);
}
writeFileSync(target, text, { mode: 0o600, flag: "wx" });
console.log(
  "已生成 .env，两个密钥是随机的。接着填 LLM_API_KEY；放到服务器上还要改 PUBLIC_URL 和 HOST。",
);
