import { pgTable, uuid, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

export const emailMarketingPreferencesTable = pgTable("email_marketing_preferences", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export type EmailMarketingPreference = typeof emailMarketingPreferencesTable.$inferSelect;
