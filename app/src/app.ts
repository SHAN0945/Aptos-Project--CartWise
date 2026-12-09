import Fastify, { type FastifyServerOptions } from "fastify";
import type pg from "pg";
import { ZodError } from "zod";
import { registerRoutes } from "./api/routes.js";
import { createPricer, PricerOverloaded, type PoolOptions } from "./pricing/pricer.js";
import { ApiError } from "./store/db.js";
import { Store, type StoreOptions } from "./store/store.js";

export interface AppOptions {
  replicaId?: string;
  store?: StoreOptions;
  /** Pricing worker threads; 0 prices on the main thread. */
  workers?: number;
  pricing?: PoolOptions;
  logger?: FastifyServerOptions["logger"];
}

/** Build the HTTP app over a pool. Separate from server.ts so tests can run several "replicas" in-process. */
export function buildApp(pool: pg.Pool, opts: AppOptions = {}) {
  const replica = opts.replicaId ?? "local";
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 256 * 1024 });
  const pricer = createPricer(opts.workers ?? 0, opts.pricing);
  const store = new Store(pool, opts.store, pricer);
  app.addHook("onClose", () => pricer.close());

  // When Postgres restarts it closes every connection, and the pool reports each idle one as an
  // 'error' event. Unhandled, that event kills the process (found by restarting Postgres under load).
  // The pool has already dropped the dead connection and opens a new one on the next query.
  const onPoolError = (err: Error) => app.log.warn({ err }, "idle database connection lost; the pool will reconnect");
  pool.on("error", onPoolError);
  app.addHook("onClose", async () => {
    pool.off("error", onPoolError);
  });

  // Lets the harness see which replica served each request.
  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-replica", replica);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.status).send({ error: err.code, ...err.details });
    if (err instanceof PricerOverloaded) return reply.code(503).header("retry-after", "1").send({ error: "overloaded" });
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: "invalid_request",
        issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.code ?? "bad_request", message: e.message });
    req.log.error(err);
    return reply.code(500).send({ error: "internal" });
  });

  app.get("/health", async () => {
    await pool.query("SELECT 1");
    return { status: "ok", replica };
  });

  // Pricing counters for this replica, for load tests and capacity checks.
  app.get("/metrics", async () => ({ replica, pricing: pricer.stats() }));

  registerRoutes(app, store);
  return app;
}
