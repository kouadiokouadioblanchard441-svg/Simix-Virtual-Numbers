import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  const publicPaths = [
    "/",
    "/numero-virtuel-whatsapp",
    "/numero-virtuel-telegram",
    "/numero-virtuel-cote-divoire",
    "/numero-virtuel-senegal",
    "/faq",
    "/register",
    "/login",
    "/forgot-password",
    "/legal/cgu",
    "/legal/politique-confidentialite",
    "/legal/mentions-legales",
    "/legal/cookies",
  ];

  assert.equal(new Set(locations).size, locations.length);
  assert.deepEqual(
    locations,
    publicPaths.map((pagePath) => `https://www.simix.site${pagePath}`),
  );
  assert.doesNotMatch(xml, /\/(admin|console|admin-login|toast-demo|api|dashboard|profile|wallet|history|numbers|services|countries|notifications|pin|verify-email|reset-password|splash|bienvenue|crypto-history)(\/|<)/i);
});

test("every sitemap entry still exists in the frontend public router", () => {
  const source = readFileSync(new URL("../../simix/src/App.tsx", import.meta.url), "utf8");
  const marketingPageSource = readFileSync(new URL("../../simix/src/pages/seo-public-page.tsx", import.meta.url), "utf8");
  const paths = [...buildSitemapXml().matchAll(/https:\/\/www\.simix\.site([^<]+)<\/loc>/g)]
    .map((match) => match[1]);

  for (const pagePath of paths) {
    if (pagePath === "/") {
      assert.match(source, /location === "\/"/);
    } else if (pagePath.startsWith("/numero-virtuel-") || pagePath === "/faq") {
      assert.ok(marketingPageSource.includes(`"${pagePath}"`), `Missing frontend route: ${pagePath}`);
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

  const publicRobots = readFileSync(new URL("../../simix/public/robots.txt", import.meta.url), "utf8");
  const publicSitemap = readFileSync(new URL("../../simix/public/sitemap.xml", import.meta.url), "utf8");
  assert.equal(publicRobots, robots);
  assert.equal(publicSitemap, buildSitemapXml());
});

test("public page HTML includes unique metadata, structured data and crawlable content", () => {
  const page = getSeoPublicPage("/");
  assert.ok(page);
  const html = renderSeoDocument(
    '<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>',
    "/",
  );

  assert.match(html, /<title>Numéro virtuel pour recevoir un SMS en Afrique \| SIMIX<\/title>/);
  assert.match(html, /<meta name="robots" content="index,follow"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.simix\.site\/"/);
  assert.match(html, /property="og:image"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /"@type":"Organization"/);
  assert.match(html, /"@type":"WebSite"/);
  assert.match(html, /"@type":"SoftwareApplication"/);
  assert.match(html, /"@type":"FAQPage"/);
  assert.match(html, /<main[^>]*>[\s\S]*<h1[^>]*>Recevez vos codes SMS avec un numéro virtuel<\/h1>/);
  assert.match(html, /href="\/legal\/privacy"/);
});

test("SEO landing pages have unique metadata, internal signup links and at least 300 words", () => {
  const expectedPaths = [
    "/numero-virtuel-whatsapp",
    "/numero-virtuel-telegram",
    "/numero-virtuel-cote-divoire",
    "/numero-virtuel-senegal",
    "/faq",
  ];
  const titles = new Set<string>();
  for (const path of expectedPaths) {
    const page = getSeoPublicPage(path);
    assert.ok(page, `Missing SEO page data: ${path}`);
    assert.ok(page.title.length > 0 && page.description.length > 0);
    assert.ok(page.title.length >= 50 && page.title.length <= 65, `${path} title length is outside the SEO target`);
    assert.ok(page.description.length >= 150 && page.description.length <= 160, `${path} description length is outside the SEO target`);
    assert.ok(!titles.has(page.title), `Duplicate SEO title: ${page.title}`);
    titles.add(page.title);
    const content = [
      page.heading,
      page.summary,
      ...page.sections.flatMap(({ title, text }) => [title, text]),
      ...(page.faqs ?? []).flatMap(({ question, answer }) => [question, answer]),
    ].join(" ");
    assert.ok(content.trim().split(/\s+/).length >= 300, `${path} has fewer than 300 words`);
    assert.ok(page.links.some((link) => link.href === "/register"), `${path} has no signup link`);

    const html = renderSeoDocument('<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>', path);
    assert.ok(html.includes(`<link rel="canonical" href="https://www.simix.site${path}"`));
    assert.match(html, /property="og:title"/);
    assert.match(html, /property="og:description"/);
    assert.match(html, /property="og:url"/);
    assert.ok(html.includes("<main") && html.includes("<h1"));
    assert.ok(html.includes('href="/register"'));
  }
  assert.match(
    renderSeoDocument('<head><!-- SEO_HEAD --></head><body><div id="root"><!-- SEO_BODY --></div></body>', "/faq"),
    /"@type":"FAQPage"/,
  );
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

test("production build emits pre-rendered public pages and a noindex SPA fallback", () => {
  const rootHtml = readFileSync(new URL("../../../public/index.html", import.meta.url), "utf8");
  assert.match(rootHtml, /<title>Numéro virtuel pour recevoir un SMS en Afrique \| SIMIX<\/title>/);
  assert.match(rootHtml, /rel="canonical" href="https:\/\/www\.simix\.site\/"/);
  assert.match(rootHtml, /"@type":"SoftwareApplication"/);
  assert.match(rootHtml, /<h1[^>]*>Recevez vos codes SMS avec un numéro virtuel<\/h1>/);
  assert.doesNotMatch(rootHtml, /simix-seo-head-slot|data-simix-seo-body-slot/);

  const sitemapPaths = [...buildSitemapXml().matchAll(/<loc>https:\/\/www\.simix\.site([^<]+)<\/loc>/g)]
    .map((match) => match[1]);
  for (const path of sitemapPaths) {
    const pageHtml = path === "/"
      ? rootHtml
      : readFileSync(new URL(`../../../public/seo-pages${path}.html`, import.meta.url), "utf8");
    assert.ok(pageHtml.includes(`<link rel="canonical" href="https://www.simix.site${path}"`));
    assert.match(pageHtml, /<meta name="robots" content="index,follow"/);
    assert.match(pageHtml, /<h1\b/);
  }

  for (const path of [
    "/numero-virtuel-whatsapp",
    "/numero-virtuel-telegram",
    "/numero-virtuel-cote-divoire",
    "/numero-virtuel-senegal",
    "/faq",
  ]) {
    const pageHtml = readFileSync(
      new URL(`../../../public/seo-pages${path}.html`, import.meta.url),
      "utf8",
    );
    assert.ok(pageHtml.includes(`<link rel="canonical" href="https://www.simix.site${path}"`));
    assert.match(pageHtml, /<h1\b/);
    assert.match(pageHtml, /href="\/register"/);
    assert.doesNotMatch(pageHtml, /simix-seo-head-slot|data-simix-seo-body-slot/);
  }

  const spaShell = readFileSync(new URL("../../../public/spa-shell.html", import.meta.url), "utf8");
  assert.match(spaShell, /<meta name="robots" content="noindex,nofollow" \/>/);
  assert.doesNotMatch(spaShell, /rel="canonical"/);
  assert.doesNotMatch(spaShell, /data-simix-seo-body-slot/);

  const manifest = JSON.parse(readFileSync(new URL("../../../public/manifest.webmanifest", import.meta.url), "utf8")) as {
    icons: Array<{ src: string }>;
  };
  for (const icon of manifest.icons) {
    assert.doesNotThrow(
      () => readFileSync(new URL(`../../../public${icon.src}`, import.meta.url)),
      `Missing PWA icon: ${icon.src}`,
    );
  }

  const htaccess = readFileSync(new URL("../../simix/public/.htaccess", import.meta.url), "utf8");
  assert.match(htaccess, /RewriteRule \^\(.+\)\/\?\$ seo-pages\/\$1\.html \[L\]/);
  assert.match(htaccess, /RewriteRule \^ spa-shell\.html \[L\]/);
  assert.match(htaccess, /Header set X-Robots-Tag "noindex, nofollow"/);
  for (const publicPath of [
    "/numero-virtuel-whatsapp",
    "/numero-virtuel-telegram",
    "/numero-virtuel-cote-divoire",
    "/numero-virtuel-senegal",
    "/faq",
    "/register",
    "/login",
    "/forgot-password",
    "/legal/cgu",
    "/legal/politique-confidentialite",
    "/legal/mentions-legales",
    "/legal/cookies",
  ]) {
    assert.ok(htaccess.includes(publicPath.slice(1)), `Apache route is missing ${publicPath}`);
  }

  const serviceWorker = readFileSync(new URL("../../../public/sw.js", import.meta.url), "utf8");
  const expectedRevision = createHash("md5").update(rootHtml).digest("hex");
  assert.ok(serviceWorker.includes(`{"revision":"${expectedRevision}","url":"index.html"}`));
  const normalizedServiceWorker = serviceWorker.replace(/\\\//g, "/");
  for (const path of [
    "/numero-virtuel-whatsapp",
    "/numero-virtuel-telegram",
    "/numero-virtuel-cote-divoire",
    "/numero-virtuel-senegal",
    "/faq",
    "/register",
    "/login",
    "/forgot-password",
  ]) {
    assert.ok(normalizedServiceWorker.includes(path.slice(1)), `Service worker should request the pre-rendered route: ${path}`);
  }
  assert.match(
    normalizedServiceWorker,
    /legal\/\(\?:cgu\|politique-confidentialite\|mentions-legales\|cookies\|privacy\|terms\)/,
  );
});
