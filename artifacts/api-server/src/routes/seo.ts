import { Router } from "express";
import { readFileSync, existsSync } from "fs";
import path from "path";
import publicPages from "./seo-public-pages.json";

const router = Router();
export const SEO_CANONICAL_ORIGIN = "https://www.simix.site";
const OG_IMAGE = `${SEO_CANONICAL_ORIGIN}/opengraph.jpg`;
const FAVICON = `${SEO_CANONICAL_ORIGIN}/favicon.svg`;
const LOGO = `${SEO_CANONICAL_ORIGIN}/logo.svg`;
const FACEBOOK_PAGE = "https://www.facebook.com/profile.php?id=61590144794438";

export interface SeoPublicPage {
  path: string;
  title: string;
  description: string;
  heading: string;
  summary: string;
  sections: Array<{ title: string; text: string }>;
  faqs?: Array<{ question: string; answer: string }>;
  links: Array<{ label: string; href: string }>;
}

const SEO_PUBLIC_PAGES = publicPages as SeoPublicPage[];
const PAGE_BY_PATH = new Map(SEO_PUBLIC_PAGES.map((page) => [page.path, page]));
const NON_INDEXABLE_ROOTS = new Set([
  "admin", "console", "admin-login", "toast-demo", "api",
  "dashboard", "profile", "wallet", "history", "numbers", "services",
  "countries", "notifications", "pin", "verify-email", "reset-password",
  "splash", "bienvenue", "crypto-history",
]);

if (PAGE_BY_PATH.size !== SEO_PUBLIC_PAGES.length) {
  throw new Error("Duplicate route in the public SEO allowlist.");
}
for (const page of SEO_PUBLIC_PAGES) {
  const rootSegment = page.path.startsWith("/") ? page.path.slice(1).split("/")[0].toLowerCase() : "";
  if (!page.path.startsWith("/") || page.path.startsWith("//") || /[?#]/.test(page.path) || NON_INDEXABLE_ROOTS.has(rootSegment)) {
    throw new Error(`Non-public route in the SEO allowlist: ${page.path}`);
  }
}

export function getSeoPublicPage(requestPath: string): SeoPublicPage | undefined {
  return PAGE_BY_PATH.get(requestPath);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function schemasFor(page: SeoPublicPage): unknown[] {
  const organization = {
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": `${SEO_CANONICAL_ORIGIN}/#organization`,
    name: "SIMIX",
    url: `${SEO_CANONICAL_ORIGIN}/`,
    logo: LOGO,
    sameAs: [FACEBOOK_PAGE],
  };
  const website = {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "@id": `${SEO_CANONICAL_ORIGIN}/#website`,
    name: "SIMIX",
    url: `${SEO_CANONICAL_ORIGIN}/`,
    publisher: { "@id": `${SEO_CANONICAL_ORIGIN}/#organization` },
  };

  if (page.path === "/") {
    const schemas: unknown[] = [
      organization,
      website,
      {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        "@id": `${SEO_CANONICAL_ORIGIN}/#application`,
        name: "Simix",
        applicationCategory: "BusinessApplication",
        operatingSystem: "Web",
        url: `${SEO_CANONICAL_ORIGIN}/`,
        description: page.description,
        offers: {
          "@type": "Offer",
          priceCurrency: "XOF",
          availability: "https://schema.org/InStock",
          url: `${SEO_CANONICAL_ORIGIN}/register`,
        },
      },
    ];
    if (page.faqs?.length) {
      schemas.push({
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: page.faqs.map(({ question, answer }) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      });
    }
    return schemas;
  }

  if (page.faqs?.length) {
    return [
      organization,
      website,
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: page.faqs.map(({ question, answer }) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      },
    ];
  }

  if (!page.path.startsWith("/legal/")) return [organization, website];

  return [
    organization,
    website,
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Accueil",
          item: `${SEO_CANONICAL_ORIGIN}/`,
        },
        {
          "@type": "ListItem",
          position: 2,
          name: page.heading,
          item: `${SEO_CANONICAL_ORIGIN}${page.path}`,
        },
      ],
    },
  ];
}

function renderSeoHead(page: SeoPublicPage): string {
  const canonical = `${SEO_CANONICAL_ORIGIN}${page.path}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const jsonLd = schemasFor(page)
    .map((schema) => `<script type="application/ld+json" data-rh="true">${JSON.stringify(schema).replace(/</g, "\\u003c")}</script>`)
    .join("\n    ");

  return [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    '<meta name="robots" content="index,follow" />',
    `<link rel="canonical" href="${canonical}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:url" content="${canonical}" />`,
    '<meta property="og:type" content="website" />',
    '<meta property="og:site_name" content="SIMIX" />',
    `<meta property="og:image" content="${OG_IMAGE}" />`,
    '<meta property="og:image:width" content="1280" />',
    '<meta property="og:image:height" content="720" />',
    '<meta property="og:image:alt" content="SIMIX — numéros virtuels et SMS de vérification" />',
    '<meta property="og:locale" content="fr_FR" />',
    '<meta name="twitter:card" content="summary_large_image" />',
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${description}" />`,
    `<meta name="twitter:image" content="${OG_IMAGE}" />`,
    `<link rel="icon" type="image/svg+xml" href="${FAVICON}" />`,
    jsonLd,
  ].join("\n    ");
}

