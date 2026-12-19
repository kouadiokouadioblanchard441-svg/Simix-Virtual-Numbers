---
name: Production database connection
description: User-confirmed production choice to reuse the existing Supabase connection for runtime and migrations.
---

Use the existing Supabase database connection for both application traffic and migrations. Prefer `SUPABASE_DATABASE_URL`; fall back to `DATABASE_URL`. Do not require a separate runtime database URL or provision a dedicated runtime role unless the user explicitly changes this decision.

**Why:** The user confirmed returning to the previous connection setup and accepted that the database owner/migration connection has broader privileges than a dedicated application role.

**How to apply:** Keep Plesk and Replit database configuration aligned with the existing Supabase connection. Do not add another database secret or silently fall back to a more privileged connection than the configured one.
