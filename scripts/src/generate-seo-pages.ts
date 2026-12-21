import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import publicPages from "../../artifacts/api-server/src/routes/seo-public-pages.json";
import { renderSeoDocument } from "../../artifacts/api-server/src/routes/seo";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const publicDir = path.join(projectRoot, "public");
const indexPath = path.join(publicDir, "index.html");
const serviceWorkerPath = path.join(publicDir, "sw.js");

const template = readFileSync(indexPath, "utf8");
if (!template.includes('name="simix-seo-head-slot"') || !template.includes("data-simix-seo-body-slot")) {
  throw new Error("Built HTML is missing the SEO head or body insertion point.");
}

const rootHtml = renderSeoDocument(template, "/");
writeFileSync(indexPath, rootHtml, "utf8");

let generatedPageCount = 1;
for (const page of publicPages) {
  if (page.path === "/") continue;
  const relativePath = page.path.replace(/^\/+/, "");
  if (!relativePath || relativePath.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`Unsafe SEO public path: ${page.path}`);
  }

  const outputPath = path.join(publicDir, "seo-pages", `${relativePath}.html`);
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, renderSeoDocument(template, page.path), "utf8");
  generatedPageCount += 1;
}

const spaShellPath = path.join(publicDir, "spa-shell.html");
writeFileSync(spaShellPath, renderSeoDocument(template, "/__simix_spa_shell__"), "utf8");

const indexRevision = createHash("md5").update(rootHtml).digest("hex");
const serviceWorker = readFileSync(serviceWorkerPath, "utf8");
const indexEntryPattern = /\{"revision":"[^"]+","url":"index\.html"\}/;
if (!indexEntryPattern.test(serviceWorker)) {
  throw new Error("Generated service worker has no precache entry for index.html.");
}
writeFileSync(
  serviceWorkerPath,
  serviceWorker.replace(indexEntryPattern, `{"revision":"${indexRevision}","url":"index.html"}`),
  "utf8",
);

console.log(`Generated ${generatedPageCount} pre-rendered public HTML pages and a noindex SPA fallback.`);
