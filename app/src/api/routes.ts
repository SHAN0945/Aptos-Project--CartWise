import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../store/store.js";
import { dashboardHtml } from "./dashboard.js";

/** Caps keep one request's pricing work bounded: units, not lines, drive search cost. */
export const MAX_LINES = 100;
export const MAX_UNITS = 200;

const cartSchema = z
  .object({
    lines: z
      .array(
        z.object({
          sku: z.string().min(1).max(64),
          category: z.string().min(1).max(64),
          unitPrice: z.number().int().min(0).max(100_000_000),
          qty: z.number().int().min(1).max(MAX_UNITS),
        }),
      )
      .min(1)
      .max(MAX_LINES),
  })
  .refine((c) => c.lines.reduce((s, l) => s + l.qty, 0) <= MAX_UNITS, { message: `at most ${MAX_UNITS} units per cart` });

const quoteBody = z.object({ customerId: z.string().min(1).max(128).optional(), cart: cartSchema });
const checkoutBody = z.object({ quoteId: z.uuid() });
const returnBody = z.object({ lines: z.array(z.number().int().min(0)).min(1).max(MAX_LINES) });
const publishBody = z.object({ rules: z.array(z.unknown()) });
const simulateBody = z
  .object({ rules: z.array(z.unknown()), from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() })
  .transform((b) => {
    const to = b.to ? new Date(b.to) : new Date();
    const from = b.from ? new Date(b.from) : new Date(to.getTime() - 7 * 24 * 3600 * 1000);
    return { rules: b.rules, from, to };
  })
  .refine((b) => b.from < b.to, { message: "from must be before to" });
const idParam = z.object({ id: z.uuid() });
const versionParam = z.object({ version: z.coerce.number().int().positive() });

/** Malformed ids are just ids that do not exist. */
function parseId(params: unknown, notFound: string): string {
  const p = idParam.safeParse(params);
  if (!p.success) throw Object.assign(new Error(notFound), { statusCode: 404, code: notFound });
  return p.data.id;
}

export function registerRoutes(app: FastifyInstance, store: Store): void {
  // Optional page for trying the API by hand; the service and its tests do not depend on it.
  app.get("/dashboard", async (_req, reply) => reply.type("text/html; charset=utf-8").send(dashboardHtml));

  app.post("/rule-sets", async (req, reply) => {
    const { rules } = publishBody.parse(req.body);
    reply.code(201);
    return store.ruleSets.publish(rules);
  });

  app.get("/rule-sets/current", async () => store.ruleSets.get());

  app.get("/rule-sets/:version", async (req) => store.ruleSets.get(versionParam.parse(req.params).version));

  // "What would these orders have cost under this draft?" Default window: the last 7 days.
  app.post("/simulations", async (req) => {
    const { rules, from, to } = simulateBody.parse(req.body);
    return store.simulations.run(rules, from, to);
  });

  app.post("/quotes", async (req, reply) => {
    const { customerId, cart } = quoteBody.parse(req.body);
    const timing: Record<string, number> = {};
    const quote = await store.quotes.create(customerId ?? null, cart, timing);
    // Where the time went, per stage, for load tests and browser dev tools.
    reply.header("server-timing", Object.entries(timing).map(([k, v]) => `${k};dur=${v.toFixed(1)}`).join(", "));
    reply.code(201);
    return quote;
  });

  app.get("/quotes/:id", async (req) => store.quotes.get(parseId(req.params, "quote_not_found")));

  app.get("/quotes/:id/replay", async (req) => store.quotes.replay(parseId(req.params, "quote_not_found")));

  app.post("/orders", async (req, reply) => {
    const { quoteId } = checkoutBody.parse(req.body);
    const { order, created } = await store.orders.checkout(quoteId);
    reply.code(created ? 201 : 200);
    return order;
  });

  app.get("/orders/:id", async (req) => store.orders.get(parseId(req.params, "order_not_found")));

  app.post("/orders/:id/returns", async (req, reply) => {
    const id = parseId(req.params, "order_not_found");
    const { lines } = returnBody.parse(req.body);
    reply.code(201);
    return store.orders.returnLines(id, lines);
  });
}
