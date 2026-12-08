import { performance } from "node:perf_hooks";
import { parentPort, workerData } from "node:worker_threads";
import { priceCart, type PriceOptions } from "../engine/price.js";
import { compileRuleSet, type CompiledRuleSet } from "../engine/rules.js";
import type { Cart, PricingContext } from "../engine/types.js";

/** Pricing worker: compiles each rule-set version once, then prices carts against it. */
const opts = (workerData as { price: PriceOptions }).price;
const compiled = new Map<number, CompiledRuleSet>();

parentPort!.on("message", (m: { id: number; version: number; rules?: unknown; cart: Cart; ctx: PricingContext }) => {
  const t = performance.now();
  try {
    let cs = compiled.get(m.version);
    if (!cs) {
      if (m.rules === undefined) throw new Error(`worker has no rules for version ${m.version}`);
      compiled.set(m.version, (cs = compileRuleSet(m.version, m.rules)));
    }
    const result = priceCart(cs, m.cart, m.ctx, opts);
    parentPort!.postMessage({ id: m.id, result, ms: performance.now() - t });
  } catch (e) {
    parentPort!.postMessage({ id: m.id, error: e instanceof Error ? e.message : String(e), ms: performance.now() - t });
  }
});
