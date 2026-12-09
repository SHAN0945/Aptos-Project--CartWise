import type pg from "pg";
import { DEFAULT_NODE_BUDGET, DEFAULT_PASS_BUDGET, type PriceOptions } from "../engine/price.js";
import { InlinePricer, type Pricer } from "../pricing/pricer.js";
import { Orders } from "./orders.js";
import { Quotes } from "./quotes.js";
import { RuleSets } from "./rule-sets.js";
import { Simulations } from "./simulation.js";

export interface StoreOptions {
  quoteTtlSeconds?: number;
  /** Search budgets for new quotes. Each quote stores the values it used; replays reuse them. */
  engine?: PriceOptions;
}

/** Everything that touches Postgres, one part per area, sharing one pool, one pricer and one rule-set cache. */
export class Store {
  readonly ruleSets: RuleSets;
  readonly quotes: Quotes;
  readonly orders: Orders;
  readonly simulations: Simulations;

  constructor(pool: pg.Pool, opts: StoreOptions = {}, pricer: Pricer = new InlinePricer()) {
    const engine: Required<PriceOptions> = {
      nodeBudget: opts.engine?.nodeBudget ?? DEFAULT_NODE_BUDGET,
      passBudget: opts.engine?.passBudget ?? DEFAULT_PASS_BUDGET,
      split: opts.engine?.split ?? true,
    };
    this.ruleSets = new RuleSets(pool);
    this.quotes = new Quotes(pool, this.ruleSets, pricer, engine, opts.quoteTtlSeconds ?? 900);
    this.orders = new Orders(pool, this.ruleSets, this.quotes, pricer);
    this.simulations = new Simulations(pool);
  }
}
