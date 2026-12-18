---
name: FeexPay direct Payins
description: FeexPay's documented single-step Mobile Money channels and customer OTP requirements.
---

Only route direct Payins through documented network endpoints that do not need a customer-entered provider OTP. The current wallet flow does not collect FeexPay's OTP, so Coris and B-MO must stay unavailable until that interaction is built end to end.

**Why:** FeexPay documents Coris as a two-call OTP flow and B-MO as a three-call OTP/confirm/cancel flow. Sending only the initial request can leave the customer unable to complete payment.

**How to apply:** Re-check FeexPay's network-specific API contract before adding an operator mapping. Keep deposits pending and require the status API to confirm terminal outcomes before wallet credit.
