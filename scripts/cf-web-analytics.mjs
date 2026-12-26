#!/usr/bin/env node
// Cloudflare Web Analytics for a plain HTML site with no build: copy to scripts/cf-web-analytics.mjs
// and run it in the deploy workflow on the folder about to be uploaded, before
// actions/upload-pages-artifact:
//
//   - run: node scripts/cf-web-analytics.mjs site
//     env:
//       CF_WEB_ANALYTICS: ${{ vars.CF_WEB_ANALYTICS }}
//
// CF_WEB_ANALYTICS ("domain=token", several joined by commas) is a repository variable, so forks
// ship no beacon. The token is public (every page carries it): a variable, not a secret. The beacon
// loads only on that domain or its subdomains. Unset → the files are left alone.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: cf-web-analytics.mjs <dir>");
const spec = process.env.CF_WEB_ANALYTICS?.trim();
const sites = {};
for (const entry of spec ? spec.split(",") : []) {
  const [domain = "", token = ""] = entry.trim().split("=");
  if (!/^[a-z0-9.-]+$/.test(domain) || !/^[0-9a-f]{32}$/.test(token))
    throw new Error(`CF_WEB_ANALYTICS: bad entry "${entry}"`);
  sites[domain] = token;
}
if (!Object.keys(sites).length) process.exit(0);

const loader = `(function(m,h){for(var d in m)if(h===d||h.endsWith("."+d)){var s=document.createElement("script");s.defer=true;s.src="https://static.cloudflareinsights.com/beacon.min.js";s.setAttribute("data-cf-beacon",JSON.stringify({token:m[d]}));document.head.appendChild(s);return}})(${JSON.stringify(sites)},location.hostname)`;
let count = 0;
for (const name of readdirSync(dir, { recursive: true })) {
  if (!name.endsWith(".html")) continue;
  const file = join(dir, name);
  const html = readFileSync(file, "utf8");
  if (html.includes("static.cloudflareinsights.com")) continue;
  if (!html.includes("</head>")) throw new Error(`${file}: no </head>`);
  writeFileSync(file, html.replace("</head>", `<script>${loader}</script></head>`));
  count++;
}
console.log(`cf-web-analytics: ${count} pages`);