function renderSeoSnapshot(page: SeoPublicPage): string {
  const sections = page.sections
    .map(({ title, text }) => `<section class="mt-8"><h2 class="text-xl font-semibold">${escapeHtml(title)}</h2><p class="mt-2 leading-7 text-zinc-300">${escapeHtml(text)}</p></section>`)
    .join("");
  const faqs = page.faqs?.length
    ? `<section class="mt-10" aria-labelledby="seo-faq-heading"><h2 id="seo-faq-heading" class="text-2xl font-semibold">Questions fréquentes</h2>${page.faqs
      .map(({ question, answer }) => `<article class="mt-5"><h3 class="text-lg font-medium">${escapeHtml(question)}</h3><p class="mt-2 leading-7 text-zinc-300">${escapeHtml(answer)}</p></article>`)
      .join("")}</section>`
    : "";
  const links = page.links
    .map(({ label, href }) => `<a class="underline underline-offset-4 text-violet-300 hover:text-violet-200" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`)
    .join('<span aria-hidden="true" class="text-zinc-600"> · </span>');

  return `<main class="mx-auto min-h-screen w-full max-w-4xl px-5 py-10 text-white sm:px-8">
    <a class="font-bold tracking-wide text-violet-300" href="/">SIMIX</a>
    <article class="mt-10">
      <h1 class="text-3xl font-bold tracking-tight sm:text-4xl">${escapeHtml(page.heading)}</h1>
      <p class="mt-5 max-w-3xl text-lg leading-8 text-zinc-300">${escapeHtml(page.summary)}</p>
      ${sections}
      ${faqs}
    </article>
    <nav aria-label="Navigation publique" class="mt-12 border-t border-zinc-800 pt-6 text-sm">
      ${links}
      <p class="mt-6"><a class="inline-flex rounded-lg bg-violet-700 px-5 py-3 font-semibold text-white" href="/register">Créer un compte Simix</a></p>
    </nav>
  </main>`;
}

export function renderSeoDocument(template: string, requestPath: string): string {
  const page = getSeoPublicPage(requestPath);
  const head = page
    ? renderSeoHead(page)
    : '<title>SIMIX — espace sécurisé</title><meta name="robots" content="noindex,nofollow" />';
  const body = page ? renderSeoSnapshot(page) : "";
  return template
    .replace(/<!--\s*SEO_HEAD\s*-->|<meta\s+name=["']simix-seo-head-slot["']\s*\/?>/i, head)
    .replace(/<!--\s*SEO_BODY\s*-->|<div\s+data-simix-seo-body-slot><\/div>/i, body);
}

export function buildSitemapXml(): string {
  const urls = SEO_PUBLIC_PAGES
    .map(({ path: pagePath }) => `  <url><loc>${SEO_CANONICAL_ORIGIN}${pagePath}</loc></url>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function buildRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    "",
    `Sitemap: ${SEO_CANONICAL_ORIGIN}/sitemap.xml`,
  ].join("\n");
}

/* ── GET /manifest.webmanifest — correct MIME type for PWA ──────────────
 * Express static middleware may serve .webmanifest as application/octet-stream
 * on servers whose mime DB doesn't know the extension.
 * This explicit route always returns application/manifest+json so Chrome
 * recognises the manifest and shows the PWA install prompt.              */
router.get("/manifest.webmanifest", (req, res) => {
  const currentDir = (globalThis as { __dirname?: string }).__dirname ?? __dirname;
  /* Mirror the same two-step publicDir resolution used in app.ts so the
   * manifest is found whether the server runs from dist/ or from the root. */
  const publicDir = existsSync(path.join(currentDir, "public"))
    ? path.join(currentDir, "public")
    : path.join(currentDir, "..", "public");
  const manifestPath = path.join(publicDir, "manifest.webmanifest");
  const fallback     = path.join(publicDir, "manifest.json");

  const filePath = existsSync(manifestPath) ? manifestPath : existsSync(fallback) ? fallback : null;

  if (!filePath) {
    res.status(404).send("manifest not found");
    return;
  }

  try {
    const content = readFileSync(filePath, "utf-8");
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
    res.status(200).send(content);
  } catch {
    res.status(500).send("error reading manifest");
  }
});

/* GET /sitemap.xml */
router.get("/sitemap.xml", (_req, res) => {
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
  res.status(200).send(buildSitemapXml());
});

/* GET /robots.txt */
router.get("/robots.txt", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.status(200).send(buildRobotsTxt());
});

/* Friendly aliases redirect to the existing French legal routes. */
router.get("/legal/privacy", (_req, res) => res.redirect(301, "/legal/politique-confidentialite"));
router.get("/legal/terms", (_req, res) => res.redirect(301, "/legal/cgu"));

export default router;
