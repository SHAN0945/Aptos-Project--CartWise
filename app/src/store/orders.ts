import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PriceResult } from "../engine/price.js";
import type { Pricer } from "../pricing/pricer.js";
import { customerContext, sameContext } from "./customers.js";
import { ApiError, LOCK_CUSTOMER, tx, type Db } from "./db.js";
import type { Quotes } from "./quotes.js";
import type { RuleSets } from "./rule-sets.js";

export interface OrderView extends PriceResult {
  orderId: string;
  quoteId: string;
  customerId: string | null;
  createdAt: string;
  quotedTotal: number;
  /** Priced again at checkout because the customer's state had changed; the trace says what changed. */
  repriced: boolean;
}

export interface ReturnView {
  orderId: string;
  refund: number;
  lines: { line: number; refund: number }[];
}

interface OrderRow {
  id: string;
  quote_id: string;
  customer_id: string | null;
  result: PriceResult;
  created_at: Date;
  quoted_total: number;
  repriced: boolean;
}

const ORDER_COLUMNS = "id, quote_id, customer_id, result, created_at, quoted_total, repriced";

/** Checkout and returns: the only places that change a customer's state. */
export class Orders {
  constructor(
    private readonly pool: pg.Pool,
    private readonly ruleSets: RuleSets,
    private readonly quotes: Quotes,
    private readonly pricer: Pricer,
  ) {}

  /**
   * Turn a quote into an order. Idempotent per quote: a repeat returns the same order with created=false.
   * For a known customer, a per-customer advisory lock serializes checkouts across replicas, and the
   * customer context is re-read under it. If that context changed since the quote (another order used
   * a once-per-customer rule, or moved the visit count) the cart is repriced at the quote's version
   * and the order is placed at that price, with repriced=true, the quoted total alongside, and the
   * reason in the trace (for example WELCOME rejected as customer_limit). This is the claim's only
   * reservation point: quotes reserve nothing, so an abandoned quote holds nothing back.
   */
  async checkout(quoteId: string): Promise<{ order: OrderView; created: boolean }> {
    return tx(this.pool, async (c) => {
      const q = await this.quotes.load(c, quoteId);
      if (q.customer_id) await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_CUSTOMER, q.customer_id]);
      const existing = await this.byQuote(c, quoteId);
      if (existing) return { order: existing, created: false };
      if (q.expired) throw new ApiError(410, "quote_expired", { expiresAt: q.expires_at.toISOString() });

      let result = q.result;
      const ctx = await customerContext(c, q.customer_id);
      if (!sameContext(ctx, q.ctx)) {
        result = await this.pricer.price(q.version, await this.ruleSets.rules(q.version, c), q.cart, ctx, q.engine);
      }
      const repriced = result !== q.result;

      const id = randomUUID();
      const ins = await c.query<{ created_at: Date }>(
        `INSERT INTO orders (id, quote_id, customer_id, version, result, total, quoted_total, repriced)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (quote_id) DO NOTHING RETURNING created_at`,
        [id, quoteId, q.customer_id, q.version, JSON.stringify(result), result.total, q.total, repriced],
      );
      if (ins.rows.length === 0) {
        // Anonymous quote checked out concurrently by another request: return that order.
        return { order: (await this.byQuote(c, quoteId))!, created: false };
      }

      if (q.customer_id) {
        const limits = new Map((await this.ruleSets.rules(q.version, c)).map((r) => [r.id, r.oncePerCustomerDays]));
        for (const a of result.trace.applied) {
          const days = limits.get(a.rule);
          if (days === undefined) continue;
          await c.query(
            `INSERT INTO claims (customer_id, rule_id, order_id, expires_at)
             VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
            [q.customer_id, a.rule, id, days],
          );
        }
      }
      return {
        order: {
          orderId: id,
          quoteId,
          customerId: q.customer_id,
          createdAt: ins.rows[0].created_at.toISOString(),
          quotedTotal: q.total,
          repriced,
          ...result,
        },
        created: true,
      };
    });
  }

  async get(id: string): Promise<OrderView> {
    const { rows } = await this.pool.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1`, [id]);
    if (rows.length === 0) throw new ApiError(404, "order_not_found");
    return orderView(rows[0]);
  }

  /**
   * Refund whole lines at what the customer paid for them (net of item and order discounts).
   * Claims are kept: returning goods does not hand a once-per-customer promotion back.
   */
  async returnLines(orderId: string, lines: readonly number[]): Promise<ReturnView> {
    const wanted = [...new Set(lines)].sort((a, b) => a - b);
    return tx(this.pool, async (c) => {
      const { rows } = await c.query<{ result: PriceResult }>("SELECT result FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      if (rows.length === 0) throw new ApiError(404, "order_not_found");
      const result = rows[0].result;
      const bad = wanted.filter((l) => l < 0 || l >= result.lines.length);
      if (bad.length) throw new ApiError(400, "unknown_line", { lines: bad });
      const done = await c.query<{ line: number }>(
        "SELECT line FROM returns WHERE order_id = $1 AND line = ANY($2::int[]) ORDER BY line",
        [orderId, wanted],
      );
      if (done.rows.length) throw new ApiError(409, "line_already_returned", { lines: done.rows.map((r) => r.line) });
      const out = wanted.map((line) => ({ line, refund: result.lines[line].net }));
      for (const r of out) {
        await c.query("INSERT INTO returns (order_id, line, refund) VALUES ($1, $2, $3)", [orderId, r.line, r.refund]);
      }
      return { orderId, refund: out.reduce((s, r) => s + r.refund, 0), lines: out };
    });
  }

  private async byQuote(db: Db, quoteId: string): Promise<OrderView | null> {
    const { rows } = await db.query<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders WHERE quote_id = $1`, [quoteId]);
    return rows.length ? orderView(rows[0]) : null;
  }
}

function orderView(r: OrderRow): OrderView {
  return {
    orderId: r.id,
    quoteId: r.quote_id,
    customerId: r.customer_id,
    createdAt: r.created_at.toISOString(),
    quotedTotal: r.quoted_total,
    repriced: r.repriced,
    ...r.result,
  };
}
