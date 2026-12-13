import pg from "pg";

const { Pool } = pg;

let pool = null;
let poolReady = false;

const dbUrl = (process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || "").trim();

if (dbUrl && (dbUrl.startsWith("postgres://") || dbUrl.startsWith("postgresql://"))) {
  try {
    pool = new Pool({
      connectionString: dbUrl,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      ssl: { rejectUnauthorized: false },
    });

    pool.on("error", (err) => {
      console.warn("[pgPool] Idle client error:", err.message);
    });

    pool
      .query("SELECT 1")
      .then(() => {
        poolReady = true;
        console.log("[pgPool] Direct Postgres Transaction Pooler connected.");
      })
      .catch((err) => {
        poolReady = false;
        console.warn("[pgPool] Connection test failed, falling back to Supabase HTTP:", err.message);
      });
  } catch (err) {
    console.warn("[pgPool] Init warning:", err.message);
    pool = null;
  }
}

export const isPgPoolReady = () => Boolean(pool && poolReady);

/**
 * Execute a parameterized SQL query via the direct Postgres Transaction Pooler.
 * Returns null if the pool is not configured or unavailable so callers can cleanly
 * fall back to `@supabase/supabase-js`.
 */
export const queryPg = async (sql, params = []) => {
  if (!pool || !poolReady) return null;
  try {
    return await pool.query(sql, params);
  } catch (err) {
    console.warn("[pgPool] Query fallback triggered:", err.message);
    return null;
  }
};

export default pool;
