import { percentOf, spread } from "./money.js";
import type { MultiRule, SingleRule, Target } from "./rules.js";
import type { Unit } from "./types.js";

export const matches = (t: Target, u: Unit): boolean => t.skus.has(u.sku) || t.categories.has(u.category);

export function singleSaving(r: SingleRule, price: number): number {
  return r.percent !== undefined ? percentOf(price, r.percent) : Math.min(r.amount ?? 0, price);
}

export function multiSize(r: MultiRule): number {
  return r.kind === "bxgy" ? r.buyQty + r.getQty : r.items.reduce((s, i) => s + i.qty, 0);
}

export function multiEligible(r: MultiRule, u: Unit): boolean {
  return r.kind === "bxgy" ? matches(r.buy, u) || matches(r.get, u) : r.items.some((i) => matches(i.target, u));
}

/** Saving of one application of a multi-unit rule, attributed per unit. */
export interface MultiEval {
  saving: number;
  perUnit: number[]; // aligned with the units passed in
}

/** Returns null when these exact units cannot form one application, or it saves nothing. */
export function evaluateMulti(r: MultiRule, us: readonly Unit[]): MultiEval | null {
  return r.kind === "bxgy" ? evaluateBxgy(r, us) : evaluateBundle(r, us);
}

/**
 * Buy X get Y, cheapest free: among the ways to split the units into X "buy"
 * units and Y "get" units, the free ones are the cheapest valid choice.
 */
function evaluateBxgy(r: Extract<MultiRule, { kind: "bxgy" }>, us: readonly Unit[]): MultiEval | null {
  if (us.length !== r.buyQty + r.getQty) return null;
  let bestFree: number[] | null = null;
  let bestSaving = Infinity;
  forEachCombination(us.length, r.getQty, (free) => {
    let saving = 0;
    for (let k = 0; k < us.length; k++) {
      const isFree = free.includes(k);
      if (!matches(isFree ? r.get : r.buy, us[k])) return;
      if (isFree) saving += us[k].price;
    }
    if (saving < bestSaving) {
      bestSaving = saving;
      bestFree = free.slice();
    }
  });
  if (bestFree === null || bestSaving === 0) return null;
  const freeSet: number[] = bestFree;
  return { saving: bestSaving, perUnit: us.map((u, k) => (freeSet.includes(k) ? u.price : 0)) };
}

/** Bundle: the units must fill every item slot exactly; saving is split across units by price. */
function evaluateBundle(r: Extract<MultiRule, { kind: "bundle" }>, us: readonly Unit[]): MultiEval | null {
  const left = r.items.map((i) => i.qty);
  const fill = (k: number): boolean => {
    if (k === us.length) return left.every((q) => q === 0);
    for (let s = 0; s < r.items.length; s++) {
      if (left[s] > 0 && matches(r.items[s].target, us[k])) {
        left[s]--;
        if (fill(k + 1)) return true;
        left[s]++;
      }
    }
    return false;
  };
  if (!fill(0)) return null;
  const gross = us.reduce((s, u) => s + u.price, 0);
  const saving = gross - r.price;
  if (saving <= 0) return null;
  return { saving, perUnit: spread(saving, us.map((u) => u.price)) };
}

function forEachCombination(n: number, k: number, visit: (picked: number[]) => void): void {
  const picked: number[] = [];
  const rec = (start: number) => {
    if (picked.length === k) return visit(picked);
    for (let i = start; i <= n - (k - picked.length); i++) {
      picked.push(i);
      rec(i + 1);
      picked.pop();
    }
  };
  rec(0);
}
