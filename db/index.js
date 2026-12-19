// Database access. Uses PostgreSQL (DATABASE_URL, e.g. Neon) in production,
// and an embedded PostgreSQL (PGlite, stored in ./data) when running locally.
const fs = require("fs");
const path = require("path");

let backend = null; // { query(sql, params), tx(fn) }

// Render's internal database URL (host like "dpg-xxxx-a") and localhost don't use SSL;
// external hosts (Neon, Render external URL, Supabase) do. DATABASE_SSL=true/false overrides.
function useSsl(url) {
  if (process.env.DATABASE_SSL) return process.env.DATABASE_SSL === "true";
  try {
    const host = new URL(url).hostname;
    return host.includes(".") && !/^(localhost|127\.0\.0\.1)$/.test(host);
  } catch {
    return false;
  }
}

async function init() {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");

  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: useSsl(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : false,
      max: 5,
    });
    backend = {
      query: (sql, params) => pool.query(sql, params),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await fn((sql, params) => client.query(sql, params));
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        } finally {
          client.release();
        }
      },
    };
    await pool.query(schema);
    console.log("[db] Connected to PostgreSQL");
  } else {
    const { PGlite } = require("@electric-sql/pglite");
    const dir = path.join(__dirname, "..", "data", "pglite");
    fs.mkdirSync(dir, { recursive: true });
    const pg = new PGlite(dir);
    await pg.exec(schema);
    // PGlite runs one statement at a time, so a simple queue keeps transactions safe.
    let chain = Promise.resolve();
    const serial = (job) => {
      const run = chain.then(job, job);
      chain = run.catch(() => {});
      return run;
    };
    backend = {
      query: (sql, params) => serial(() => pg.query(sql, params)),
      tx: (fn) => serial(() => pg.transaction((t) => fn((sql, params) => t.query(sql, params)))),
    };
    console.log("[db] Using local embedded database (./data/pglite)");
  }
}

async function query(sql, params = []) {
  const res = await backend.query(sql, params);
  return res.rows;
}
async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}
// Run fn(q) inside a transaction; q(sql, params) returns rows.
async function tx(fn) {
  return backend.tx(async (rawQuery) => {
    const q = async (sql, params = []) => (await rawQuery(sql, params)).rows;
    return fn(q);
  });
}

module.exports = { init, query, one, tx };
