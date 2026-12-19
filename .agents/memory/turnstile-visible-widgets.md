---
name: Visible Turnstile widgets
description: Simix product requirement for Cloudflare Turnstile presentation on protected forms.
---

Every existing Simix form protected by Turnstile must render a visible challenge, using the normal-size light theme. Do not use invisible mode. Keep server-side Siteverify validation and fail-closed behavior unchanged; do not add challenges to unrelated pages or endpoints.

**Why:** The user explicitly asked for the same visible Cloudflare verification card on all protected forms.

**How to apply:** Preserve visible rendering across login, two-factor verification, registration, password recovery/reset, support, and Google authentication. Only add it to flows already protected by Turnstile unless the user expands the scope.
