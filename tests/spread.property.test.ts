import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { catalogue, randomCart, randomRules, rng } from "../harness/gen.js";
import { spread } from "../app/src/engine/money.js";
import { priceCart, refundForLines } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";

/** Property-based tests for the exact-sum spread (fast-check shrinks any failure to a minimal case). */
const weights = fc.array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 1, maxLength: 40 });

describe("spread: property-based", () => {
  it("parts always add up to exactly the total", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), weights, (total, w) => {
        expect(spread(total, w).reduce((a, b) => a + b, 0)).toBe(total);
      }),
      { numRuns: 5000 },
    );
  });

  it("each part is within one cent of its exact proportional share", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), weights, (total, w) => {
        const sum = w.reduce((a, b) => a + b, 0);
        fc.pre(sum > 0);
        spread(total, w).forEach((part, i) => {
          // |part - total * w_i / sum| < 1, in exact integer arithmetic
          expect(Math.abs(part * sum - total * w[i])).toBeLessThan(sum);
        });
      }),
      { numRuns: 5000 },
    );
  });

  it("never gives a line more than its own amount when the total fits, so no net goes negative", () => {
    fc.assert(
      fc.property(weights, fc.double({ min: 0, max: 1, noNaN: true }), (w, f) => {
        const sum = w.reduce((a, b) => a + b, 0);
        const total = Math.floor(sum * f);
        spread(total, w).forEach((part, i) => expect(part).toBeLessThanOrEqual(w[i]));
      }),
      { numRuns: 5000 },
    );
  });

  it("equal lines differ by at most one cent, and the extra cent goes to the later line", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 1, max: 100_000 }), fc.integer({ min: 2, max: 30 }), (total, v, n) => {
        const parts = spread(total, new Array(n).fill(v));
        expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
        for (let i = 1; i < n; i++) expect(parts[i]).toBeGreaterThanOrEqual(parts[i - 1]);
      }),
      { numRuns: 3000 },
    );
  });

  it("is deterministic and does not depend on anything but its inputs", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), weights, (total, w) => {
        expect(spread(total, w)).toEqual(spread(total, [...w]));
      }),
      { numRuns: 2000 },
    );
  });
});

describe("priced carts: property-based", () => {
  it("line amounts reconcile and any partial return plus the rest refunds exactly the total", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), (seed, pick) => {
        const r = rng(seed);
        const cat = catalogue(r, 8, 3);
        const rules = compileRuleSet(1, randomRules(r, cat, r.int(1, 8), 3));
        const cart = randomCart(r, cat, 8, 3);
        const q = priceCart(rules, cart, { customerId: "c", visitNumber: r.int(1, 3) });

        expect(q.lines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0)).toBe(q.discount);
        expect(q.subtotal - q.discount).toBe(q.total);
        for (const l of q.lines) {
          expect(l.net).toBe(l.gross - l.itemDiscount - l.orderDiscount);
          expect(l.net).toBeGreaterThanOrEqual(0);
        }
        const returned = q.lines.map((l) => l.line).filter((i) => pick[i % pick.length]);
        const kept = q.lines.map((l) => l.line).filter((i) => !returned.includes(i));
        expect(refundForLines(q, returned) + refundForLines(q, kept)).toBe(q.total);
      }),
      { numRuns: 2000 },
    );
  });
});
