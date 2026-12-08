/**
 * Cost and quality per node budget, at the brief's shape: 30-line carts, 500 rules.
 * Quality is measured against a 20k-node search of the same cart. Usage: npx tsx harness/budget.ts
 * Source of the table above DEFAULT_NODE_BUDGET in app/src/engine/price.ts.
 */
import { performance } from "node:perf_hooks";
import { priceCart } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";

const r = rng(2026);
const cat = catalogue(r, 400, 40);
const rules = compileRuleSet(1, realisticRules(r, cat, 500, 40));
const ctx = { customerId: "c", visitNumber: 2 };
const carts = Array.from({ length: 150 }, () => {
  const c = randomCart(r, cat, 30, 3);
  while (c.lines.length < 30) {
    const p = r.pick(cat);
    c.lines.push({ sku: p.sku, category: p.category, unitPrice: p.price, qty: r.int(1, 3) });
  }
  return c;
});
const ref = carts.map((c) => priceCart(rules, c, ctx, { nodeBudget: 20_000 }).total);

// Two rounds; the first only warms up the JIT.
for (let round = 0; round < 2; round++) {
  for (const nodeBudget of [0, 100, 200, 300, 500]) {
    const ms: number[] = [];
    let below = 0;
    let missed = 0;
    let refSavings = 0;
    carts.forEach((c, i) => {
      const t = performance.now();
      const q = priceCart(rules, c, ctx, { nodeBudget });
      ms.push(performance.now() - t);
      refSavings += q.subtotal - ref[i];
      if (q.total > ref[i]) {
        below++;
        missed += q.total - ref[i];
      }
    });
    if (round === 0) continue;
    ms.sort((a, b) => a - b);
    const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
    console.log(
      `nodes=${nodeBudget}: mean ${mean.toFixed(1)} p50 ${ms[75].toFixed(1)} p95 ${ms[142].toFixed(1)} ms; ` +
        `worse than the 20k-node price on ${below}/150 carts, ${((100 * missed) / refSavings).toFixed(2)}% of savings missed`,
    );
  }
}
