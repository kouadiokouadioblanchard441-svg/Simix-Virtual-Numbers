import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

const isReplitDevEnvironment = Boolean(process.env.REPL_ID || process.env.REPLIT_DEV_DOMAIN);
const isProductionRuntime = process.env.NODE_ENV === "production" && !isReplitDevEnvironment;
const migrationDbUrl = process.env.SUPABASE_DATABASE_URL ?? process.env.DATABASE_URL;
const appDbUrl = process.env.APP_DATABASE_URL;
if (isProductionRuntime && !appDbUrl) {
  throw new Error("APP_DATABASE_URL must use the limited simix_app role in production.");
}
if (isProductionRuntime && appDbUrl) {
  try {
    const appUsername = decodeURIComponent(new URL(appDbUrl).username).split(".")[0];
    if (appUsername !== "simix_app") {
      throw new Error("APP_DATABASE_URL must use the limited simix_app role in production.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("limited simix_app role")) throw error;
    throw new Error("APP_DATABASE_URL is invalid.");
  }
}

const dbUrl = (isProductionRuntime ? appDbUrl : undefined)
  ?? process.env.APP_DATABASE_URL
  ?? process.env.EXTERNAL_DATABASE_URL
  ?? process.env.SUPABASE_DATABASE_URL
  ?? process.env.DATABASE_URL;

if (!dbUrl || (!isReplitDevEnvironment && !migrationDbUrl)) {
  throw new Error(
    "APP_DATABASE_URL and a privileged DATABASE_URL or SUPABASE_DATABASE_URL are required in production.",
  );
}

function parseDbUrl(url: string): pg.PoolConfig {
  try {
    const parsed = new URL(url);
    const explicitSsl = parsed.searchParams.get("ssl") === "true" || parsed.searchParams.get("sslmode") === "require";
    const isSupabase = parsed.hostname.includes("supabase");
    const ssl = (explicitSsl || isSupabase)
      ? { rejectUnauthorized: false }
      : false;
    return {
      host: parsed.hostname,
      port: Number(parsed.port) || 5432,
      database: parsed.pathname.replace(/^\//, ""),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      ssl,
    };
  } catch {
    return { connectionString: url };
  }
}

export const pool = new Pool({
  ...parseDbUrl(dbUrl),
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

export const db = drizzle(pool, { schema });

/* Production app requests use APP_DATABASE_URL. Schema migrations retain the
 * owner connection separately; Replit preview continues to use one connection
 * and never runs migrations against the shared production database. */
export const migrationPool = isReplitDevEnvironment || migrationDbUrl === dbUrl
  ? pool
  : new Pool({
    ...parseDbUrl(migrationDbUrl!),
    max: 2,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
export const migrationDb = migrationPool === pool
  ? db
  : drizzle(migrationPool, { schema });

export * from "./schema";
