import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

const dbUrl = process.env.SUPABASE_DATABASE_URL ?? process.env.DATABASE_URL;

if (!dbUrl) throw new Error("SUPABASE_DATABASE_URL or DATABASE_URL must be set.");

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

/* The existing Supabase connection serves both application queries and startup
 * migrations. Replit preview still skips migrations to protect the shared DB. */
export const migrationPool = pool;
export const migrationDb = db;

export * from "./schema";
