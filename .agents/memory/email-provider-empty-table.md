---
    name: Email provider table empty despite valid API key in settings
    description: Why Resend emails silently failed even though system_settings had a valid resend_api_key, and how the auto-seed gap was fixed.
    ---

    **Symptom:** `email_providers` table was completely empty (0 rows) even though `system_settings.resend_api_key` held a valid key. Every send failed with "Aucun fournisseur actif" and queued failures never got a working retry, because the manager's seed logic (`seedResendFromSettings()`) only runs lazily on first `getProviders()` call when the in-memory provider cache is empty. If that path never fires as expected, the table can stay empty indefinitely.

    **Why:** auto-seed is lazy and silent — no boot-time log makes the gap obvious, and the queue's "Aucun fournisseur actif" failures look identical to a temporary outage rather than a missing provider row.

    **How to apply:** When email sends fail with "Aucun fournisseur actif" / "apiKey manquante", check `SELECT * FROM email_providers` directly (via the app's real DB, not Replit's `executeSql`). If empty, seed a row manually: encrypt `system_settings.resend_api_key` with AES-256-GCM using SHA-256(SESSION_SECRET) as key (see `lib/email-router/crypto.ts`), insert into `email_providers` (slug='resend', active=true). Verify via the admin API `GET /admin/email-providers` (apiKeyMasked should show a real masked value) or the `/admin/email-providers/:id/test` endpoint before relying on the background retry queue.

    **Also found:** the OTP emails that had been silently failing for days still had their *original* OTP code baked into the HTML with a 10-minute expiry — resending the queued email does NOT help the user, since the code is long expired. Use `scripts/src/resend-otps.ts` (`RESEND_API_KEY=<key> pnpm --filter @workspace/scripts run resend-otps`) to invalidate old codes and issue + send fresh ones for all `email_verified=false` users at once, rather than manually replaying the failed queue.

Queue state transitions must be conditional on the row still being `processing`; a retry failure must never overwrite a concurrent `sent` result.

**Why:** An overlapping attempt can finish successfully while another attempt is recording failure. Unconditional status updates can put a sent message back in the queue and cause an unnecessary duplicate retry.

**How to apply:** Guard pending/failed transitions with the current processing status, and only mark a campaign recipient failed if that conditional queue update actually changed the row.
    