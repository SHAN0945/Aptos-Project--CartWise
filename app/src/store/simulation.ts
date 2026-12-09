import { performance } from "node:perf_hooks";
import type pg from "pg";
import { priceCart, type PriceOptions } from "../engine/price.js";
import { compileRuleSet } from "../engine/rules.js";
import type { Cart, PricingContext } from "../engine/types.js";

export interface SimulationView {
  from: string;
  to: string;
  orders: number;
  truncated: boolean;
  actualTotal: number;
  draftTotal: number;
  difference: number; // draftTotal - actualTotal: negative means customers would have paid less
  rules: { rule: string; orders: number; saving: number }[];
  biggestChanges: { orderId: string; actual: number; draft: number }[];
}

/** Most orders one simulation reprices; the rest of the window is reported as truncated. */
export const MAX_SIMULATED_ORDERS = 20_000;

/** Level 3: "what would last week's orders have cost under this draft?" */
export class Simulations {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * What would orders placed in [from, to) have cost under a draft rule set? The draft is validated
   * and compiled but never published. Each order's cart is repriced with the customer context and
   * search budgets its quote was priced with. It is an occasional back-office call, not the hot path.
   */
  async run(draft: unknown, from: Date, to: Date): Promise<SimulationView> {
    const cs = compileRuleSet(0, draft); // ZodError -> 400
    const { rows } = await this.pool.query<{ id: string; total: number; cart: Cart; ctx: PricingContext; engine: PriceOptions }>(
      `SELECT o.id, o.total, q.cart, q.ctx, q.engine
       FROM orders o JOIN quotes q ON q.id = o.quote_id
       WHERE o.created_at >= $1 AND o.created_at < $2
       ORDER BY o.created_at, o.id
       LIMIT $3`,
      [from, to, MAX_SIMULATED_ORDERS + 1],
    );
    const truncated = rows.length > MAX_SIMULATED_ORDERS;
    const orders = rows.slice(0, MAX_SIMULATED_ORDERS);
    let actualTotal = 0;
    let draftTotal = 0;
    const byRule = new Map<string, { orders: number; saving: number }>();
    const changes: { orderId: string; actual: number; draft: number }[] = [];
    // Simulation prices on this replica's main thread (drafts are one-off, so not worth shipping to
    // the workers' per-version caches). Yield after every few ms of work, so quotes and checkouts
    // on this replica wait at most one slice, not the whole simulation.
    let slice = performance.now();
    for (let i = 0; i < orders.length; i++) {
      if (performance.now() - slice > 4) {
        await new Promise((r) => setImmediate(r));
        slice = performance.now();
      }
      const o = orders[i];
      const q = priceCart(cs, o.cart, o.ctx, o.engine);
      actualTotal += o.total;
      draftTotal += q.total;
      if (q.total !== o.total) changes.push({ orderId: o.id, actual: o.total, draft: q.total });
      for (const a of q.trace.applied) {
        const e = byRule.get(a.rule) ?? { orders: 0, saving: 0 };
        e.orders++;
        e.saving += a.saving;
        byRule.set(a.rule, e);
      }
    }
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      orders: orders.length,
      truncated,
      actualTotal,
      draftTotal,
      difference: draftTotal - actualTotal,
      rules: [...byRule].map(([rule, e]) => ({ rule, ...e })).sort((a, b) => b.saving - a.saving || (a.rule < b.rule ? -1 : 1)),
      biggestChanges: changes
        .sort((a, b) => Math.abs(b.draft - b.actual) - Math.abs(a.draft - a.actual) || (a.orderId < b.orderId ? -1 : 1))
        .slice(0, 10),
    };
  }
}
