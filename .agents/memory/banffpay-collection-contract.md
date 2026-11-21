---
name: BanffPay collection contract
description: Confirmed BanffPay PayIn status response, country-code caveats, and production prerequisites.
---

- The authenticated collection status endpoint is `GET /v1/api/report/transactionId/:id`. Its documented success response includes `statusCode`, `merchantTransactionId`, `paymentReference`, `transactionDate`, and remarks; it does not echo amount, country, or currency.
- A deposit may be credited only after status `00` for the exact unique merchant transaction ID persisted before charge initiation. Credit the stored wallet amount, not a value supplied by the browser or charge-initiation response. Status `99` is final failure; pending, escalation, unknown, timeout, and mismatched IDs must not credit.
- The collection reference table is not equivalent to the pricing workbook. The workbook lists pricing in more countries than the API table has usable mappings. Some API entries also have incomplete provider IDs or inconsistent values (for example DRC `CF`/`CAF`, Ghana `GHC`, Tanzania `TZA`, and Liberia's `701–704` range); never guess mappings.
- Production API access requires BanffPay to whitelist the Plesk server's outbound IP. The public Postman example gives a staging URL; use only the production base URL BanffPay supplies for live charges.

**Why:** The published Postman response schema omits transaction tuple fields needed by stricter local validation, and its reference table contains incomplete or inconsistent market data.

**How to apply:** Before changing settlement or adding a country/operator mapping, compare against the current BanffPay API contract and require an exact status reference; ask BanffPay for missing provider IDs or corrected currency/country values.
