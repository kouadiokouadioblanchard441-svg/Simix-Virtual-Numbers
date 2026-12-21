---
name: Plesk SEO HTML delivery
description: Production static fallbacks can bypass the app server's SEO HTML rendering.
---

For Simix production, direct requests to SEO routes returned the same built Vite shell, including when requested with a Googlebot user agent. The client bundle was current, but the initial HTML had no page title, H1, canonical, or SEO body. The Plesk static fallback was serving files before the app server's SEO renderer handled those paths.

**Why:** a correct server-side SEO handler and a successful build do not prove that production requests reach that handler; Plesk's static routing can intercept them first.

**How to apply:** After every SEO deploy, inspect the raw production HTML for each allowlisted URL. If the static fallback remains in front, publish pre-rendered HTML for those routes and keep an explicit noindex shell for other SPA routes. Replit preview and source-level tests do not verify the Plesk response.
