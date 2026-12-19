import express, { type Express } from "express";
import compression from "compression";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import helmet from "helmet";
import path from "path";
import { existsSync, readFileSync } from "fs";
import router from "./routes";
import seoRouter, {
  getSeoPublicPage,
  renderSeoDocument,
  SEO_CANONICAL_ORIGIN,
} from "./routes/seo";
import { logger } from "./lib/logger";
import { getPublicErrorMessage } from "./lib/http-errors";
import { validateApiInputShape } from "./middlewares/request-shape";
import { attachUser } from "./lib/auth";
import { getAppUrl } from "./lib/app-url";
import { db } from "@workspace/db";
import { countriesTable } from "@workspace/db";
import { eq, and, notInArray } from "drizzle-orm";
import { globalRateLimit, checkUserBlocked, checkMaintenanceMode, checkIpBlacklist } from "./middlewares/security";
import { isMaintenanceMode } from "./lib/settings";
import { MAINTENANCE_HTML } from "./lib/maintenance-html";

const app: Express = express();

/* ── Explicitly disable X-Powered-By before any middleware runs ──
 * Belt-and-suspenders: helmet also removes it, but being explicit
 * ensures it's gone even if helmet config changes in the future.  */
app.disable("x-powered-by");

/* API responses are not search results. Keep the crawler directive on every
 * API response, including errors, without blocking Google from seeing it. */
app.use("/api", (_req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});

/* ── Strip Server header (set by node-http/Express internals) ── */
app.use((_req, res, next) => {
  res.removeHeader("Server");
  next();
});

/* ── Trust reverse proxy (Plesk / nginx / Cloudflare) ──
 * Allows Express to correctly read X-Forwarded-Proto and X-Forwarded-For
 * headers set by the upstream proxy, so req.protocol returns "https"
 * and req.ip returns the real client IP instead of the proxy IP.       */
app.set("trust proxy", 1);

/* ── Response compression (gzip/br) ───────────────────────────────────── */
app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    return compression.filter(req, res);
  },
}));

/* ── CORS — explicit allowlist + env-var overrides ────────────────────────
 * Allowed origins (in priority order):
 *   1. APP_URL env var (set this on your host to your public domain)
 *   2. CORS_ORIGINS env var — comma-separated list of extra origins
 *   3. REPLIT_DEV_DOMAIN / REPLIT_DOMAINS — auto-injected by Replit
 *   4. getAppUrl() fallback (https://simix.site by default)
 *   5. localhost variants for local dev                                   */
const buildAllowedOrigins = (): Set<string> => {
  const origins = new Set<string>();

  /* Primary domain from APP_URL or built-in fallback — add www + non-www + http + https */
  const appUrl = getAppUrl();
  if (appUrl) {
    const cleaned = appUrl.replace(/\/$/, "");
    origins.add(cleaned);
    try {
      const u = new URL(cleaned);
      const bare = u.hostname.replace(/^www\./, "");
      for (const scheme of ["http", "https"]) {
        origins.add(`${scheme}://${bare}`);
        origins.add(`${scheme}://www.${bare}`);
      }
    } catch { /* ignore */ }
  }

  /* Extra origins: CORS_ORIGINS=https://foo.com,https://bar.com */
  if (process.env.CORS_ORIGINS) {
    for (const o of process.env.CORS_ORIGINS.split(",")) {
      const trimmed = o.trim().replace(/\/$/, "");
      if (trimmed) origins.add(trimmed);
    }
  }

  /* Replit-injected domains */
  if (process.env.REPLIT_DEV_DOMAIN) origins.add(`https://${process.env.REPLIT_DEV_DOMAIN}`);
  if (process.env.REPLIT_DOMAINS) {
    for (const d of process.env.REPLIT_DOMAINS.split(",")) {
      const domain = d.trim();
      if (domain) origins.add(`https://${domain}`);
    }
  }

  /* Always allow same-server origin (frontend served from same process) */
  origins.add("http://localhost:5000");
  origins.add("http://localhost:3000");
  origins.add("http://localhost:5173");
  /* Loopback origins for dev tooling (screenshot tools, curl, etc.) — non-production only */
  if (process.env.NODE_ENV !== "production") {
    origins.add("http://127.0.0.1:5000");
    origins.add("http://127.0.0.1:3000");
  }

  logger.info({ origins: [...origins] }, "[cors] Allowed origins");
  return origins;
};

/* Origins are rebuilt on first request; reset cache with _resetCorsCache() */
let _allowedOrigins: Set<string> | null = null;
function getAllowedOrigins(): Set<string> {
  if (!_allowedOrigins) _allowedOrigins = buildAllowedOrigins();
  return _allowedOrigins;
}

