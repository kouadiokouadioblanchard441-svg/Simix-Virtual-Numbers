-- Togo routes only expose the supported T-Money and Moov options.
-- Remove unsupported historical MTN/Flooz country associations and routes.
UPDATE "mobile_operators"
SET "country_codes" = "country_codes" - 'TG' - 'tg',
    "updated_at" = now()
WHERE "slug" IN ('mtn', 'flooz');
--> statement-breakpoint
DELETE FROM "payment_routes"
WHERE upper("country_code") = 'TG'
  AND lower("operator_slug") IN ('mtn', 'flooz');
--> statement-breakpoint
DELETE FROM "country_payment_configs"
WHERE upper("country_code") = 'TG'
  AND lower("method_slug") IN ('mtn_money', 'flooz');
