# Simix

Mobile-first French-language fintech web app for buying virtual phone numbers and receiving SMS verification codes, paid via mobile money (Orange / MTN) in FCFA.

## Architecture

Monorepo (pnpm workspaces) with the following workspace pieces:

- `artifacts/simix` — React + Vite frontend (mobile-first, dark + violet theme, French UI). Bound to preview path `/`.
- `artifacts/api-server` — Express 5 + Node API. Implements the OpenAPI contract.
- `lib/api-spec/openapi.yaml` — Single source of truth for all HTTP endpoints.
- `lib/api-zod/src/generated/api.ts` — Zod schemas generated from the OpenAPI spec (used for request/response validation on the server).
- `lib/api-client-react/src/generated/api.ts` — React Query hooks generated from the OpenAPI spec (used by the frontend).
- `lib/db` — Drizzle ORM schema + Postgres client.
- `scripts/src/seed.ts` — Seeds reference data (services, countries, payment methods).

## Domain model

- `users` — fullName, phone (unique), countryCode, passwordHash, balance (in FCFA, integer), verified, status.
- `services` — WhatsApp, Telegram, Facebook, Google, Instagram, Twitter/X, TikTok, Snapchat, Discord, Signal, Apple, Microsoft.
- `countries` — supported virtual-number and deposit countries, including FeexPay's documented direct-pay-in markets (BJ, BF, CI, CG, SN, TG and NG), with dial codes, flags, prices and availability.
- `payment_methods` — Mobile Money (recommended), Carte bancaire, Transfert bancaire, Orange Money, MTN Money and PI SPI when merchant activation is confirmed.
- `virtual_numbers` — Owned by a user, scoped to a service+country, with status (waiting/received/cancelled/expired), price, expiresAt.
- `sms_messages` — SMS messages received on a virtual number.
- `transactions` — recharge / purchase / refund history.
- `sessions` — Server-side session store. The session id is set as an `httpOnly` cookie `simix_session`.

## Auth

- Local auth with `bcryptjs` for password hashing and a server-side session store backed by Postgres.
- `attachUser` middleware reads the `simix_session` cookie and attaches `req.user` if valid.
- `requireAuth` middleware gates protected routes.
- The frontend uses session cookies on same-origin requests — no token getter is registered.

## Mock SMS provider

`artifacts/api-server/src/lib/sms-simulator.ts` schedules a synthetic verification SMS to be inserted 8–20s after a number is requested. In production this is the seam where a real SMS provider would plug in.

## Database

The app connects to the user's own Supabase Postgres via the `SUPABASE_DATABASE_URL` secret (checked before the Replit-managed `DATABASE_URL` in `lib/db/src/index.ts`, `lib/db/drizzle.config.ts`, and `scripts/src/seed.ts`). This is the only database used by the project — the Replit-provisioned Postgres remains bound but is not read by the app.
Production Plesk uses the existing `SUPABASE_DATABASE_URL` connection for application queries and startup migrations; `DATABASE_URL` is its fallback. No separate runtime database variable or role is required. Replit preview keeps using the same Supabase connection and skips migrations.

## Development

```bash
# Install all workspace dependencies
pnpm install --frozen-lockfile

# Start the Replit preview server on port 5000
bash start-replit.sh

# Push schema changes
pnpm --filter @workspace/db run push

# Seed reference data + demo user
pnpm --filter @workspace/scripts run seed

# Regenerate API client + Zod schemas after editing openapi.yaml
pnpm --filter @workspace/api-spec run codegen
```

Workflows are managed by Replit and serve the artifacts on a single shared proxy.

## Production Plesk

