import { singleSaving } from "./applications.js";
import { percentOf } from "./money.js";
import type { OrderRule, SingleRule } from "./rules.js";
import type { Unit } from "./types.js";

/**
 * Rules that do not consume units: stackable item discounts and order-level discounts.
 * They are decided once the unit-level assignment is fixed (a "leaf" of the search).
 *
 * Semantics (chosen so the choice is cheap and exact): every leaf rule is valued against
 * the cart AFTER unit-level promotions - stackables on each unit's net price, order rules
 * (and their spend thresholds) on that subtotal. Leaf rules do not change each other's value,
 * so the best pick is: every ungrouped rule, plus the most valuable rule in each free group.
 */
export interface LeafRules {
  stackables: SingleRule[]; // sorted priority desc, id asc
  orders: OrderRule[];
  /**
   * Indices of the units each stackable matches. Fixed for a cart, so computed once: the search
   * evaluates thousands of leaves, and rescanning every unit per rule per leaf was ~2/3 of pricing
   * time on 60-unit carts (CPU profile, harness/rate.ts shape).
   */
  stackUnits: number[][]; // aligned with stackables
  /**
   * Net amount of units outside this problem, already decided. Non-zero only when a cart is searched
   * in parts (engine/parts.ts): order rules must still see the whole cart's subtotal.
   */
  offset: number;
}

export interface LeafResult {
  base: number; // subtotal after unit-level promotions; thresholds are tested against this
  total: number;
  stacks: { rule: SingleRule; perUnit: number[] }[];
  orders: { rule: OrderRule; amount: number }[];
}

export function orderAmount(r: OrderRule, base: number): number {
  if (base < r.minSubtotal) return 0;
  return r.percent !== undefined ? percentOf(base, r.percent) : Math.min(r.amount ?? 0, base);
}

type LeafRule = SingleRule | OrderRule;
const byPriorityThenId = (a: LeafRule, b: LeafRule) => b.priority - a.priority || (a.id < b.id ? -1 : 1);

export function evaluateLeaf(
  units: readonly Unit[],
  unitNet: readonly number[],
  owners: ReadonlyMap<string, unknown>,
  leaf: LeafRules,
): LeafResult {
  const base = unitNet.reduce((a, b) => a + b, leaf.offset);
  const value = new Map<LeafRule, number>();
  const stackIdx = new Map<SingleRule, number[]>();
  leaf.stackables.forEach((r, k) => {
    const idx = leaf.stackUnits[k];
    stackIdx.set(r, idx);
    let v = 0;
    for (const i of idx) v += singleSaving(r, unitNet[i]);
    value.set(r, v);
  });
  for (const r of leaf.orders) value.set(r, orderAmount(r, base));

  // Pick: all ungrouped with value; per free group the best (value desc, priority desc, id asc).
  const picked: LeafRule[] = [];
  const groupBest = new Map<string, LeafRule>();
  for (const [r, v] of value) {
    if (v <= 0) continue;
    if (!r.group) picked.push(r);
    else if (!owners.has(r.group)) {
      const cur = groupBest.get(r.group);
      if (!cur || v > value.get(cur)! || (v === value.get(cur)! && byPriorityThenId(r, cur) < 0)) groupBest.set(r.group, r);
    }
  }
  picked.push(...groupBest.values());
  picked.sort(byPriorityThenId);

  // Apply, capping so no unit and no order goes below zero.
  const net = unitNet.slice();
  const stacks: LeafResult["stacks"] = [];
  for (const r of picked) {
    if (r.kind !== "single") continue;
    const perUnit = new Array<number>(units.length).fill(0);
    for (const i of stackIdx.get(r)!) {
      perUnit[i] = Math.min(singleSaving(r, unitNet[i]), net[i]);
      net[i] -= perUnit[i];
    }
    stacks.push({ rule: r, perUnit });
  }
  let remaining = net.reduce((a, b) => a + b, leaf.offset);
  const orders: LeafResult["orders"] = [];
  for (const r of picked) {
    if (r.kind !== "order") continue;
    const amount = Math.min(value.get(r)!, remaining);
    if (amount > 0) {
      orders.push({ rule: r, amount });
      remaining -= amount;
    }
  }
  return { base, total: remaining, stacks, orders };
}
