/** Seeded random carts and rule sets. Same seed -> same data, so failures are reproducible. */
import type { Cart } from "../app/src/engine/types.js";

export function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0; // mulberry32
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)];
  return { next, int, pick };
}

export type Rng = ReturnType<typeof rng>;

/** A catalogue of `skuCount` skus spread over `catCount` categories. */
export function catalogue(r: Rng, skuCount: number, catCount: number) {
  return Array.from({ length: skuCount }, (_, i) => ({
    sku: `s${i}`,
    category: `c${i % catCount}`,
    price: r.pick([100, 250, 400, 500, 799, 1000, 1250, 2000]),
  }));
}

export function randomCart(r: Rng, cat: ReturnType<typeof catalogue>, maxLines: number, maxQty: number): Cart {
  const lines = Array.from({ length: r.int(1, maxLines) }, () => {
    const p = r.pick(cat);
    return { sku: p.sku, category: p.category, unitPrice: p.price, qty: r.int(1, maxQty) };
  });
  return { lines };
}

/**
 * A realistic active rule set for load tests: mostly item promotions on specific skus,
 * a few category-wide ones, few order-level rules, half in one of 20 exclusivity groups.
 */
export function realisticRules(r: Rng, cat: ReturnType<typeof catalogue>, count: number, cats: number) {
  const target = () => (r.next() < 0.8 ? { skus: [r.pick(cat).sku, r.pick(cat).sku] } : { categories: [`c${r.int(0, cats - 1)}`] });
  return Array.from({ length: count }, (_, i) => {
    const common = {
      id: `R${String(i).padStart(3, "0")}`,
      priority: r.int(0, 5),
      ...(r.next() < 0.5 ? { group: `g${r.int(0, 19)}` } : {}),
    };
    const roll = r.next();
    if (roll < 0.45) return { ...common, type: "percent_off", target: target(), percent: r.pick([5, 10, 15, 20, 25, 30, 40]), stackable: r.next() < 0.1 };
    if (roll < 0.7) return { ...common, type: "fixed_off", target: target(), amount: r.pick([50, 100, 200, 300]), stackable: r.next() < 0.1 };
    if (roll < 0.82) return { ...common, type: "buy_x_get_y", buy: { target: target(), qty: r.int(1, 2) }, get: { target: target(), qty: 1 } };
    if (roll < 0.92) {
      return {
        ...common,
        type: "bundle",
        items: [{ target: target(), qty: 1 }, { target: target(), qty: 1 }],
        price: r.pick([500, 900, 1500, 2500]),
      };
    }
    if (roll < 0.97) return { ...common, type: "spend_threshold", minSubtotal: r.pick([2000, 5000, 10000]), ...(r.next() < 0.5 ? { percent: 5 } : { amount: 500 }) };
    return { ...common, type: "nth_visit", n: r.int(1, 4), percent: 10 };
  });
}

/** Random rules of every type over the catalogue. Groups and priorities collide on purpose. */
export function randomRules(r: Rng, cat: ReturnType<typeof catalogue>, count: number, cats: number) {
  const target = () =>
    r.next() < 0.5 ? { skus: [r.pick(cat).sku] } : { categories: [`c${r.int(0, cats - 1)}`] };
  const common = (i: number) => ({
    id: `R${String(i).padStart(3, "0")}`,
    priority: r.int(0, 2),
    ...(r.next() < 0.4 ? { group: `g${r.int(0, 1)}` } : {}),
  });
  return Array.from({ length: count }, (_, i) => {
    switch (r.int(0, 5)) {
      case 0:
        return { ...common(i), type: "percent_off", target: target(), percent: r.pick([10, 15, 20, 40, 50]), stackable: r.next() < 0.2 };
      case 1:
        return { ...common(i), type: "fixed_off", target: target(), amount: r.pick([50, 100, 300]), stackable: r.next() < 0.2 };
      case 2:
        return { ...common(i), type: "buy_x_get_y", buy: { target: target(), qty: r.int(1, 2) }, get: { target: target(), qty: 1 } };
      case 3:
        return {
          ...common(i),
          type: "bundle",
          items: [{ target: target(), qty: 1 }, { target: target(), qty: r.int(1, 2) }],
          price: r.pick([500, 900, 1500, 2500]),
        };
      case 4:
        return { ...common(i), type: "spend_threshold", minSubtotal: r.pick([1000, 2000, 4000]), ...(r.next() < 0.5 ? { percent: 10 } : { amount: 500 }) };
      default:
        return { ...common(i), type: "nth_visit", n: r.int(1, 3), percent: 5 };
    }
  });
}
