import { randomUUID } from "node:crypto";
import pg from "pg";
import type { PriceResult } from "../engine/price.js";
import { compileRuleSet, type Rule } from "../engine/rules.js";
import type { Cart, PricingContext } from "../engine/types.js";
import { InlinePricer, type Pricer } from "../pricing/pricer.js";

// int8 columns (money) come back from pg as strings by default. Amounts here always fit in a double.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 out of range: ${v}`);
  return n;
});

/** An error with an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

// Two-key advisory locks: the first key names the lock space.
const LOCK_PUBLISH = 1;
const LOCK_CUSTOMER = 2;

export interface StoreOptions {
  quoteTtlSeconds?: number;
}

export interface QuoteView extends PriceResult {
  quoteId: string;
  customerId: string | null;
  expiresAt: string;
}

export interface OrderView extends PriceResult {
  orderId: string;
  quoteId: string;
  customerId: string | null;
  createdAt: string;
}

export interface ReturnView {
  orderId: string;
  refund: number;
  lines: { line: number; refund: number }[];
}

interface QuoteRow {
  id: string;
  version: number;
  customer_id: string | null;
  cart: Cart;
  ctx: PricingContext;
  result: PriceResult;
  total: number;
  expires_at: Date;
  expired: boolean;
}

interface OrderRow {
  id: string;
  quote_id: string;
  customer_id: string | null;
  result: PriceResult;
  created_at: Date;
}

type Db = pg.Pool | pg.PoolClient;

export class Store {
  private readonly rules = new Map<number, Rule[]>();
  private readonly ttl: number;

  constructor(
    private readonly pool: pg.Pool,
    opts: StoreOptions = {},
    private readonly pricer: Pricer = new InlinePricer(),
  ) {
    this.ttl = opts.quoteTtlSeconds ?? 900;
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // ---------- rule sets ----------

  /** Validate, then store as the next version. Throws ZodError on invalid rules. */
  async publish(rules: unknown): Promise<{ version: number; publishedAt: string }> {
    compileRuleSet(0, rules); // validate before taking the lock
    return this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock($1, 0)", [LOCK_PUBLISH]);
      const { rows } = await c.query<{ version: number; published_at: Date }>(
        `INSERT INTO rule_sets (version, rules)
         SELECT COALESCE(MAX(version), 0) + 1, $1::jsonb FROM rule_sets
         RETURNING version, published_at`,
        [JSON.stringify(rules)],
      );
      return { version: rows[0].version, publishedAt: rows[0].published_at.toISOString() };
    });
  }

  async currentVersion(db: Db = this.pool): Promise<number> {
    const { rows } = await db.query<{ v: number | null }>("SELECT MAX(version) AS v FROM rule_sets");
    if (rows[0].v === null) throw new ApiError(503, "no_rule_set_published");
    return rows[0].v;
  }

  async getRuleSet(version?: number): Promise<{ version: number; rules: unknown; publishedAt: string }> {
    const v = version ?? (await this.currentVersion());
    const { rows } = await this.pool.query<{ rules: unknown; published_at: Date }>(
      "SELECT rules, published_at FROM rule_sets WHERE version = $1",
      [v],
    );
    if (rows.length === 0) throw new ApiError(404, "rule_set_not_found");
    return { version: v, rules: rows[0].rules, publishedAt: rows[0].published_at.toISOString() };
  }

  /** A version's rules, as published (validated then). Versions are immutable, so cached forever. */
  private async ruleSet(version: number, db: Db = this.pool): Promise<Rule[]> {
    const hit = this.rules.get(version);
    if (hit) return hit;
    const { rows } = await db.query<{ rules: Rule[] }>("SELECT rules FROM rule_sets WHERE version = $1", [version]);
    if (rows.length === 0) throw new ApiError(404, "rule_set_not_found");
    this.rules.set(version, rows[0].rules);
    return rows[0].rules;
  }

  // ---------- customer context ----------

  /** Visit number this calendar month (UTC) and the limited rules the customer holds a live claim on. */
  private async customerCtx(db: Db, customerId: string | null): Promise<PricingContext> {
    if (!customerId) return {};
    const [visits, claims] = await Promise.all([
      db.query<{ n: number }>(
        "SELECT COUNT(*)::int AS n FROM orders WHERE customer_id = $1 AND created_at >= date_trunc('month', now(), 'UTC')",
        [customerId],
      ),
      db.query<{ rule_id: string }>(
        "SELECT DISTINCT rule_id FROM claims WHERE customer_id = $1 AND expires_at > now() ORDER BY rule_id",
        [customerId],
      ),
    ]);
    return { customerId, visitNumber: visits.rows[0].n + 1, claimedRuleIds: claims.rows.map((r) => r.rule_id) };
  }

  // ---------- quotes ----------

  async quote(customerId: string | null, cart: Cart): Promise<QuoteView> {
    const version = await this.currentVersion();
    const [rules, ctx] = await Promise.all([this.ruleSet(version), this.customerCtx(this.pool, customerId)]);
    const result = await this.pricer.price(version, rules, cart, ctx);
    const id = randomUUID();
    const { rows } = await this.pool.query<{ expires_at: Date }>(
      `INSERT INTO quotes (id, version, customer_id, cart, ctx, result, total, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))
       RETURNING expires_at`,
      [id, version, customerId, JSON.stringify(cart), JSON.stringify(ctx), JSON.stringify(result), result.total, this.ttl],
    );
    return { quoteId: id, customerId, expiresAt: rows[0].expires_at.toISOString(), ...result };
  }

  async getQuote(id: string): Promise<QuoteView> {
    const q = await this.loadQuote(this.pool, id);
    return { quoteId: q.id, customerId: q.customer_id, expiresAt: q.expires_at.toISOString(), ...q.result };
  }

  private async loadQuote(db: Db, id: string): Promise<QuoteRow> {
    const { rows } = await db.query<QuoteRow>(
      "SELECT id, version, customer_id, cart, ctx, result, total, expires_at, expires_at <= now() AS expired FROM quotes WHERE id = $1",
      [id],
    );
    if (rows.length === 0) throw new ApiError(404, "quote_not_found");
    return rows[0];
  }

  // ---------- checkout ----------

  /**
   * Turn a quote into an order. Idempotent per quote: a repeat returns the same order with created=false.
   * For a known customer, a per-customer advisory lock serializes checkouts across replicas, and the
   * customer context is re-read under it. If that context changed since the quote (another order used
   * a once-per-customer rule, or moved the visit count) the cart is repriced at the quote's version;
   * a different total is a 409, never a silent price change.
   */
  async checkout(quoteId: string): Promise<{ order: OrderView; created: boolean }> {
    return this.tx(async (c) => {
      const q = await this.loadQuote(c, quoteId);
      if (q.customer_id) await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [LOCK_CUSTOMER, q.customer_id]);
      const existing = await this.loadOrderByQuote(c, quoteId);
      if (existing) return { order: existing, created: false };
      if (q.expired) throw new ApiError(410, "quote_expired", { expiresAt: q.expires_at.toISOString() });

      let result = q.result;
      const ctx = await this.customerCtx(c, q.customer_id);
      if (!sameCtx(ctx, q.ctx)) {
        result = await this.pricer.price(q.version, await this.ruleSet(q.version, c), q.cart, ctx);
        if (result.total !== q.total) {
          throw new ApiError(409, "quote_stale", { quotedTotal: q.total, currentTotal: result.total });
        }
      }

      const id = randomUUID();
      const ins = await c.query<{ created_at: Date }>(
        `INSERT INTO orders (id, quote_id, customer_id, version, result, total) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (quote_id) DO NOTHING RETURNING created_at`,
        [id, quoteId, q.customer_id, q.version, JSON.stringify(result), result.total],
      );
      if (ins.rows.length === 0) {
        // Anonymous quote checked out concurrently by another request: return that order.
        return { order: (await this.loadOrderByQuote(c, quoteId))!, created: false };
      }

      if (q.customer_id) {
        const limits = new Map((await this.ruleSet(q.version, c)).map((r) => [r.id, r.oncePerCustomerDays]));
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
        order: { orderId: id, quoteId, customerId: q.customer_id, createdAt: ins.rows[0].created_at.toISOString(), ...result },
        created: true,
      };
    });
  }

  async getOrder(id: string): Promise<OrderView> {
    const { rows } = await this.pool.query<OrderRow>(
      "SELECT id, quote_id, customer_id, result, created_at FROM orders WHERE id = $1",
      [id],
    );
    if (rows.length === 0) throw new ApiError(404, "order_not_found");
    return orderView(rows[0]);
  }

  private async loadOrderByQuote(db: Db, quoteId: string): Promise<OrderView | null> {
    const { rows } = await db.query<OrderRow>(
      "SELECT id, quote_id, customer_id, result, created_at FROM orders WHERE quote_id = $1",
      [quoteId],
    );
    return rows.length ? orderView(rows[0]) : null;
  }

  // ---------- returns ----------

  /**
   * Refund whole lines at what the customer paid for them (net of item and order discounts).
   * Claims are kept: returning goods does not hand a once-per-customer promotion back.
   */
  async returnLines(orderId: string, lines: readonly number[]): Promise<ReturnView> {
    const wanted = [...new Set(lines)].sort((a, b) => a - b);
    return this.tx(async (c) => {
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
}

function orderView(r: OrderRow): OrderView {
  return { orderId: r.id, quoteId: r.quote_id, customerId: r.customer_id, createdAt: r.created_at.toISOString(), ...r.result };
}

function sameCtx(a: PricingContext, b: PricingContext): boolean {
  return (
    a.visitNumber === b.visitNumber &&
    (a.claimedRuleIds ?? []).join("\u0000") === (b.claimedRuleIds ?? []).join("\u0000")
  );
}
