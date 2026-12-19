---
name: Email Router Infrastructure
description: Multi-provider email system with failover, retry queue, health checks — architecture decisions and gotchas
---

## Architecture

- **Manager singleton** at `artifacts/api-server/src/lib/email-router/manager.ts` — loaded via `getEmailManager()`
- **10 adapters** in `adapters/` (resend, ses, postmark, mailgun, sendgrid, brevo, mailjet, sparkpost, zeptomail, elasticemail)
- **3 new DB tables**: `email_providers`, `email_queue`, `email_send_logs` — migration `0017_email_providers`
- **`email.ts`** now delegates all 3 transactional sends through `getEmailManager().send()`

## Critical rules

**Background workers must be started at boot.** `getEmailManager().startBackgroundWorkers()` is called in `artifacts/api-server/src/index.ts` inside the `seedProvidersFromEnv().then(...)` block alongside the other pollers. If workers are missing, queued emails are never retried and provider health never updates.

**`adminEmailProvidersRouter` must be mounted BEFORE `adminRouter`** in `routes/index.ts`. Mounting it after causes the adminRouter's catch-all to shadow the email-provider routes and return "Admin session required" for all of them.

**`SESSION_SECRET` doubles as encryption key.** `crypto.ts` derives the AES-256-GCM key from `ENCRYPTION_KEY ?? SESSION_SECRET`. Fails fast (throws) if neither is set — no hardcoded fallback. `SESSION_SECRET` is always set so this works in production.

**`maskApiKey()` must receive the decrypted key**, not the ciphertext. `safeProvider()` calls `decrypt(r.apiKeyEnc)` then passes the result to `maskApiKey()`.

**All application sends must use the manager.** Transactional emails, admin tests, and admin campaigns must call `getEmailManager().send()` rather than instantiate Resend or another adapter directly.

**Why:** Direct provider calls bypass encrypted panel configuration, priority, failover, health tracking, and the retry queue; the admin campaign button can appear broken even while a provider is configured correctly.

**How to apply:** Resolve the shared sender address, pass a stable idempotency key, and record feature-specific success/failure after the manager returns.

**Provider order is admin-controlled.** Brevo priority 1 and Resend priority 2 are bootstrap defaults only. Runtime routing must honor the active providers' database priorities, and the panel derives Principal/Secours from that live order.

**Why:** Operators must be able to switch temporarily to Resend or Brevo without code changes, and the badges must reflect the actual routing order rather than a hardcoded provider role.

**How to apply:** Keep provider activation and priority editable, show no role badge on disabled providers, and never sort runtime providers by a fixed slug preference.

**The database is authoritative for provider credentials.** Plesk/Replit environment keys are bootstrap-only and may fill an empty provider record, but must never overwrite an existing encrypted database credential.

**Why:** Multiple API environments share the provider table; letting each startup overwrite credentials creates configuration races and makes panel changes unreliable.

**How to apply:** Runtime reads encrypted database credentials, admin edits replace them explicitly, and startup skips every provider row that already has credential ciphertext—even if the current environment cannot decrypt it.

**Provider credentials are write-only in admin APIs.** Existing API keys, secrets, and sensitive config values are returned only as masks; edit forms stay empty and replace values only when a new secret is submitted.

**Why:** Administrators need to confirm and rotate database credentials without allowing browsers, logs, or unchanged form submissions to expose or corrupt them.

**How to apply:** Decrypt only server-side to generate masks, sanitize generic config keys, and omit blank credential/config fields from update payloads so stored values remain unchanged.

**Quota exhaustion is not a final failure.** Durable emails blocked by quota/rate limits stay in the persistent queue and retry indefinitely; OTP and password-reset emails keep bounded retries because delayed codes expire.

**Why:** Promotions must resume after provider quotas reset without losing recipients, while stale authentication codes must never arrive later and confuse users.

**How to apply:** Preserve HTTP status codes in adapter errors, classify quota/429 failures, atomically claim retry rows, and synchronize campaign recipient/counter status after eventual delivery.

**Campaigns use a durable outbox.** Create each recipient log and its `email_queue` row in the same transaction before starting the initial fan-out.

**Why:** The request-local send loop can be interrupted; recipient logs without queue rows are invisible to the retry worker and can remain pending forever.

**How to apply:** Keep stable campaign-recipient idempotency keys, let the initial route accelerate delivery from the pre-created queue, and let the email manager own final sent/failed state changes.

**Auto-seed:** manager auto-seeds Resend from `system_settings.resend_api_key` if `email_providers` is empty — zero downtime migration from the single-provider system.

## SQL increment pattern

Drizzle atomic increments use: `sql\`${emailProvidersTable.totalSent} + 1\`` — NOT `db.raw()` (doesn't exist in Drizzle).

## Supported providers

resend, ses (SigV4 native — no AWS SDK), postmark, mailgun, sendgrid, brevo, mailjet (needs apiKey+apiSecret), sparkpost, zeptomail, elasticemail
