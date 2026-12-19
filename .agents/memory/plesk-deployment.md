---
name: Plesk deployment architecture
description: How this project (Simix) deploys to Plesk hosting outside Replit — entry points, static serving, and graceful degradation of Replit-only features.
---

## Entry point
- `package.json` "start" script runs `node startup.js`, NOT directly `node dist/index.cjs`.
- `startup.js` is runtime-only: it checks required env vars and prebuilt artifacts, then requires `dist/index.cjs`. It never installs dependencies or compiles code; missing artifacts produce a diagnostic page instead of a repeated build loop.
- `server.js` (`require('./dist/index.cjs')`) and `ecosystem.config.js` (pm2) are alternate/legacy entry points — `startup.js` is the one wired to `npm start`.

**Why:** Plesk had repeated Passenger restarts after runtime dependency installation and compilation failed. Build outputs must be generated once in the deployment build step, not rebuilt from the runtime entry point.

## Plesk auto-build and pnpm workspaces
- Plesk Auto-configure can invoke the root `npm run build` without installing workspace-local build dependencies. Before compiling, npm-triggered builds must bootstrap the pinned pnpm workspace with Corepack and include dev dependencies; plain root `npm install` leaves packages such as `esbuild` unavailable.
- The Plesk deployment build must run `npm run build`; its `prebuild` uses `scripts/ensure-pnpm-build-deps.cjs` to install the pinned pnpm workspace and dev dependencies through Corepack, with an npm-exec fallback if Corepack is missing.
- Passenger startup must not invoke pnpm or compile the app. It only checks the generated API bundle and root `public/` outputs before launching.
- Vite 7 requires Node.js 20.19+ or 22.12+; Node 22.18+ is the preferred Plesk runtime. Keep `@babel/core` below 8 because Rollup's Babel plugin requires Babel 7.
- Verify the Node version printed by the build process itself; the version shown in Plesk's application settings may not match the runtime executing `npm run build`.

**Why:** Plesk's auto-build failed importing `esbuild`, the Passenger startup path returned 503 when direct `pnpm` was absent, and Node 21.7.3 failed Vite/Rollup with `ERR_REQUIRE_ESM`. The workspace override allowed Babel 8 even though `@rollup/plugin-babel` requires Babel 7. A Plesk settings response reported Node 26.15.1 while the actual build log printed Node 21.7.3 and continued past the repository's current version guard, indicating the build was using stale or different project/runtime files.

**How to apply:** Keep dependency installation and compilation in the deployment build step; verify `NODE_ENV=production npm run build`, the effective `node -v` in that environment, and `startup.js` only validating outputs and launching. If the build resolves Babel 8 or skips the current Node 21 guard, confirm Plesk pulled the current `pnpm-workspace.yaml`, `pnpm-lock.yaml`, and startup/build scripts.

## Secrets source of truth
- Production credentials must be configured in Plesk's Node.js environment settings, not as literal values in source files or `.replit`. Keep code and PM2 configuration limited to reading/pass-through of environment variables.
- Startup requires `DATABASE_URL` (or `SUPABASE_DATABASE_URL`), `SESSION_SECRET`, `ADMIN_JWT_SECRET`, and `ENCRYPTION_KEY`; configure provider-specific credentials there for whichever integrations are enabled.
- Payment provider credentials must come from Plesk environment variables; do not resolve credentials from admin settings or gateway database records.

**Why:** The user asked that production secrets live in the real Plesk environment, not in code.

**How to apply:** Never paste secret values into the repository or chat. If a value was committed in the past, treat it as exposed and rotate it after moving it to Plesk.

## Static frontend serving
- Vite outDir is configured to the **root-level `public/`** directory (not `dist/public`). `DEPLOY.md`'s "Document Root: dist/public" is stale/incorrect — the actual runtime (`app.ts`) resolves `publicDir` with a dual fallback (`currentDir/public` → `currentDir/../public`) and finds root `public/` correctly regardless of cwd.
- Plesk/nginx can serve the public HTML before the Node/Express middleware. After changing HTTP security headers, verify the actual `https://www.simix.site/` response; if Express headers are absent, deploy the new bundle and configure equivalent `add_header ... always` directives in Plesk nginx.

**Why:** Local Express responses can be fully protected while the public Plesk response still exposes only nginx/Plesk headers, so code-level validation alone is insufficient.

**How to apply:** Check the final response after redirects on both apex and `www`. Confirm HSTS, CSP, X-Frame-Options, nosniff, Referrer-Policy, and Permissions-Policy at the public edge.

## Replit-only features degrade gracefully
- `lib/objectStorage.ts` depends on the Replit sidecar (`127.0.0.1:1106`) for GCS-backed uploads — this will fail outside Replit. `routes/storage.ts` already has a working fallback: `POST /storage/uploads/request-url` returns 503 with `fallback: "/api/storage/uploads/direct"`, and the frontend (`image-upload-button.tsx`) already calls that direct-upload endpoint. So file uploads keep working on Plesk via local disk (`UPLOAD_DIR` env var), just without GCS.
- `REPLIT_DEV_DOMAIN` / `REPLIT_DOMAINS` appear in `google-auth.ts`, `crypto-wallet.ts`, `admin.ts`, `app.ts` CORS/CSP — all are dev-only fallbacks behind an explicit-env-var-wins check (`GOOGLE_REDIRECT_URI`, `APP_URL`, `nowpayments_webhook_url` setting). Not a blocker in production as long as those are set.
- Database, sessions, and the multi-provider email router (see email-router-infra.md) have zero Replit-specific dependencies — fully portable as-is.

## Email credentials and workers
- Production email credentials may live only in Plesk environment variables. The Plesk process must bootstrap a missing or undecryptable Resend database credential from `RESEND_API_KEY` before electing the worker leader.
- Replit deliberately does not start email workers when `REPL_ID` or `REPLIT_DEV_DOMAIN` is present, even when it shares the production Supabase database.

**Why:** A provider row can remain active while its encrypted key is absent; campaigns then enter the persistent queue but every attempt fails locally with `apiKey manquante`. Running Replit workers would risk duplicate real emails alongside Plesk.

**How to apply:** After deploying email bootstrap or worker changes, restart the Plesk Node.js application. Confirm the bootstrap log, then let the elected Plesk worker process eligible pending campaign messages; do not enable Replit workers as a workaround.
