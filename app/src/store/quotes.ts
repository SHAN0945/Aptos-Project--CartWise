import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { PriceOptions, PriceResult } from "../engine/price.js";
import type { Cart, PricingContext } from "../engine/types.js";
import type { Pricer } from "../pricing/pricer.js";
import { customerContext } from "./customers.js";
import { ApiError, type Db } from "./db.js";
import type { RuleSets } from "./rule-sets.js";

export interface QuoteView extends PriceResult {
  quoteId: string;
  customerId: string | null;
  expiresAt: string;
}

export interface ReplayView extends PriceResult {
  quoteId: string;
  /** True when the replay reproduces the stored quote exactly: lines, total and trace. */
  matches: boolean;
  quotedTotal: number;
  quotedAt: string;
}

/** A stored quote: everything a replay or a checkout needs. */
export interface QuoteRow {
  id: string;
  version: number;
  customer_id: string | null;
  cart: Cart;
  ctx: PricingContext;
  engine: PriceOptions;
  result: PriceResult;
  total: number;
  created_at: Date;
  expires_at: Date;
  expired: boolean;
}

/**
 * Quoting is read-only apart from storing the quote: it reserves nothing. Each quote records its
 * rule-set version, customer context and search budgets, so a replay reprices it exactly.
 */
export class Quotes {
  constructor(
    private readonly pool: pg.Pool,
    private readonly ruleSets: RuleSets,
    private readonly pricer: Pricer,
    private readonly engine: Required<PriceOptions>,
    private readonly ttlSeconds: number,
  ) {}

  /** `timing`, if given, receives milliseconds per stage (sent back as a Server-Timing header). */
  async create(customerId: string | null, cart: Cart, timing?: Record<string, number>): Promise<QuoteView> {
    let t = performance.now();
    const lap = (name: string) => {
      const now = performance.now();
      if (timing) timing[name] = now - t;
      t = now;
    };
    const version = await this.ruleSets.current();
    const [rules, ctx] = await Promise.all([this.ruleSets.rules(version), customerContext(this.pool, customerId)]);
    lap("read");
    const result = await this.pricer.price(version, rules, cart, ctx, this.engine);
    lap("price");
    const id = randomUUID();
    const { rows } = await this.pool.query<{ expires_at: Date }>(
      `INSERT INTO quotes (id, version, customer_id, cart, ctx, engine, result, total, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       RETURNING expires_at`,
      [id, version, customerId, JSON.stringify(cart), JSON.stringify(ctx), JSON.stringify(this.engine), JSON.stringify(result), result.total, this.ttlSeconds],
    );
    lap("write");
    return { quoteId: id, customerId, expiresAt: rows[0].expires_at.toISOString(), ...result };
  }

  async get(id: string): Promise<QuoteView> {
    const q = await this.load(this.pool, id);
    return { quoteId: q.id, customerId: q.customer_id, expiresAt: q.expires_at.toISOString(), ...q.result };
  }

  /**
   * Reprice a stored quote exactly as it was priced: same rule-set version, cart, customer context
   * and search budgets, however many versions have been published since. Nothing is written.
   */
  async replay(id: string): Promise<ReplayView> {
    const q = await this.load(this.pool, id);
    const result = await this.pricer.price(q.version, await this.ruleSets.rules(q.version), q.cart, q.ctx, q.engine);
    return {
      quoteId: q.id,
      matches: isDeepStrictEqual(result, q.result),
      quotedTotal: q.total,
      quotedAt: q.created_at.toISOString(),
      ...result,
    };
  }

  async load(db: Db, id: string): Promise<QuoteRow> {
    const { rows } = await db.query<QuoteRow>(
      `SELECT id, version, customer_id, cart, ctx, engine, result, total, created_at, expires_at,
              expires_at <= now() AS expired
       FROM quotes WHERE id = $1`,
      [id],
    );
    if (rows.length === 0) throw new ApiError(404, "quote_not_found");
    return rows[0];
  }
}
