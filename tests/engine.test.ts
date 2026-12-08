import { describe, expect, it } from "vitest";
import { spread } from "../app/src/engine/money.js";
import { priceCart, priceCartGreedy, refundForLines } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import type { Cart } from "../app/src/engine/types.js";

const shirtsAndCap: Cart = {
  lines: [
    { sku: "shirt", category: "tops", unitPrice: 2000, qty: 2 },
    { sku: "cap", category: "hats", unitPrice: 1000, qty: 1 },
  ],
};

describe("best-price search", () => {
  const rules = compileRuleSet(12, [
    { id: "X", type: "buy_x_get_y", buy: { target: { skus: ["shirt"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } },
    { id: "Y", type: "percent_off", target: { skus: ["shirt"] }, percent: 40 },
  ]);

  it("beats greedy on the shirts-and-cap cart (PDF example)", () => {
    const q = priceCart(rules, shirtsAndCap);
    expect(q.total).toBe(3400);
    expect(q.trace.applied).toEqual([{ rule: "Y", scope: "units", units: ["shirt#1", "shirt#2"], saving: 1600 }]);
    expect(q.trace.rejected).toEqual([{ rule: "X", reason: "worse_total" }]);
    expect(q.trace.version).toBe(12);
    expect(priceCartGreedy(rules, shirtsAndCap).total).toBe(4000);
  });

  it("uses each unit for at most one non-stackable promotion", () => {
    const q = priceCart(rules, shirtsAndCap);
    const used = q.trace.applied.flatMap((a) => a.units);
    expect(new Set(used).size).toBe(used.length);
  });
});

describe("exclusivity and tie-breaks", () => {
  const cart: Cart = { lines: [{ sku: "burger", category: "food", unitPrice: 1000, qty: 2 }] };

  it("applies only one rule per exclusivity group and names the winner", () => {
    const rules = compileRuleSet(1, [
      { id: "P", type: "percent_off", group: "g1", target: { categories: ["food"] }, percent: 10 },
      { id: "Q", type: "percent_off", group: "g1", target: { categories: ["food"] }, percent: 15 },
    ]);
    const q = priceCart(rules, cart);
    expect(q.total).toBe(1700);
    expect(q.trace.applied.map((a) => a.rule)).toEqual(["Q"]);
    expect(q.trace.rejected).toEqual([{ rule: "P", reason: "exclusive_with:Q" }]);
  });

  it("breaks equal totals by higher priority, then lower rule id", () => {
    const rules = compileRuleSet(1, [
      { id: "B", type: "fixed_off", group: "g", priority: 5, target: { skus: ["burger"] }, amount: 100 },
      { id: "A", type: "fixed_off", group: "g", priority: 1, target: { skus: ["burger"] }, amount: 100 },
      { id: "C", type: "fixed_off", group: "g", priority: 5, target: { skus: ["burger"] }, amount: 100 },
    ]);
    expect(priceCart(rules, cart).trace.applied.map((a) => a.rule)).toEqual(["B"]);
  });

  it("gives an identical result 1,000 times", () => {
    const rules = compileRuleSet(3, [
      { id: "P", type: "percent_off", group: "g1", target: { categories: ["food"] }, percent: 10 },
      { id: "Q", type: "fixed_off", group: "g1", target: { categories: ["food"] }, amount: 100 },
      { id: "T", type: "spend_threshold", minSubtotal: 1500, amount: 200 },
    ]);
    const first = JSON.stringify(priceCart(rules, cart));
    for (let k = 0; k < 1000; k++) expect(JSON.stringify(priceCart(rules, cart))).toBe(first);
  });
});

describe("order-level discounts and exact spread", () => {
  const threeLines: Cart = {
    lines: [
      { sku: "a", category: "x", unitPrice: 1000, qty: 1 },
      { sku: "b", category: "x", unitPrice: 1000, qty: 1 },
      { sku: "c", category: "x", unitPrice: 1000, qty: 1 },
    ],
  };
  const tenOff = compileRuleSet(1, [{ id: "T", type: "spend_threshold", minSubtotal: 3000, amount: 1000 }]);

  it("spreads 1000 over three equal lines as 333/333/334", () => {
    expect(spread(1000, [1000, 1000, 1000])).toEqual([333, 333, 334]);
    const q = priceCart(tenOff, threeLines);
    expect(q.lines.map((l) => l.orderDiscount)).toEqual([333, 333, 334]);
    expect(q.total).toBe(2000);
  });

  it("refunds 666 when the line carrying 334 of the discount is returned", () => {
    const q = priceCart(tenOff, threeLines);
    expect(refundForLines(q, [2])).toBe(666);
  });

  it("does not apply a threshold that item discounts push the cart below, unless that is cheaper", () => {
    // Item rule saves 100 but drops the subtotal under the 3000 threshold that saves 1000.
    const rules = compileRuleSet(1, [
      { id: "I", type: "fixed_off", target: { skus: ["a"] }, amount: 100 },
      { id: "T", type: "spend_threshold", minSubtotal: 3000, amount: 1000 },
    ]);
    const q = priceCart(rules, threeLines);
    expect(q.total).toBe(2000);
    expect(q.trace.applied.map((a) => a.rule)).toEqual(["T"]);
  });

  it("line discounts always add up to the total discount", () => {
    const rules = compileRuleSet(1, [
      { id: "P", type: "percent_off", target: { skus: ["a"] }, percent: 33 },
      { id: "T", type: "spend_threshold", minSubtotal: 0, percent: 7 },
    ]);
    const q = priceCart(rules, threeLines);
    const sum = q.lines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0);
    expect(sum).toBe(q.discount);
    expect(q.subtotal - q.discount).toBe(q.total);
  });
});

describe("customer conditions", () => {
  const cart: Cart = { lines: [{ sku: "coffee", category: "drinks", unitPrice: 500, qty: 1 }] };
  const rules = compileRuleSet(1, [
    { id: "ONCE", type: "fixed_off", oncePerCustomerDays: 30, target: { skus: ["coffee"] }, amount: 200 },
    { id: "VISIT3", type: "nth_visit", n: 3, percent: 50 },
  ]);

  it("skips a once-per-30-days rule the customer already claimed, and says why", () => {
    const q = priceCart(rules, cart, { customerId: "c1", claimedRuleIds: ["ONCE"], visitNumber: 1 });
    expect(q.total).toBe(500);
    expect(q.trace.rejected).toEqual([
      { rule: "ONCE", reason: "customer_limit" },
      { rule: "VISIT3", reason: "visit_mismatch" },
    ]);
  });

  it("applies the nth-visit rule on exactly that visit", () => {
    const q = priceCart(rules, cart, { customerId: "c1", visitNumber: 3 });
    expect(q.trace.applied.map((a) => a.rule)).toEqual(["ONCE", "VISIT3"]);
    expect(q.total).toBe(150);
  });
});

describe("bundles and buy-x-get-y", () => {
  it("prices a bundle and frees the cheapest unit in a buy-2-get-1", () => {
    const rules = compileRuleSet(1, [
      { id: "MEAL", type: "bundle", items: [{ target: { skus: ["burger"] }, qty: 1 }, { target: { skus: ["fries"] }, qty: 1 }], price: 1000 },
      { id: "B2G1", type: "buy_x_get_y", buy: { target: { categories: ["drink"] }, qty: 2 }, get: { target: { categories: ["drink"] }, qty: 1 } },
    ]);
    const cart: Cart = {
      lines: [
        { sku: "burger", category: "main", unitPrice: 900, qty: 1 },
        { sku: "fries", category: "side", unitPrice: 400, qty: 1 },
        { sku: "cola", category: "drink", unitPrice: 300, qty: 2 },
        { sku: "water", category: "drink", unitPrice: 200, qty: 1 },
      ],
    };
    const q = priceCart(rules, cart);
    expect(q.total).toBe(1000 + 300 + 300); // bundle saves 300, water free
    expect(q.trace.applied.find((a) => a.rule === "B2G1")?.saving).toBe(200);
  });
});
