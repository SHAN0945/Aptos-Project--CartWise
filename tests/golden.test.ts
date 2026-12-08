import { describe, expect, it } from "vitest";
import { goldenCarts } from "../harness/golden.js";
import { oracleTotal } from "../harness/oracle.js";
import { priceCart, priceCartGreedy } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";

/**
 * The golden pack: hand-computed totals, confirmed three ways. A wrong hand calculation shows up
 * as an oracle mismatch; a wrong engine as an engine mismatch; a case that is not really
 * adversarial as greedy getting it right.
 */
describe("golden pack", () => {
  it("has 40 carts, 8 of them adversarial for greedy", () => {
    expect(goldenCarts).toHaveLength(40);
    expect(goldenCarts.filter((g) => g.greedyWrong)).toHaveLength(8);
    expect(new Set(goldenCarts.map((g) => g.id)).size).toBe(40);
  });

  for (const g of goldenCarts) {
    it(`${g.id} ${g.name}`, () => {
      const rs = compileRuleSet(1, g.rules);
      const ctx = g.ctx ?? {};
      const q = priceCart(rs, g.cart, ctx);

      expect(oracleTotal(rs, g.cart, ctx), "brute-force oracle").toBe(g.expected.total);
      expect(q.total, "engine").toBe(g.expected.total);
      expect(q.trace.search.complete).toBe(true);
      if (g.expected.applied) expect(q.trace.applied.map((a) => a.rule).sort()).toEqual([...g.expected.applied].sort());
      if (g.expected.orderSplit) expect(q.lines.map((l) => l.orderDiscount)).toEqual(g.expected.orderSplit);
      expect(q.lines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0)).toBe(q.discount);

      const greedy = priceCartGreedy(rs, g.cart, ctx).total;
      if (g.greedyWrong) expect(greedy, "greedy should be wrong here").toBeGreaterThan(g.expected.total);
    });
  }
});
