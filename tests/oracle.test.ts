import { describe, expect, it } from "vitest";
import { catalogue, randomCart, randomRules, rng } from "../harness/gen.js";
import { oracleTotal } from "../harness/oracle.js";
import { priceCart, priceCartGreedy } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";

/**
 * The test that tries to break the design: thousands of random small carts with
 * adversarial rule mixes. The engine must match brute force exactly, every time.
 */
describe("engine vs brute-force oracle", () => {
  it("finds the optimal total on 10,000 random carts", () => {
    let greedyWrong = 0;
    let discounted = 0;
    for (let seed = 1; seed <= 10000; seed++) {
      const r = rng(seed);
      const cat = catalogue(r, 6, 3);
      const rules = compileRuleSet(1, randomRules(r, cat, r.int(1, 5), 3));
      const cart = randomCart(r, cat, 3, 3);
      const ctx = { customerId: "c", visitNumber: r.int(1, 3) };
      const q = priceCart(rules, cart, ctx, { nodeBudget: 1_000_000 });
      const expected = oracleTotal(rules, cart, ctx);
      if (q.total !== expected) {
        throw new Error(`seed ${seed}: engine ${q.total} != oracle ${expected}\n${JSON.stringify({ cart, rules: rules.rules.map((x) => x.id), trace: q.trace })}`);
      }
      expect(q.trace.search.complete).toBe(true);
      const lineSum = q.lines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0);
      expect(lineSum).toBe(q.discount);
      if (q.discount > 0) discounted++;
      if (priceCartGreedy(rules, cart, ctx).total > expected) greedyWrong++;
    }
    // Guard against a vacuous pass: the data must actually exercise discounts and greedy's failures.
    console.log(`oracle: ${discounted}/10000 carts discounted, greedy wrong on ${greedyWrong}`);
    expect(discounted).toBeGreaterThan(5000);
    expect(greedyWrong).toBeGreaterThan(100);
  });
});
