---
name: FeexPay direct Payins
description: FeexPay's documented Mobile Money, Nigeria bank, card, and PI SPI collection contracts.
---

Route documented Mobile Money through network-specific API v2 endpoints. Orange Burkina requires a customer OTP before initiation; Coris requires a second request with the SMS OTP; B-MO requires initiation, reference-based confirmation, and cancellation within one minute. B-MO phone numbers stay local with the leading zero and no country prefix. Nigeria offers Bank Transfer (temporary bank account details) and Pay with Bank (provider redirect), not Mobile Money. Card uses the hosted `/requesttopay/init` checkout, is documented for XOF, and requires FeexPay merchant KYB. PI SPI is a separate UEMOA payment flow and FeexPay must activate it on the merchant shop before requests are enabled. Ghana network labels alone do not establish an active direct Payin endpoint. The user confirmed on 2026-12-18 that FeexPay approved this shop's card KYB; do not infer approval for PI SPI.

**Why:** Each network has a different documented OTP contract. Reusing the generic one-step request or storing a customer code can cause failed or duplicate debits and exposes a payment credential. The shop's KYB approval is a merchant-specific fact that cannot be recovered from code.

**How to apply:** Verify the exact network endpoint and phone format, keep ambiguous deposits pending, and credit only after authoritative status verification. Set `FEEXPAY_CARD_ENABLED=true` in Plesk for the approved shop; keep PI SPI disabled until FeexPay separately activates it. Do not force bank, card, or PI SPI flows through the Mobile Money endpoint.