app.use(
  cors({
    credentials: true,
    origin: (origin, callback) => {
      /* Allow same-origin requests (no Origin header = server-to-server or curl) */
      if (!origin) return callback(null, true);
      if (getAllowedOrigins().has(origin)) return callback(null, true);
      logger.warn({ origin, allowed: [...getAllowedOrigins()] }, "[cors] Rejected cross-origin request");
      callback(new Error(`CORS: origin not allowed (${origin})`));
    },
  }),
);

/* ── HTTP Security Headers ─────────────────────────────────────────────── */
app.use(
  helmet({
    /* CORP: cross-origin to allow PWA assets fetched from the same server */
    crossOriginResourcePolicy: { policy: "cross-origin" },

    /* COOP: isolates the browsing context to prevent cross-origin window
     * references. "same-origin-allow-popups" is used instead of "same-origin"
     * so Google OAuth popups can communicate back via postMessage.           */
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },

    /* COEP: "unsafe-none" is required because Google Fonts, Cloudflare
     * Turnstile and other third-party resources do not set CORP headers.
     * Enabling "require-corp" would break font loading and Cloudflare widgets.
     * COEP is therefore explicitly opted out here with documentation.        */
    crossOriginEmbedderPolicy: false,

    /* CSP: block XSS.
     * - Scripts: 'unsafe-inline' removed — the PWA bootstrap script is now
     *   served from /pwa-init.js (external), so no inline scripts remain.
     *   All other JS is served as hashed ES modules from /assets/ by Vite.
     * - Styles: 'unsafe-inline' is required by Tailwind v4 (utility classes
     *   are injected at runtime; nonces would require SSR integration).
     * - frame-ancestors: restricted to 'self' in production to prevent
     *   clickjacking from arbitrary third-party sites. Replit preview
     *   domains are added only in non-production environments.              */
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc:     ["'self'"],
        scriptSrc:      ["'self'", "https://challenges.cloudflare.com"],
        scriptSrcElem:  ["'self'", "https://challenges.cloudflare.com"],
        scriptSrcAttr:  ["'none'"],
        styleSrc:       ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        imgSrc:         ["'self'", "data:", "blob:", "https:"],
        connectSrc:     ["'self'", "wss:", "ws:", "https:"],
        fontSrc:        ["'self'", "data:", "https://fonts.gstatic.com"],
        mediaSrc:       ["'self'", "blob:"],
        workerSrc:      ["'self'", "blob:"],
        manifestSrc:    ["'self'"],
        childSrc:       ["'self'", "blob:", "https://challenges.cloudflare.com"],
        frameSrc:       ["'self'", "https://challenges.cloudflare.com"],
        frameAncestors: process.env.NODE_ENV === "production"
          /* Production: only same origin can embed — strict clickjacking protection */
          ? ["'self'"]
          /* Dev/Replit: allow preview iframes from Replit domains */
          : ["'self'", "https://*.replit.dev", "https://*.repl.co", "https://*.replit.app", "https://*.kirk.replit.dev"],
        objectSrc:      ["'none'"],
        baseUri:        ["'self'"],
        formAction:     ["'self'"],
        // upgrade-insecure-requests is intentionally omitted — the app is
        // served via Replit's HTTPS proxy; enabling it breaks HTTP-only
        // preview contexts (e.g. Replit screenshot tool, local dev).
      },
    },

    /* Clickjacking: keep the legacy header as well as CSP frame-ancestors.
     * SAMEORIGIN protects the public site while remaining compatible with
     * same-origin embeds. Replit preview embeds are governed by CSP in
     * development; browsers that support X-Frame-Options will still honor
     * this stricter legacy fallback. */
    frameguard: { action: "sameorigin" },

    /* HSTS: force HTTPS for 1 year, include subdomains, allow preload list */
    hsts: {
      maxAge: 31_536_000,
      includeSubDomains: true,
      preload: true,
    },

    /* Block MIME sniffing attacks */
    noSniff: true,

    /* Referrer policy: send origin only on cross-origin requests */
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },

    /* hidePoweredBy: true by default in helmet — removes X-Powered-By */
    hidePoweredBy: true,
  }),
);

/* ── Permissions-Policy — comprehensive OWASP-aligned feature restriction ──
 * Disables powerful browser APIs that Simix does not use. This prevents
 * malicious scripts (e.g. via XSS) from accessing device sensors, cameras,
 * microphones, or other sensitive platform features.                        */