- Simix production runs on `https://simix.site` from the Plesk server.
- SEO canonicals use `https://www.simix.site` because the live non-www host redirects to `www`. Keep one canonical host across page metadata, sitemap and robots.txt.
- Keep indexable routes in `artifacts/api-server/src/routes/seo-public-pages.json`; the runtime sitemap and generated public sitemap must use this explicit allowlist, never enumerate arbitrary frontend routes.
- `robots.txt` allows crawling. Mark private/admin/API responses with `X-Robots-Tag` and private HTML with a `noindex,nofollow` meta tag instead of blocking those paths.
- Google retired the sitemap ping endpoint; do not add a startup request to `google.com/ping`. Publish the sitemap through robots.txt and submit it in Search Console.
- Production changes must be validated with the complete root build: `pnpm run build`; Plesk runs the same build as `npm run build`, whose `prebuild` bootstraps pinned pnpm through Corepack (with an npm-exec fallback) and includes build dependencies. Plesk should use Node.js 22.18+; Node 20.19+ is a supported fallback, while Node 21.x is rejected. Keep `@babel/core` on 7.x to match Rollup's Babel plugin peer range.
- Plesk builds `dist/` and the frontend into root `public/` during deployment. `startup.js` is runtime-only: it verifies `dist/index.cjs` and `public/index.html`, then starts the server; it never installs dependencies or recompiles during Passenger restarts.
- The shared Supabase `email_providers` table is the source of truth for email credentials, activation, and priority. Plesk environment provider keys are bootstrap-only and must not overwrite database credentials.
- Every environment that shares this database must use the same dedicated `ENCRYPTION_KEY`; never rely on an environment-specific `SESSION_SECRET` for provider encryption.

## Amoin email agent

- Amoin is an autonomous outbound email agent, not a chatbot. Groq drafts campaign and payment-follow-up emails; the production worker schedules and sends through the email provider system.
- Amoin has an independent Groq token and model configured in Admin → Email Campaigns; encrypt its token in `system_settings` with the shared `ENCRYPTION_KEY`, and never reuse SIMIA's AI settings. It sends only through the central email provider manager.
- Each Amoin email introduces her as “responsable des ressources humaines chez Simix”; keep the French tone professional.
- The autonomous worker runs only in the elected Plesk production process; Replit preview must never start its background sender.
- Keep the agent disabled by default. Admin → Email Campaigns controls deposit follow-ups, the pending-payment delay, the monthly campaign topic, and the daily recipient limit.
- The explicit Amoin activation button saves immediately. Disabling Amoin pauses new work and Amoin-specific retries; queued monthly recipients remain pending and resume after reactivation. An email already handed to a provider cannot be recalled.
- Amoin monthly promotions may send at any hour (24/7), as explicitly selected by the user. The worker polls every five minutes; no local-time quiet window or AI-picked send slot should be added without a new decision.
- Each user should receive no more than one Amoin monthly promotion per UTC calendar month. Reconcile campaign recipients as new users join during the campaign month, preserve oldest-campaign-first order, and keep the daily recipient limit strict. Show the calculated capacity shortfall rather than silently exceeding the limit. Never send marketing messages to unsubscribed, blocked, or invalid-email accounts.
- The Node server calls Groq directly for Amoin copywriting; Plesk does not need Python or an Amoin-specific executable. Never log prompts, keys, recipient data, or provider response bodies.
- Payment follow-ups are idempotent per deposit and re-check the transaction immediately before sending. A pending payment over the configured delay must not be described as failed.
- Monthly campaigns use the existing email queue and campaign logs, obey the daily recipient limit, resume on later UTC days, and include a signed unsubscribe link.
- The admin Amoin test sends one clearly labelled campaign-style email only to the explicitly entered test address; it must never activate the agent or target customer recipients. Store safe test stages, status, and error codes in the admin log, never credentials or raw provider bodies.

## Clapay payments

- Wallet recharges must use the direct server-to-server API, not the hosted Clapay checkout.
- Follow the official NoWallet documentation at `https://docs.clapay.app/docs/nowallet/payment-modes` and `https://docs.clapay.app/docs/nowallet/payment/init-payment`.
- Keep operator OTPs transient; never request the customer's Mobile Money PIN or persist submitted OTPs.
- Supabase is shared with Plesk: payment tests must use isolated mocks, not real deposits or changes to customer balances.

## BanffPay collections

- BanffPay is enabled only for wallet recharges; never route withdrawals through it.
- Keep `BANFFPAY_CLIENT_ID`, `BANFFPAY_WALLET_ID`, `BANFFPAY_BANFF_ID`, and `BANFFPAY_BANFF_SECRET` in Plesk environment variables only. `BANFFPAY_BASE_URL` must explicitly select the provider's staging or production URL.
- `BANFFPAY_REQUEST_ORIGIN` is an optional merchant label. Côte d’Ivoire provider identifiers must be obtained from BanffPay and configured as `BANFFPAY_PROVIDER_CODE_CI_ORANGE`, `BANFFPAY_PROVIDER_CODE_CI_MOOV`, or `BANFFPAY_PROVIDER_CODE_CI_WAVE` as applicable.
- BanffPay collection tests must use mocked requests; do not run real charges or credit customer balances from Replit.

