import { describe, expect, it } from "vitest";
import { catalogue, randomCart, realisticRules, randomRules, rng } from "../harness/gen.js";
import { priceCart } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";

/**
 * Searching a cart in independent parts must give exactly the total of searching it whole.
 * Compared on carts where the whole-cart search finishes, so its answer is proven optimal.
 */
describe("searching in independent parts", () => {
  it("matches the proven whole-cart optimum on 600 medium carts", { timeout: 120_000 }, () => {
    let split = 0;
    let compared = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed);
      const cat = catalogue(r, 40, 8);
      const raw = seed % 2 ? realisticRules(r, cat, 60, 8) : randomRules(r, cat, r.int(4, 12), 8);
      const rules = compileRuleSet(1, raw);
      const cart = randomCart(r, cat, 10, 2);
      const ctx = { customerId: "c", visitNumber: r.int(1, 3) };
      const whole = priceCart(rules, cart, ctx, { nodeBudget: 200_000, split: false });
      if (!whole.trace.search.complete) continue;
      const parts = priceCart(rules, cart, ctx, { nodeBudget: 200_000 });
      compared++;
      if (parts.trace.search.parts > 1) split++;
      if (parts.total !== whole.total) {
        throw new Error(`seed ${seed}: split ${parts.total} != whole ${whole.total} (${parts.trace.search.parts} parts)`);
      }
      expect(parts.lines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0)).toBe(parts.discount);
    }
    console.log(`compared ${compared} carts, ${split} of them split`);
    expect(compared).toBeGreaterThan(400);
    expect(split).toBeGreaterThan(100); // the comparison must actually exercise the split
  });
});
