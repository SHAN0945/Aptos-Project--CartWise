import Fastify from "fastify";
import pg from "pg";

const PORT = Number(process.env.PORT ?? 3000);
const REPLICA_ID = process.env.REPLICA_ID ?? "local";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });

// Liveness + DB reachability. The replica id lets the harness see which replica served a request.
app.get("/health", async () => {
  await pool.query("SELECT 1");
  return { status: "ok", replica: REPLICA_ID };
});

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: PORT, host: "0.0.0.0" });
