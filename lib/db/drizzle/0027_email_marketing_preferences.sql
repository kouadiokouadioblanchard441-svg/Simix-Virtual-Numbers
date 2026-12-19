CREATE TABLE IF NOT EXISTS "email_marketing_preferences" (
  "user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "unsubscribed_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
