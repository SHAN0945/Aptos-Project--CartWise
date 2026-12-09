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
  orders: OrderRule[]; // sorted priority desc, id asc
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
const NO_UNITS: number[] = [];
const byPriorityThenId = (a: LeafRule, b: LeafRule) => b.priority - a.priority || (a.id < b.id ? -1 : 1);

/**
 * Pick and apply the leaf rules. Both lists are pre-sorted by priority desc, id asc, which is
 * the order picked rules apply in; so no per-leaf sort, and values live in arrays, not maps.
 *
 * `withPerUnit: false` leaves each stack's perUnit empty and is otherwise identical. The search
 * uses it to rank a leaf (total and picked rules); only a leaf that becomes the new best needs
 * the per-unit amounts, so it is evaluated again in full.
 */
export function evaluateLeaf(
  units: readonly Unit[],
  unitNet: readonly number[],
  owners: ReadonlyMap<string, unknown>,
  leaf: LeafRules,
  withPerUnit = true,
): LeafResult {
  let base = leaf.offset;
  for (const v of unitNet) base += v;
  const { stackables, orders, stackUnits } = leaf;
  const sv = new Array<number>(stackables.length);
  for (let k = 0; k < stackables.length; k++) {
    let v = 0;
    for (const i of stackUnits[k]) v += singleSaving(stackables[k], unitNet[i]);
    sv[k] = v;
  }
  const ov = orders.map((r) => orderAmount(r, base));

  // Per free group, the best rule: value desc, then priority desc, id asc. Owned groups get none.
  let groupBest: Map<string, { rule: LeafRule; v: number }> | null = null;
  const offer = (rule: LeafRule, v: number) => {
    if (v <= 0 || !rule.group || owners.has(rule.group)) return;
    groupBest ??= new Map();
    const cur = groupBest.get(rule.group);
    if (!cur || v > cur.v || (v === cur.v && byPriorityThenId(rule, cur.rule) < 0)) groupBest.set(rule.group, { rule, v });
  };
  stackables.forEach((r, k) => offer(r, sv[k]));
  orders.forEach((r, k) => offer(r, ov[k]));
  const picked = (rule: LeafRule, v: number) =>
    v > 0 && (!rule.group || (groupBest !== null && groupBest.get(rule.group)?.rule === rule));

  // Apply, capping so no unit and no order goes below zero.
  const net = unitNet.slice();
  const stacks: LeafResult["stacks"] = [];
  for (let k = 0; k < stackables.length; k++) {
    const r = stackables[k];
    if (!picked(r, sv[k])) continue;
    const perUnit = withPerUnit ? new Array<number>(units.length).fill(0) : NO_UNITS;
    for (const i of stackUnits[k]) {
      const v = Math.min(singleSaving(r, unitNet[i]), net[i]);
      if (withPerUnit) perUnit[i] = v;
      net[i] -= v;
    }
    stacks.push({ rule: r, perUnit });
  }
  let remaining = leaf.offset;
  for (const v of net) remaining += v;
  const applied: LeafResult["orders"] = [];
  for (let k = 0; k < orders.length; k++) {
    if (!picked(orders[k], ov[k])) continue;
    const amount = Math.min(ov[k], remaining);
    if (amount > 0) {
      applied.push({ rule: orders[k], amount });
      remaining -= amount;
    }
  }
  return { base, total: remaining, stacks, orders: applied };
}