app.use((_req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    [
      "accelerometer=()",
      "autoplay=()",
      "camera=()",
      "display-capture=()",
      "encrypted-media=()",
      "fullscreen=()",
      "geolocation=()",
      "gyroscope=()",
      "interest-cohort=()",
      "magnetometer=()",
      "microphone=()",
      "midi=()",
      "payment=()",
      "picture-in-picture=()",
      "publickey-credentials-get=()",
      "screen-wake-lock=()",
      "sync-xhr=()",
      "usb=()",
      "xr-spatial-tracking=()",
    ].join(", "),
  );
  next();
});

/* ── PWA & Static asset cache headers ── */
app.use((req, res, next) => {
  const url = req.path;

  if (url === "/sw.js" || url === "/sw.ts") {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Service-Worker-Allowed", "/");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return next();
  }
  if (url === "/manifest.webmanifest" || url === "/manifest.json") {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    return next();
  }
  if (url.startsWith("/assets/")) {
    const isHashed = /\-[a-f0-9]{8,}\.(js|css|woff2?|png|svg|webp)$/.test(url);
    if (isHashed) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else {
      res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    }
    return next();
  }
  if (url.startsWith("/icons/")) {
    res.setHeader("Cache-Control", "public, max-age=2592000");
    return next();
  }
  if (url.startsWith("/screenshots/")) {
    res.setHeader("Cache-Control", "public, max-age=2592000");
    res.setHeader("Content-Type", "image/png");
    return next();
  }
  if (url.startsWith("/downloads/") && url.endsWith(".apk")) {
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", `attachment; filename="simix.apk"`);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return next();
  }
  if (url === "/.well-known/assetlinks.json") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return next();
  }
  next();
});

/* ── Request Logging ── */
app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  }),
);

/* ── Body parsing — capture raw body for webhook signature verification ──
 * Webhook paths need raw bytes for provider signature checks.
 * Regular API routes are capped at 256 KB to prevent request amplification.
 * Webhook routes are capped at 1 MB (gateway payloads are always < 10 KB,
 * but 1 MB gives room without being dangerously large).                   */
const WEBHOOK_PATHS_SET = new Set([
  "/api/wallet/clapay/webhook",
  "/api/wallet/feexpay/webhook",
]);

declare global {
  namespace Express {
    interface Request {
      rawBody?: string;
    }
  }
}

const rawBodyCapture = (req: express.Request, _res: express.Response, buf: Buffer): void => {
  (req as express.Request & { rawBody?: string }).rawBody = buf.toString("utf8");
};

/* Routes that accept base64-encoded images in the JSON body (support chat,
 * banners, site content, etc.) need a higher limit — an image grows by about
 * one third when encoded as base64.                                        */
const LARGE_JSON_PATH_PREFIXES = [
  "/api/support/chat",
  "/api/admin/banners",
  "/api/admin/site-content",
];

const isLargeJsonPath = (path: string): boolean =>
  LARGE_JSON_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));

/* Webhook paths: higher limit, always capture raw body */
app.use((req, res, next) => {
  if (WEBHOOK_PATHS_SET.has(req.path)) {
    express.json({ limit: "1mb", verify: rawBodyCapture })(req, res, next);
  } else {
    next();
  }
});

/* Routes carrying base64 image payloads: 10 MB limit */
app.use((req, res, next) => {
  if (!WEBHOOK_PATHS_SET.has(req.path) && isLargeJsonPath(req.path)) {
    express.json({ limit: "10mb", verify: rawBodyCapture })(req, res, next);
  } else {
    next();
  }
});

/* All other routes: 256 KB limit */
app.use((req, res, next) => {
  if (!WEBHOOK_PATHS_SET.has(req.path) && !isLargeJsonPath(req.path)) {
    express.json({ limit: "256kb", verify: rawBodyCapture })(req, res, next);
  } else {
    next();
  }
});

app.use(express.urlencoded({ extended: true, limit: "64kb" }));
app.use(cookieParser());
app.use("/api", validateApiInputShape);

/* ── SEO: sitemap.xml + robots.txt (always accessible, before maintenance) ── */
app.use(seoRouter);

/* ── Global rate limit (200 req/min per IP) ── */
app.use(globalRateLimit);

/* ── Maintenance mode — returns 503 on all non-admin routes ── */
app.use(checkMaintenanceMode);

/* ── IP Blacklist — block banned IP addresses ── */
app.use(checkIpBlacklist);

/* ── Attach user from session cookie ── */
app.use(attachUser);

/* ── Block suspended users from all routes ── */
app.use(checkUserBlocked);

