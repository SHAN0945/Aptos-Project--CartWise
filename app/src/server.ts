import { availableParallelism } from "node:os";
import pg from "pg";
import { buildApp } from "./app.js";

const PORT = Number(process.env.PORT ?? 3000);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DB_POOL_MAX ?? 10) });
const app = buildApp(pool, {
  replicaId: process.env.REPLICA_ID ?? "local",
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  store: { quoteTtlSeconds: Number(process.env.QUOTE_TTL_SECONDS ?? 900) },
  // Default: one pricing thread per core, minus one for the event loop.
  workers: process.env.PRICING_WORKERS === undefined ? Math.max(1, availableParallelism() - 1) : Number(process.env.PRICING_WORKERS),
  pricing: { maxQueue: Number(process.env.PRICING_MAX_QUEUE ?? 256) },
});

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: PORT, host: "0.0.0.0" });
