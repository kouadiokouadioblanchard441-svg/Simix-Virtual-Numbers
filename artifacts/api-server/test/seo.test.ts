import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildRobotsTxt,
  buildSitemapXml,
  getSeoPublicPage,
  renderSeoDocument,
} from "../src/routes/seo";

test("sitemap contains each canonical public route once and no private routes", () => {
  const xml = buildSitemapXml();
  const locations = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  const publicPaths = ["/", "/register", "/login", "/forgot-password", "/legal/cgu", "/legal/politique-confidentialite", "/legal/mentions-legales", "/legal/cookies"];

  assert.equal(new Set(locations).size, locations.length);
  assert.deepEqual(
    locations,
    publicPaths.map((pagePath) => `https://www.simix.site${pagePath}`),
  );
  assert.doesNotMatch(xml, /\/(admin|console|admin-login|toast-demo|api|dashboard|profile|wallet|history|numbers|services|countries|notifications|pin|verify-email|reset-password|splash|bienvenue|crypto-history)(\/|<)/i);
});

test("every sitemap entry still exists in the frontend public router", () => {
  const source = readFileSync(new URL("../../simix/src/App.tsx", import.meta.url), "utf8");
  const paths = [...buildSitemapXml().matchAll(/https:\/\/www\.simix\.site([^<]+)<\/loc>/g)]
    .map((match) => match[1]);

  for (const pagePath of paths) {
    if (pagePath === "/") {
      assert.match(source, /location === "\/"/);
    } else {
      assert.ok(source.includes(`path="${pagePath}"`), `Missing frontend route: ${pagePath}`);
    }
  }
});

test("robots.txt allows crawling and names the canonical sitemap", () => {
  const robots = buildRobotsTxt();
  assert.match(robots, /^User-agent: \*\nAllow: \/$/m);
  assert.match(robots, /Sitemap: https:\/\/www\.simix\.site\/sitemap\.xml/);
  assert.doesNotMatch(robots, /^Disallow:/m);
});

test("public page HTML includes unique metadata, structured data and crawlable content", () => {
  const page = getSeoPublicPage("/");
  assert.ok(page);
  const html = renderSeoDocument(
    '<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>',
    "/",
  );

  assert.match(html, /<title>Numéros virtuels et SMS de vérification en Afrique \| SIMIX<\/title>/);
  assert.match(html, /<meta name="robots" content="index,follow"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.simix\.site\/"/);
  assert.match(html, /property="og:image"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /"@type":"Organization"/);
  assert.match(html, /"@type":"WebSite"/);
  assert.match(html, /<main[^>]*>[\s\S]*<h1[^>]*>Recevez vos codes SMS avec un numéro virtuel<\/h1>/);
  assert.match(html, /href="\/legal\/privacy"/);
});

test("legal pages include breadcrumb schema and private routes receive noindex HTML", () => {
  const legalHtml = renderSeoDocument(
    '<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>',
    "/legal/cgu",
  );
  assert.match(legalHtml, /"@type":"BreadcrumbList"/);

  for (const privatePath of [
    "/admin", "/admin/secure-login", "/console", "/admin-login", "/toast-demo", "/api/users",
    "/dashboard", "/profile", "/wallet", "/history", "/numbers", "/services", "/countries",
    "/notifications", "/pin", "/verify-email", "/reset-password", "/splash", "/bienvenue",
    "/crypto-history",
  ]) {
    assert.equal(getSeoPublicPage(privatePath), undefined);
    const privateHtml = renderSeoDocument(
      '<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>',
      privatePath,
    );
    assert.match(privateHtml, /<meta name="robots" content="noindex,nofollow" \/>/);
    assert.doesNotMatch(privateHtml, /rel="canonical"/);
  }
});
