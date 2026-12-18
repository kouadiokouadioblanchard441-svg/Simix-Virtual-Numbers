/**
 * Seed Simix reference data: services, countries, payment methods,
 * API providers (5sim, PawaPay).
 * Target: Supabase (SUPABASE_DATABASE_URL)
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@workspace/db/schema";
import {
  countriesTable,
  paymentMethodsTable,
  servicesTable,
  apiProvidersTable,
  systemSettingsTable,
  countryPaymentConfigsTable,
} from "@workspace/db/schema";
import { eq } from "drizzle-orm";

const { Pool } = pg;

const dbUrl = process.env.SUPABASE_DATABASE_URL ?? process.env.DATABASE_URL;
if (!dbUrl) {
  throw new Error("SUPABASE_DATABASE_URL must be set.");
}

function parseUrl(raw: string): pg.PoolConfig {
  const p = new URL(raw);
  const isSupabase = p.hostname.includes("supabase");
  return {
    host: p.hostname,
    port: Number(p.port) || 5432,
    database: p.pathname.replace(/^\//, ""),
    user: decodeURIComponent(p.username),
    password: decodeURIComponent(p.password),
    ssl: isSupabase ? { rejectUnauthorized: false } : false,
  };
}

const pool = new Pool({
  ...parseUrl(dbUrl),
  max: 3,
  connectionTimeoutMillis: 15000,
});

const db = drizzle(pool, { schema });

type ServiceSeed = {
  name: string;
  slug: string;
  price: number;
  available: number;
  color: string;
  category: string;
  popular: boolean;
  sortOrder: number;
};

type CountrySeed = {
  name: string;
  code: string;
  dialCode: string;
  flag: string;
  available: number;
  price: number;
  popular: boolean;
  sortOrder: number;
};

type PaymentSeed = {
  name: string;
  slug: string;
  description: string;
  color: string;
  recommended: boolean;
  sortOrder: number;
};

type ApiProviderSeed = {
  name: string;
  slug: string;
  apiKey: string;
  baseUrl: string;
  active: boolean;
  priority: number;
  markup: number;
};

const SERVICES: ServiceSeed[] = [
  { name: "WhatsApp", slug: "whatsapp", price: 150, available: 24560, color: "#25D366", category: "Messagerie", popular: true, sortOrder: 10 },
  { name: "Telegram", slug: "telegram", price: 120, available: 18732, color: "#229ED9", category: "Messagerie", popular: true, sortOrder: 20 },
  { name: "Facebook", slug: "facebook", price: 150, available: 12984, color: "#1877F2", category: "Réseaux sociaux", popular: true, sortOrder: 30 },
  { name: "Google", slug: "google", price: 100, available: 8657, color: "#FFFFFF", category: "Comptes", popular: true, sortOrder: 40 },
  { name: "Instagram", slug: "instagram", price: 150, available: 9215, color: "#E1306C", category: "Réseaux sociaux", popular: true, sortOrder: 50 },
  { name: "Twitter / X", slug: "twitter", price: 120, available: 6432, color: "#000000", category: "Réseaux sociaux", popular: true, sortOrder: 60 },
  { name: "TikTok", slug: "tiktok", price: 200, available: 4987, color: "#FF0050", category: "Réseaux sociaux", popular: false, sortOrder: 70 },
  { name: "Snapchat", slug: "snapchat", price: 130, available: 3210, color: "#FFFC00", category: "Messagerie", popular: false, sortOrder: 80 },
  { name: "Discord", slug: "discord", price: 110, available: 5320, color: "#5865F2", category: "Messagerie", popular: false, sortOrder: 90 },
  { name: "Signal", slug: "signal", price: 140, available: 2841, color: "#3A76F0", category: "Messagerie", popular: false, sortOrder: 100 },
  { name: "Apple", slug: "apple", price: 180, available: 1523, color: "#A2AAAD", category: "Comptes", popular: false, sortOrder: 110 },
  { name: "Microsoft", slug: "microsoft", price: 120, available: 2341, color: "#00A4EF", category: "Comptes", popular: false, sortOrder: 120 },
  { name: "LinkedIn", slug: "linkedin", price: 130, available: 3120, color: "#0A66C2", category: "Réseaux sociaux", popular: false, sortOrder: 130 },
  { name: "Uber", slug: "uber", price: 160, available: 2100, color: "#000000", category: "Services", popular: false, sortOrder: 140 },
  { name: "Netflix", slug: "netflix", price: 200, available: 1800, color: "#E50914", category: "Streaming", popular: false, sortOrder: 150 },
  { name: "PayPal", slug: "paypal", price: 200, available: 2500, color: "#003087", category: "Finance", popular: false, sortOrder: 160 },
  { name: "Binance", slug: "binance", price: 180, available: 3200, color: "#F3BA2F", category: "Finance", popular: false, sortOrder: 170 },
  { name: "Steam", slug: "steam", price: 150, available: 1900, color: "#1B2838", category: "Gaming", popular: false, sortOrder: 180 },
];

const COUNTRIES: CountrySeed[] = [
  { name: "États-Unis", code: "US", dialCode: "+1", flag: "🇺🇸", available: 24560, price: 150, popular: true, sortOrder: 10 },
  { name: "Royaume-Uni", code: "GB", dialCode: "+44", flag: "🇬🇧", available: 18732, price: 200, popular: true, sortOrder: 20 },
  { name: "France", code: "FR", dialCode: "+33", flag: "🇫🇷", available: 12984, price: 150, popular: true, sortOrder: 30 },
  { name: "Canada", code: "CA", dialCode: "+1", flag: "🇨🇦", available: 8657, price: 150, popular: true, sortOrder: 40 },
  { name: "Côte d'Ivoire", code: "CI", dialCode: "+225", flag: "🇨🇮", available: 6432, price: 150, popular: true, sortOrder: 50 },
  { name: "Allemagne", code: "DE", dialCode: "+49", flag: "🇩🇪", available: 9215, price: 150, popular: true, sortOrder: 60 },
  { name: "Pays-Bas", code: "NL", dialCode: "+31", flag: "🇳🇱", available: 6432, price: 150, popular: false, sortOrder: 70 },
  { name: "Suède", code: "SE", dialCode: "+46", flag: "🇸🇪", available: 4987, price: 150, popular: false, sortOrder: 80 },
  { name: "Belgique", code: "BE", dialCode: "+32", flag: "🇧🇪", available: 4567, price: 150, popular: false, sortOrder: 90 },
  { name: "Espagne", code: "ES", dialCode: "+34", flag: "🇪🇸", available: 7123, price: 150, popular: false, sortOrder: 100 },
  { name: "Italie", code: "IT", dialCode: "+39", flag: "🇮🇹", available: 6034, price: 150, popular: false, sortOrder: 110 },
  { name: "Sénégal", code: "SN", dialCode: "+221", flag: "🇸🇳", available: 3245, price: 130, popular: false, sortOrder: 120 },
  { name: "Mali", code: "ML", dialCode: "+223", flag: "🇲🇱", available: 1842, price: 130, popular: false, sortOrder: 130 },
  { name: "Burkina Faso", code: "BF", dialCode: "+226", flag: "🇧🇫", available: 1523, price: 130, popular: false, sortOrder: 140 },
  { name: "Maroc", code: "MA", dialCode: "+212", flag: "🇲🇦", available: 5621, price: 140, popular: false, sortOrder: 150 },
  { name: "Inde", code: "IN", dialCode: "+91", flag: "🇮🇳", available: 28412, price: 100, popular: false, sortOrder: 160 },
  { name: "Brésil", code: "BR", dialCode: "+55", flag: "🇧🇷", available: 14523, price: 130, popular: false, sortOrder: 170 },
  { name: "Mexique", code: "MX", dialCode: "+52", flag: "🇲🇽", available: 9842, price: 130, popular: false, sortOrder: 180 },
  { name: "Australie", code: "AU", dialCode: "+61", flag: "🇦🇺", available: 4231, price: 200, popular: false, sortOrder: 190 },
  { name: "Nigéria", code: "NG", dialCode: "+234", flag: "🇳🇬", available: 8200, price: 120, popular: false, sortOrder: 200 },
  { name: "Ghana", code: "GH", dialCode: "+233", flag: "🇬🇭", available: 4300, price: 120, popular: false, sortOrder: 210 },
  { name: "Cameroun", code: "CM", dialCode: "+237", flag: "🇨🇲", available: 2800, price: 130, popular: false, sortOrder: 220 },
  { name: "Russie", code: "RU", dialCode: "+7", flag: "🇷🇺", available: 35000, price: 90, popular: false, sortOrder: 230 },
  { name: "Ukraine", code: "UA", dialCode: "+380", flag: "🇺🇦", available: 12000, price: 100, popular: false, sortOrder: 240 },
  { name: "Togo", code: "TG", dialCode: "+228", flag: "🇹🇬", available: 1200, price: 130, popular: false, sortOrder: 250 },
  { name: "Bénin", code: "BJ", dialCode: "+229", flag: "🇧🇯", available: 980, price: 130, popular: false, sortOrder: 260 },
  { name: "Congo-Brazzaville", code: "CG", dialCode: "+242", flag: "🇨🇬", available: 0, price: 130, popular: false, sortOrder: 270 },
];

const PAYMENT_METHODS: PaymentSeed[] = [
  { name: "Orange Money", slug: "orange_money", description: "Orange CI, SN, ML, BF", color: "#FF7A00", recommended: true, sortOrder: 10 },
  { name: "MTN Mobile Money", slug: "mtn_money", description: "MTN CI, GH, CM, NG", color: "#FFCC00", recommended: true, sortOrder: 20 },
  { name: "Wave", slug: "wave", description: "Wave CI, SN", color: "#1AC9FF", recommended: true, sortOrder: 30 },
  { name: "Moov Money", slug: "moov_money", description: "Moov CI, BJ, TG, BF", color: "#0066CC", recommended: false, sortOrder: 40 },
  { name: "Airtel Money", slug: "airtel_money", description: "Airtel NG, KE, TZ, UG", color: "#FF0000", recommended: false, sortOrder: 50 },
  { name: "M-Pesa", slug: "mpesa", description: "M-Pesa KE, TZ, MZ", color: "#4CAF50", recommended: false, sortOrder: 60 },
  { name: "Celtiis Money", slug: "celtiis_money", description: "Celtiis BJ", color: "#6B7280", recommended: false, sortOrder: 70 },
  { name: "Djamo", slug: "djamo_money", description: "Djamo CI", color: "#292929", recommended: false, sortOrder: 80 },
  { name: "Coris Money", slug: "coris_money", description: "Coris BJ", color: "#1D4ED8", recommended: false, sortOrder: 90 },
  { name: "B-MO", slug: "bmo_money", description: "B-MO BJ", color: "#16A34A", recommended: false, sortOrder: 100 },
  { name: "Virement bancaire", slug: "bank_transfer_ng", description: "Nigeria · compte bancaire virtuel FeexPay", color: "#166534", recommended: false, sortOrder: 180 },
  { name: "Pay with Bank", slug: "pay_with_bank_ng", description: "Nigeria · paiement via votre banque", color: "#15803D", recommended: false, sortOrder: 190 },
  { name: "Carte bancaire", slug: "feexpay_card", description: "Paiement sécurisé par carte via FeexPay", color: "#1D4ED8", recommended: false, sortOrder: 200 },
  { name: "PI SPI", slug: "feexpay_pi_spi", description: "Paiement instantané BCEAO · zone UEMOA", color: "#0F766E", recommended: false, sortOrder: 210 },
];

const API_PROVIDERS: ApiProviderSeed[] = [
  {
    name: "5sim",
    slug: "5sim",
    apiKey: "",
    baseUrl: "https://5sim.net/v1",
    active: false,
    priority: 1,
    markup: 400,
  },
  // PawaPay is a deposit-only payment aggregator and belongs in payment_gateways,
  // NOT in api_providers (which is reserved for SMS/number providers like 5sim).
];

const COUNTRY_PAYMENT_CONFIGS: Array<{ countryCode: string; methodSlug: string; minDeposit: number; feePercent: number }> = [
  { countryCode: "CI", methodSlug: "orange_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "CI", methodSlug: "mtn_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "CI", methodSlug: "wave", minDeposit: 500, feePercent: 0 },
  { countryCode: "CI", methodSlug: "moov_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "CI", methodSlug: "djamo_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "SN", methodSlug: "orange_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "SN", methodSlug: "wave", minDeposit: 500, feePercent: 0 },
  { countryCode: "ML", methodSlug: "orange_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BF", methodSlug: "orange_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BF", methodSlug: "moov_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "TG", methodSlug: "moov_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BJ", methodSlug: "mtn_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BJ", methodSlug: "moov_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BJ", methodSlug: "celtiis_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BJ", methodSlug: "coris_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "BJ", methodSlug: "bmo_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "GH", methodSlug: "mtn_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "CM", methodSlug: "mtn_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "NG", methodSlug: "mtn_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "NG", methodSlug: "airtel_money", minDeposit: 500, feePercent: 0 },
  { countryCode: "NG", methodSlug: "bank_transfer_ng", minDeposit: 500, feePercent: 0 },
  { countryCode: "NG", methodSlug: "pay_with_bank_ng", minDeposit: 500, feePercent: 0 },
  ...(process.env.FEEXPAY_CARD_ENABLED?.trim().toLowerCase() === "true"
    ? ["BJ", "BF", "CI", "SN", "TG"].map(countryCode => ({
        countryCode, methodSlug: "feexpay_card", minDeposit: 500, feePercent: 0,
      }))
    : []),
  ...(process.env.FEEXPAY_PI_SPI_ENABLED?.trim().toLowerCase() === "true"
    ? ["BJ", "BF", "CI", "GW", "ML", "NE", "SN", "TG"].map(countryCode => ({
        countryCode, methodSlug: "feexpay_pi_spi", minDeposit: 500, feePercent: 0,
      }))
    : []),
];

async function upsertServices() {
  console.log("→ Seeding services...");
  for (const s of SERVICES) {
    await db.insert(servicesTable).values(s).onConflictDoUpdate({
      target: servicesTable.slug,
      /* Only update non-admin fields (name, color, category).
         price, popular, sortOrder are admin-owned — never overwrite them. */
      set: { name: s.name, color: s.color, category: s.category },
    });
  }
  console.log(`  ✓ ${SERVICES.length} services`);
}

