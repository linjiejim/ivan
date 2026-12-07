import { execFileSync } from "node:child_process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// 开发时前端跑在 5173，接口转发到 server（默认 18905）
const serverPort = process.env.PORT ?? "18905";

/**
 * 这次构建来自哪个提交。服务器上是 git 克隆、部署时现场构建，没有 GITHUB_SHA，所以直接问 git。
 * 取不到（没装 git、不是克隆下来的代码）就是 null：照常构建，只是不带新版本提示。
 */
function buildCommit(): string | null {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

const commit = buildCommit();

/**
 * 构建产物里放一份 /version.json（{ "commit": … }），和包里的 __APP_COMMIT__ 是同一个值。
 * 已经打开的页面拿它和自己比，不一样就提示刷新（components/new-version.tsx）；server 托管时不缓存它。
 */
function versionFile(): Plugin {
  return {
    name: "ivan-version-file",
    apply: "build",
    buildStart() {
      if (!commit) this.warn("取不到提交号（没有 git？），这次构建不带新版本提示");
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ commit })}\n`,
      });
    },
  };
}

/**
 * Cloudflare Web Analytics。CF_WEB_ANALYTICS（"域名=token"，多个用逗号连）是只有部署构建才读的仓库变量，
 * 所以 fork、本地构建和 PR 检查都不带 beacon。token 本来就印在每个页面里，是公开的：用变量，不用 secret。
 * beacon 只在这个域名及其子域名上加载；格式不对就让构建失败。
 */
function cfWebAnalytics(spec = process.env.CF_WEB_ANALYTICS?.trim()): Plugin {
  const sites: Record<string, string> = {};
  for (const entry of spec ? spec.split(",") : []) {
    const [domain = "", token = ""] = entry.trim().split("=");
    if (!/^[a-z0-9.-]+$/.test(domain) || !/^[0-9a-f]{32}$/.test(token))
      throw new Error(`CF_WEB_ANALYTICS: bad entry "${entry}"`);
    sites[domain] = token;
  }
  const loader = `(function(m,h){for(var d in m)if(h===d||h.endsWith("."+d)){var s=document.createElement("script");s.defer=true;s.src="https://static.cloudflareinsights.com/beacon.min.js";s.setAttribute("data-cf-beacon",JSON.stringify({token:m[d]}));document.head.appendChild(s);return}})(${JSON.stringify(sites)},location.hostname)`;
  return {
    name: "cf-web-analytics",
    apply: "build",
    transformIndexHtml: () =>
      Object.keys(sites).length ? [{ tag: "script", children: loader, injectTo: "head" }] : [],
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), versionFile(), cfWebAnalytics()],
  define: { __APP_COMMIT__: JSON.stringify(commit) },
  server: {
    port: 5173,
    proxy: { "/api": { target: `http://localhost:${serverPort}`, changeOrigin: false } },
  },
  build: { outDir: "dist", chunkSizeWarningLimit: 1500 },
});