## FeexPay direct collections

- FeexPay uses the API v2 network-specific `requesttopay` endpoints for direct Mobile Money deposits; do not use hosted checkout for wallet recharges.
- Configure `FEEXPAY_API_KEY`, `FEEXPAY_SHOP_ID`, and `FEEXPAY_WEBHOOK_SECRET` as protected server environment variables. Use a sandbox key in Replit; keep the production key in Plesk.
- Enable only country/operator routes documented by FeexPay. The signed webhook is an identity hint; query FeexPay's status endpoint before crediting a wallet.
- The Mobile Money catalogue covers 19 documented channels across BJ, BF, CI, CG, SN, and TG. Nigeria adds Bank Transfer and Pay with Bank. Card checkout uses XOF and is restricted to five existing XOF wallet markets; the public docs do not provide a complete card-country matrix. The user confirmed FeexPay approved the shop's card KYB on 2026-12-18; Plesk startup defaults `FEEXPAY_CARD_ENABLED` to `true` for this shop (set `false` to disable it). PI SPI uses FeexPay's separate `/requesttopay/pi_spi` endpoint for the UEMOA zone; keep `FEEXPAY_PI_SPI_ENABLED=false` until FeexPay confirms activation on the shop.
- Orange Burkina needs the customer-generated OTP before initiation; Coris requires an OTP follow-up; B-MO requires SMS initiation, confirmation and cancellation within its one-minute OTP window. B-MO requests must keep the Benin local phone's leading zero and omit the country prefix.
- Keep customer OTPs in request/component memory only. Keep temporary bank-transfer details in component memory and re-fetch them from authenticated deposit status; do not persist them in browser storage. `transactions.gateway_meta` may retain provider references, temporary bank-account instructions and challenge state, never an OTP. Existing payment, route, method and transaction tables already support these flows; do not create duplicate tables. Ghana operator labels in the docs are not enough to enable collection: only add networks with a current documented Payin endpoint.
- XOF and XAF use the app's 1:1 FCFA conversion. The webhook URL path is `/api/wallet/feexpay/webhook`.
- FeexPay tests must use mocked requests unless the user explicitly requests a sandbox transaction. Never test against production or credit shared Supabase customer balances.

## Replit setup

The `Start application` workflow runs `bash start-replit.sh` and serves the combined
API and frontend preview on port 5000. Configure these values in Replit Secrets:

- `SUPABASE_DATABASE_URL` — the PostgreSQL connection URL for the Supabase database.
- `SESSION_SECRET` — the server session signing secret.
- `ADMIN_JWT_SECRET` — the admin session signing secret.
- `ENCRYPTION_KEY` — a dedicated key that must match every environment sharing the Supabase database.
- `TURNSTILE_SITE_KEY` — Cloudflare's public Turnstile site key for browser widgets.
- `TURNSTILE_SECRET_KEY` — Cloudflare's protected Siteverify secret; never expose it to the frontend.

For production, configure the same Turnstile variable names in the Plesk Node.js
application environment. `TURNSTILE_ALLOWED_HOSTNAMES` is optional; by default,
production accepts `simix.site` and `www.simix.site`, while Replit preview also
accepts its current development hostname.

Plesk applies pending Supabase migrations when its server starts. The Replit preview
deliberately skips migrations because it shares that database with Plesk; do not
apply schema changes from the preview. Apply new migrations through the Plesk
deployment/startup process before using features that depend on them. Optional
providers such as 5sim, mobile money, transactional email, and Google OAuth can be
configured later without changing the Replit startup workflow.

## AI provider and secret management

- API keys must never be hardcoded in source code, frontend bundles, migration files, seed data, logs, or documentation.
- AI provider keys, models, active/inactive state, priority, and fallback configuration must be editable from the administrator panel.
- Store provider credentials encrypted at rest and expose only masked values in the admin UI.
- Environment secrets may be used only as protected bootstrap fallbacks; never display or commit their values, and never make them the only way to configure a provider.