async function upsertCountries() {
  console.log("→ Seeding countries...");
  for (const c of COUNTRIES) {
    await db.insert(countriesTable).values(c).onConflictDoUpdate({
      target: countriesTable.code,
      /* Only update non-admin fields (name, dialCode, flag, available).
         price, popular, sortOrder are admin-owned — never overwrite them. */
      set: { name: c.name, dialCode: c.dialCode, flag: c.flag, available: c.available },
    });
  }
  console.log(`  ✓ ${COUNTRIES.length} countries`);
}

async function upsertPaymentMethods() {
  console.log("→ Seeding payment methods...");
  for (const pm of PAYMENT_METHODS) {
    await db.insert(paymentMethodsTable).values(pm).onConflictDoNothing();
  }
  console.log(`  ✓ ${PAYMENT_METHODS.length} payment methods`);
}

async function upsertApiProviders() {
  console.log("→ Seeding API providers...");
  for (const p of API_PROVIDERS) {
    const existing = await db.select().from(apiProvidersTable).where(eq(apiProvidersTable.slug, p.slug)).limit(1);
    if (existing.length === 0) {
      await db.insert(apiProvidersTable).values(p);
      console.log(`  + Created provider: ${p.name} (inactive — add API key via admin panel)`);
    } else {
      await db.update(apiProvidersTable).set({
        name: p.name,
        baseUrl: p.baseUrl,
        priority: p.priority,
        markup: p.markup,
      }).where(eq(apiProvidersTable.slug, p.slug));
      console.log(`  ✓ Updated provider: ${p.name} (API key preserved)`);
    }
  }
}

