import { describe, expect, it } from "vitest";
import { catalogue, randomCart, randomRules, rng, type Rng } from "../harness/gen.js";
import { priceCart } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import type { Cart } from "../app/src/engine/types.js";

/**
 * Metamorphic tests: no expected answer is needed. Each test changes the input in a way whose
 * effect on the best price is known in advance, and checks the engine agrees with itself.
 * Every search here runs to completion, so both sides are proven optima.
 */
type RawRule = ReturnType<typeof randomRules>[number] & Record<string, unknown>;

const SEEDS = 5000;
const FULL = { nodeBudget: 1_000_000 };

function scenario(seed: number) {
  const r = rng(seed);
  const cat = catalogue(r, r.int(3, 8), r.int(1, 3));
  const rules = randomRules(r, cat, r.int(1, 6), 3) as RawRule[];
  const cart = randomCart(r, cat, 4, 3);
  const ctx = { customerId: "c", visitNumber: r.int(1, 3) };
  return { r, rules, cart, ctx };
}

function total(rules: readonly RawRule[], cart: Cart, ctx: object): number {
  const q = priceCart(compileRuleSet(1, rules), cart, ctx, FULL);
  expect(q.trace.search.complete).toBe(true);
  return q.total;
}

function shuffle<T>(r: Rng, xs: readonly T[]): T[] {
  const out = xs.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Run `check` over many seeds and report the first failing seed, so it can be replayed. */
function forSeeds(check: (seed: number) => void) {
  for (let seed = 1; seed <= SEEDS; seed++) {
    try {
      check(seed);
    } catch (e) {
      throw new Error(`seed ${seed}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

describe("metamorphic relations of the best price", () => {
  it("does not depend on how quantities are split into lines", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const k = cart.lines.findIndex((l) => l.qty >= 2);
      if (k < 0) return;
      const a = r.int(1, cart.lines[k].qty - 1);
      const split = [...cart.lines];
      split.splice(k, 1, { ...cart.lines[k], qty: a }, { ...cart.lines[k], qty: cart.lines[k].qty - a });
      expect(total(rules, { lines: split }, ctx)).toBe(total(rules, cart, ctx));
    });
  });

  it("does not depend on the order of cart lines or of rules", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const base = total(rules, cart, ctx);
      expect(total(shuffle(r, rules), { lines: shuffle(r, cart.lines) }, ctx)).toBe(base);
    });
  });

  it("does not depend on rule ids: renaming every rule leaves the total unchanged", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const names = shuffle(r, rules.map((_, i) => `X${i}`));
      const renamed = rules.map((x, i) => ({ ...x, id: names[i] }));
      expect(total(renamed, cart, ctx)).toBe(total(rules, cart, ctx));
    });
  });

  it("uses priorities only to break ties: random priorities never change the total", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const repriorities = rules.map((x) => ({ ...x, priority: r.int(-5, 5) }));
      expect(total(repriorities, cart, ctx)).toBe(total(rules, cart, ctx));
    });
  });

  it("never gets cheaper when a rule is removed (every promotion is optional)", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const without = rules.filter((_, i) => i !== r.int(0, rules.length - 1));
      expect(total(without, cart, ctx)).toBeGreaterThanOrEqual(total(rules, cart, ctx));
    });
  });

  it("ignores rules that cannot apply: unknown skus, unreachable thresholds", () => {
    forSeeds((seed) => {
      const { rules, cart, ctx } = scenario(seed);
      const before = priceCart(compileRuleSet(1, rules), cart, ctx, FULL);
      const extra = [
        ...rules,
        { id: "ZZ-item", type: "percent_off", target: { skus: ["not-in-catalogue"] }, percent: 90 },
        { id: "ZZ-bundle", type: "bundle", items: [{ target: { categories: ["no-such-category"] }, qty: 1 }], price: 0 },
        { id: "ZZ-order", type: "spend_threshold", minSubtotal: 10_000_000, percent: 50 },
      ] as RawRule[];
      const after = priceCart(compileRuleSet(1, extra), cart, ctx, FULL);
      expect(after.total).toBe(before.total);
      expect(after.trace.applied).toEqual(before.trace.applied);
    });
  });

  it("is unchanged by a duplicate of a non-stackable item rule (a unit takes one such rule)", () => {
    forSeeds((seed) => {
      const { r, rules, cart, ctx } = scenario(seed);
      const items = rules.filter((x) => (x.type === "percent_off" || x.type === "fixed_off") && !x.stackable);
      if (!items.length) return;
      // Same group too: a twin outside the group would escape its exclusivity, a real new option.
      const twin = { ...items[r.int(0, items.length - 1)], id: "TWIN" };
      expect(total([...rules, twin], cart, ctx)).toBe(total(rules, cart, ctx));
    });
  });
});
