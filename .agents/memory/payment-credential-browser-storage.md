---
name: Payment credential browser storage
description: Rules for handling temporary payment codes, checkout links, and virtual bank account details in the browser.
---

Never persist operator payment OTPs, provider payment URLs, or temporary bank-transfer instructions in `localStorage` or `sessionStorage`. Keep them in component memory and rehydrate through the authenticated deposit-status endpoint when possible.

**Why:** Browser storage is readable by same-origin scripts and can retain actionable or stale payment values beyond the visible checkout flow.

**How to apply:** When a checkout must survive navigation or reload, persist only non-secret metadata and fetch the actionable payment fields again from an endpoint that verifies the authenticated owner.