async function upsertCountryPaymentConfigs() {
  console.log("→ Seeding country payment configs...");
  for (const cfg of COUNTRY_PAYMENT_CONFIGS) {
    await db.insert(countryPaymentConfigsTable).values({ ...cfg, enabled: true }).onConflictDoNothing();
  }
  console.log(`  ✓ ${COUNTRY_PAYMENT_CONFIGS.length} payment configs`);
}

async function upsertSystemSettings() {
  console.log("→ Seeding system settings...");
  const settings = [
    /* Platform */
    { key: "platform_name",          value: "Simix" },
    { key: "platform_currency",      value: "FCFA" },
    { key: "support_email",          value: "support@simix.app" },
    { key: "default_country_code",   value: "CI" },
    /* Limits */
    { key: "max_orders_per_minute",  value: "10" },
    { key: "max_balance_fcfa",       value: "500000" },
    { key: "min_deposit_fcfa",       value: "500" },
    { key: "fraud_block_threshold",  value: "61" },
    /* Number settings */
    { key: "number_validity_minutes",value: "20" },
    /* Default margin applied to new services created by the 5sim sync.
       Admin can update this from the admin panel (system_settings). */
    { key: "default_margin",         value: "200" },
    /* EUR → FCFA conversion rate used to convert 5sim prices (in EUR) to FCFA.
       Admin can update this in the admin panel (system_settings). */
    { key: "eur_to_fcfa_rate",       value: "655" },
    /* Features / modes */
    { key: "registration_enabled",   value: "true" },
    { key: "maintenance_mode",       value: "false" },
    { key: "sms_simulation",         value: "true" },
    /* Maintenance page content */
    { key: "maintenance_title",          value: "Le site est actuellement en maintenance." },
    { key: "maintenance_subtitle",       value: "Nous travaillons à améliorer votre expérience. Veuillez réessayer dans quelques instants." },
    { key: "maintenance_estimated_time", value: "Bientôt disponible" },
    { key: "maintenance_contact_email",  value: "simixsupport@gmail.com" },
    { key: "maintenance_button_text",    value: "Réessayer plus tard" },
    /* Telegram notifications */
    { key: "telegram_bot_token",     value: "" },
    { key: "telegram_chat_id",       value: "" },
    { key: "telegram_alerts_enabled",value: "false" },
    /* PawaPay */
    { key: "pawapay_api_token",      value: "" },
    { key: "pawapay_env",            value: "sandbox" },
    { key: "pawapay_webhook_secret", value: "" },
    /* Réseaux sociaux */
    { key: "social_telegram_url",    value: "" },
    { key: "social_whatsapp_url",    value: "" },
    { key: "social_facebook_url",    value: "" },
  ];
  for (const s of settings) {
    await db
      .insert(systemSettingsTable)
      .values(s)
      /* Never overwrite an existing value — the admin may have changed it.
         onConflictDoNothing ensures seed never resets admin-configured settings. */
      .onConflictDoNothing();
  }
  console.log(`  ✓ ${settings.length} system settings`);
}


async function main() {
  console.log("🚀 Seeding database...\n");

  const client = await pool.connect();
  await client.query("SELECT 1");
  client.release();
  console.log("  ✓ Database connection verified\n");

  await upsertServices();
  await upsertCountries();
  await upsertPaymentMethods();
  await upsertApiProviders();
  await upsertCountryPaymentConfigs();
  await upsertSystemSettings();
  console.log("\n✅ Seed completed successfully!");
  console.log("\n📝 Next steps:");
  console.log("  1. Add your 5sim API key via the admin panel → Fournisseurs → 5sim → Modifier");
  console.log("  2. Add your PawaPay token via l'admin → Fournisseurs → PawaPay → Modifier");
  console.log("  3. Activer les fournisseurs après avoir ajouté les clés");
  await pool.end();
  process.exit(0);
}

main().catch(async (err) => {
  console.error("❌ Seed failed:", err);
  await pool.end();
  process.exit(1);
});
