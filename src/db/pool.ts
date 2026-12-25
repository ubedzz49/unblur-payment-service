import { Pool } from "pg";
import { logger } from "../logger.js";

export function buildDbPool(): Pool {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    // RDS enforces TLS in transit; full chain verification (RDS CA bundle) is a follow-up
    // hardening item, same as noted for user-service/matching-service/doubt-service
    ssl: process.env.DB_SSL === "false" ? undefined : { rejectUnauthorized: false },
    // Every service shares one Postgres (100 connections by default), so each keeps a small pool:
    // ten services at 5 each leaves room for migrations, psql and the demo tools.
    max: Number(process.env.DB_POOL_MAX ?? 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    // one slow query must not hold a connection, and the request waiting on it, for ever
    statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS ?? 10_000),
    // shows which service a connection belongs to in pg_stat_activity
    application_name: "payment-service",
  });
  // an idle connection that drops emits "error"; without a listener that would crash the service
  pool.on("error", (err) => logger.warn({ err: err.message }, "idle database connection dropped"));
  return pool;
}
