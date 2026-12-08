import { matches, multiEligible } from "./applications.js";
import { evaluateLeaf } from "./leaf.js";
import type { CompiledRule, MultiRule, SingleRule } from "./rules.js";
import { makeSolution, type Problem, type Solution, type UnitApp } from "./search.js";
import type { Unit } from "./types.js";

/**
 * Splitting a cart into independent parts, so search cost is the sum over the parts instead of
 * the product.
 *
 * Linked units: two units are in the same part if one multi-unit rule could use both, or rules
 * of one exclusivity group could apply to both. A plain single-unit rule links nothing.
 *
 * Why the split keeps the optimum. Let B be the subtotal after unit-level promotions. Order rules
 * take g(B) off, where g never grows faster than B when the live order percentages add up to less
 * than 100% (checked). So for a part that no stackable touches, lowering its subtotal by d lowers
 * the final total by at least (1 - sum of percentages) * d >= 0, whatever the rest of the cart does:
 * its best choice is simply its own lowest subtotal, found by searching it alone.
 *
 * Two kinds of unit are different, and are joined into one "leaf part":
 *   - units a stackable touches (a stackable values each unit's own net, not just the sum);
 *   - units a unit-level rule could take that shares an exclusivity group with an order rule
 *     (taking it blocks that order rule).
 * The leaf part is searched last, with the stackables and order rules, and with the already-decided
 * rest of the cart passed in as an offset so order rules still see the whole subtotal.
 *
 * Not split (searched whole instead) when a spend threshold could be lost (buildProblem's
 * thresholdAtRisk), or live order percentages could add up to 100% or more.
 * The brute-force oracle test (10,000 random carts) runs through this path too.
 */
export interface Parts {
  free: number[][]; // parts no stackable or order-rule group touches, each searched alone
  stack: number[] | null; // the leaf part: searched last, with stackables and order rules
}

export function independentParts(p: Problem, live: readonly CompiledRule[]): Parts | null {
  if (p.thresholdAtRisk || maxOrderPercent(p) >= 100) return null;
  const orderGroups = new Set(p.leaf.orders.flatMap((r) => (r.group ? [r.group] : [])));

  const n = p.units.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join = (idx: readonly number[]) => {
    for (let k = 1; k < idx.length; k++) {
      const a = find(idx[0]);
      const b = find(idx[k]);
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
    }
  };

  const byGroup = new Map<string, number[]>();
  const stackUnits: number[] = [];
  for (const r of live) {
    if (r.kind === "order") continue;
    const idx = p.units.flatMap((u, i) => (eligible(r, u) ? [i] : []));
    if (r.kind !== "single") join(idx); // one application can span any of these units
    if ((r.kind === "single" && r.stackable) || (r.group && orderGroups.has(r.group))) stackUnits.push(...idx);
    if (r.group) byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), ...idx]);
  }
  for (const idx of byGroup.values()) join(idx); // one owner per group across the cart
  join(stackUnits);

  const parts = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    parts.set(root, [...(parts.get(root) ?? []), i]);
  }
  const stackRoot = stackUnits.length ? find(stackUnits[0]) : -1;
  // Units with no unit-level option at all need no search.
  const hasOptions = (idx: number[]) => idx.some((i) => p.singles[i].length > 0 || p.multis[i].length > 0);
  const free = [...parts].filter(([root, idx]) => root !== stackRoot && hasOptions(idx)).map(([, idx]) => idx);
  const stack = stackRoot >= 0 ? parts.get(stackRoot)! : null;
  return free.length + (stack ? 1 : 0) > 1 ? { free, stack } : null;
}

/** Largest share the live order rules could take together: all ungrouped, plus the best per group. */
function maxOrderPercent(p: Problem): number {
  let sum = 0;
  const perGroup = new Map<string, number>();
  for (const r of p.leaf.orders) {
    const v = r.percent ?? 0;
    if (!r.group) sum += v;
    else perGroup.set(r.group, Math.max(perGroup.get(r.group) ?? 0, v));
  }
  for (const v of perGroup.values()) sum += v;
  return sum;
}

function eligible(r: SingleRule | MultiRule, u: Unit): boolean {
  return r.kind === "single" ? matches(r.target, u) : multiEligible(r, u);
}

export interface PartSearch {
  best: Solution;
  passes: number;
  nodes: number;
  complete: boolean;
}

/**
 * Search each free part alone (no leaf rules), fix its choice, then search the stack part with the
 * rest of the cart as an offset. Finally value stackables and order rules once on the whole cart.
 * `build(idx, offset, withLeaf)` makes the sub-problem; `solve` is the whole-cart search.
 */
export function solveByParts(
  p: Problem,
  parts: Parts,
  build: (idx: readonly number[], offset: number, withLeaf: boolean) => Problem,
  solve: (sub: Problem) => PartSearch,
): PartSearch {
  const apps: UnitApp[] = [];
  const net = p.units.map((u) => u.price);
  let passes = 0;
  let nodes = 0;
  let complete = true;
  const run = (idx: readonly number[], sub: Problem) => {
    const r = solve(sub);
    passes += r.passes;
    nodes += r.nodes;
    complete &&= r.complete;
    for (const a of r.best.apps) {
      const app = { ...a, units: a.units.map((k) => idx[k]) };
      app.units.forEach((i, k) => (net[i] -= app.perUnit[k]));
      apps.push(app);
    }
  };
  for (const idx of parts.free) run(idx, build(idx, 0, false));
  if (parts.stack) {
    const inStack = new Set(parts.stack);
    const offset = net.reduce((s, v, i) => (inStack.has(i) ? s : s + v), 0);
    run(parts.stack, build(parts.stack, offset, true));
  }
  const owners = new Map<string, string>();
  for (const a of apps) if (a.rule.group) owners.set(a.rule.group, a.rule.id);
  return { best: makeSolution(p.units, apps, evaluateLeaf(p.units, net, owners, p.leaf)), passes, nodes, complete };
}