/* ── Public: registration country picker (no auth required) ──────────────
 * Uses Drizzle ORM (no raw SQL) to prevent any injection surface.
 * Error details are never sent to the client to avoid leaking DB internals. */
const EXCLUDED_REGISTRATION_COUNTRIES = [
  "MA","DZ","TN","EG","LY","MR","SD","FR","GB","BE","US","CA","DE","NL",
  "SE","IT","ES","PT","AU","JP","IN","BR","MX","KZ","RU","UA","CN","KR",
  "TR","SA","AE","QA","KW","IQ","IR","JO","LB","IL","SY","PK","BD","VN",
  "TH","PH","ID","MY","LK","NP","MM","KH","LA","MN","UZ","TJ","KG","TM",
  "AZ","AM","GE","AL","RS","MK","BA","HR","BG","RO","HU","PL","CZ","SK",
  "SI","EE","LV","LT","FI","DK","NO","AT","CH","IE","LU","MC","AD","LI",
  "SM","VA","MT","CY","GR","BY","MD","XK","ME","MO","HK","TW","SG","BN",
  "PW","GU","MH","FM","NR","WS","TO","VU","SB","PG","FJ","CK","NU","TV",
  "KI","NZ","NC","PF","RE",
];

app.get("/api/public/registration-countries", async (_req, res) => {
  try {
    const rows = await db
      .select({
        code: countriesTable.code,
        dialCode: countriesTable.dialCode,
        name: countriesTable.name,
        flag: countriesTable.flag,
      })
      .from(countriesTable)
      .where(
        and(
          eq(countriesTable.enabled, true),
          notInArray(countriesTable.code, EXCLUDED_REGISTRATION_COUNTRIES),
        ),
      )
      .orderBy(countriesTable.sortOrder);

    res.json(
      rows.map((r) => ({
        code: r.code.toLowerCase(),
        dial: r.dialCode,
        label: r.name,
        flag: r.flag,
      })),
    );
  } catch (err) {
    /* Never expose DB error details to the client */
    logger.error({ err }, "[public] registration-countries query failed");
    res.status(500).json({ error: "Impossible de charger les pays." });
  }
});

app.use("/api", router);

/* ── Global JSON error handler ─────────────────────────────────
 * Catches any unhandled error thrown in a route or middleware.
 * Returns JSON instead of Express's default HTML 500 page.    */
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: number; statusCode?: number })?.status
    ?? (err as { status?: number; statusCode?: number })?.statusCode
    ?? 500;
  const message = getPublicErrorMessage(err, status);
  logger.error({ err }, "[app] Unhandled error");
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
});


/* ── Production: serve compiled React frontend + SPA fallback ── */
if (process.env.NODE_ENV !== "development") {
  const currentDir = (globalThis as { __dirname?: string }).__dirname;
  if (currentDir) {
    const publicDir = existsSync(path.join(currentDir, "public"))
      ? path.join(currentDir, "public")
      : path.join(currentDir, "..", "public");
    if (existsSync(publicDir)) {
      app.get("/index.html", (_req, res) => res.redirect(301, `${SEO_CANONICAL_ORIGIN}/`));
      app.use(express.static(publicDir, { index: false }));
      /* SPA fallback — serve maintenance page instead of index.html when active.
       * Admin panel routes (/admin*, /admin-login, /console) are always served
       * normally so the React app can load and MaintenanceGuard can verify the
       * admin session before granting access. */
      app.use(async (req, res) => {
        const normalizedPath = req.path === "/" ? "/" : req.path.replace(/\/+$/, "");
        const page = getSeoPublicPage(normalizedPath);
        if (!page) {
          res.setHeader("X-Robots-Tag", "noindex, nofollow");
        }
        if (page && normalizedPath !== req.path) {
          res.redirect(301, `${normalizedPath}${req.url.slice(req.path.length)}`);
          return;
        }

        const isAdminRoute =
          req.path.startsWith("/admin") ||
          req.path === "/admin-login" ||
          req.path === "/console";
        if (!isAdminRoute && await isMaintenanceMode()) {
          res.setHeader("X-Robots-Tag", "noindex, nofollow");
          res.status(503).send(MAINTENANCE_HTML);
          return;
        }

        const templatePath = path.join(publicDir, "index.html");
        if (!existsSync(templatePath)) {
          res.status(404).type("text/plain").send("Frontend not found");
          return;
        }
        const template = readFileSync(templatePath, "utf-8");
        res.status(200).type("html").send(renderSeoDocument(template, req.path));
      });
    } else {
      logger.warn({ publicDir }, "Frontend public dir not found — static serving disabled");
    }
  }
}

export default app;
