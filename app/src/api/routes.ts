import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../store/store.js";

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
const idParam = z.object({ id: z.uuid() });
const versionParam = z.object({ version: z.coerce.number().int().positive() });

/** Malformed ids are just ids that do not exist. */
function parseId(params: unknown, notFound: string): string {
  const p = idParam.safeParse(params);
  if (!p.success) throw Object.assign(new Error(notFound), { statusCode: 404, code: notFound });
  return p.data.id;
}

export function registerRoutes(app: FastifyInstance, store: Store): void {
  app.post("/rule-sets", async (req, reply) => {
    const { rules } = publishBody.parse(req.body);
    reply.code(201);
    return store.publish(rules);
  });

  app.get("/rule-sets/current", async () => store.getRuleSet());

  app.get("/rule-sets/:version", async (req) => store.getRuleSet(versionParam.parse(req.params).version));

  app.post("/quotes", async (req, reply) => {
    const { customerId, cart } = quoteBody.parse(req.body);
    reply.code(201);
    return store.quote(customerId ?? null, cart);
  });

  app.get("/quotes/:id", async (req) => store.getQuote(parseId(req.params, "quote_not_found")));

  app.post("/orders", async (req, reply) => {
    const { quoteId } = checkoutBody.parse(req.body);
    const { order, created } = await store.checkout(quoteId);
    reply.code(created ? 201 : 200);
    return order;
  });

  app.get("/orders/:id", async (req) => store.getOrder(parseId(req.params, "order_not_found")));

  app.post("/orders/:id/returns", async (req, reply) => {
    const id = parseId(req.params, "order_not_found");
    const { lines } = returnBody.parse(req.body);
    reply.code(201);
    return store.returnLines(id, lines);
  });
}
