"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const pagesPath = path.join(root, "artifacts/api-server/src/routes/seo-public-pages.json");
const sitemapPath = path.join(root, "artifacts/simix/public/sitemap.xml");
const robotsPath = path.join(root, "artifacts/simix/public/robots.txt");
const canonicalOrigin = "https://www.simix.site";
const pages = JSON.parse(fs.readFileSync(pagesPath, "utf8"));
const nonIndexableRoots = new Set([
  "admin", "console", "admin-login", "toast-demo", "api",
  "dashboard", "profile", "wallet", "history", "numbers", "services",
  "countries", "notifications", "pin", "verify-email", "reset-password",
  "splash", "bienvenue", "crypto-history",
]);

if (!Array.isArray(pages) || pages.length === 0) {
  throw new Error("SEO public route list must be a non-empty array.");
}

const seen = new Set();
for (const page of pages) {
  if (typeof page.path !== "string" || !page.path.startsWith("/") || page.path.startsWith("//")) {
    throw new Error(`Invalid public SEO path: ${String(page.path)}`);
  }
  if (seen.has(page.path)) throw new Error(`Duplicate public SEO path: ${page.path}`);
  const rootSegment = page.path.slice(1).split("/")[0].toLowerCase();
  if (nonIndexableRoots.has(rootSegment)) {
    throw new Error(`Private or administrative path cannot be included in sitemap: ${page.path}`);
  }
  seen.add(page.path);
}

const xmlEscape = (value) => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&apos;");

const locations = pages
  .map(({ path: pagePath }) => `  <url><loc>${xmlEscape(`${canonicalOrigin}${pagePath}`)}</loc></url>`)
  .join("\n");
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locations}\n</urlset>\n`;

fs.mkdirSync(path.dirname(sitemapPath), { recursive: true });
fs.writeFileSync(sitemapPath, sitemap, "utf8");
const robots = `User-agent: *\nAllow: /\n\nSitemap: ${canonicalOrigin}/sitemap.xml\n`;
fs.writeFileSync(robotsPath, robots, "utf8");
console.log(`Generated sitemap with ${pages.length} public pages and robots.txt.`);
