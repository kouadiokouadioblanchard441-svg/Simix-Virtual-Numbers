---
name: Runtime database role
description: Production connection role split and current Supabase RLS compatibility decision.
---

Production uses a separate `simix_app` database login for web requests and retains the owner connection only for migrations. The runtime role is non-superuser, cannot create databases or roles, cannot replicate, and keeps `BYPASSRLS` while the public tables have RLS enabled but no policies.

**Why:** The user approved this narrower role after the audit found 53 RLS-enabled public tables with zero policies. Removing `BYPASSRLS` without adding an application-wide user-context and policy system would break legitimate reads and writes.

**How to apply:** Keep migrations on `DATABASE_URL` or `SUPABASE_DATABASE_URL`; use `APP_DATABASE_URL` only for application traffic. Do not remove `BYPASSRLS` until proper per-user policies and transaction context are implemented and tested.
