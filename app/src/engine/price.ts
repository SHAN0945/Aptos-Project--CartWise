import { matches, multiEligible, multiSize, singleSaving } from "./applications.js";
import { orderAmount } from "./leaf.js";
import { spread } from "./money.js";
import type { CompiledRule, CompiledRuleSet, MultiRule, OrderRule, SingleRule } from "./rules.js";
import { independentParts, solveByParts } from "./parts.js";
import { branchAndBound, candidateApps, greedy, improveByBans, type Problem, type Solution } from "./search.js";
import type { Cart, PricingContext, Unit } from "./types.js";

export interface QuoteLine {
  line: number;
  sku: string;
  qty: number;
  unitPrice: number;
  gross: number;
  itemDiscount: number;
  orderDiscount: number;
  net: number;
}

export interface AppliedEntry {
  rule: string;
  scope: "units" | "order";
  units: string[];
  saving: number;
}

export interface RejectedEntry {
  rule: string;
  reason: string;
}

export interface PriceResult {
  version: number;
  subtotal: number;
  discount: number;
  total: number;
  lines: QuoteLine[];
  trace: {
    version: number;
    applied: AppliedEntry[];
    rejected: RejectedEntry[];
    /** parts: independent pieces the cart was searched in (1 = searched whole). */
    search: { passes: number; nodes: number; complete: boolean; parts: number };
  };
}

export interface PriceOptions {
  nodeBudget?: number;
  passBudget?: number;
  /** Search independent parts of the cart separately (engine/parts.ts). Off only to test the split. */
  split?: boolean;
}

/**
 * Measured on 150 30-line carts with 500 rules, against a 20k-node reference (harness/budget.ts):
 *   nodes   mean ms   savings missed
 *     0       2.4        1.04%
 *   100       3.3        0.66%
 *   200       5.0        0.55%
 *   500       7.2        0.45%
 * 500 nodes costs 1.4x the CPU of 200 for 0.1 points of savings (2.5x when 200 was chosen,
 * before later engine fixes), and CPU is what limits throughput at 200 quotes/s.
 * Small carts finish (prove the optimum) well inside 200 nodes.
 */
export const DEFAULT_NODE_BUDGET = 200;
export const DEFAULT_PASS_BUDGET = 40;

/** Expand lines into units in canonical order: price desc, sku asc, line asc. */
export function expandUnits(cart: Cart): Unit[] {
  const perSku = new Map<string, number>();
  const raw = cart.lines.flatMap((l, line) =>
    Array.from({ length: l.qty }, () => {
      const k = (perSku.get(l.sku) ?? 0) + 1;
      perSku.set(l.sku, k);
      return { id: `${l.sku}#${k}`, sku: l.sku, category: l.category, price: l.unitPrice, line, k };
    }),
  );
  raw.sort((a, b) => b.price - a.price || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : a.line - b.line || a.k - b.k));
  const classes = new Map<string, number>();
  return raw.map(({ k: _k, ...u }) => {
    const key = `${u.sku}\u0000${u.category}\u0000${u.price}`;
    if (!classes.has(key)) classes.set(key, classes.size);
    return { ...u, cls: classes.get(key)! };
  });
}

function relevantRules(cs: CompiledRuleSet, units: readonly Unit[]): CompiledRule[] {
  const found = new Set<CompiledRule>(cs.orderRules);
  for (const u of units) {
    cs.bySku.get(u.sku)?.forEach((r) => found.add(r));
    cs.byCategory.get(u.category)?.forEach((r) => found.add(r));
  }
  return [...found].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Rules that cannot apply to this customer at all, with the reason. */
function precheck(r: CompiledRule, ctx: PricingContext, grossSubtotal: number): string | null {
  if (r.kind === "order" && grossSubtotal < r.minSubtotal) return "threshold_not_met";
  if (r.limitDays !== undefined) {
    if (!ctx.customerId) return "customer_required";
    if (ctx.claimedRuleIds?.includes(r.id)) return "customer_limit";
  }
  if (r.kind === "order" && r.visit !== undefined) {
    if (ctx.visitNumber === undefined) return "visit_unknown";
    if (ctx.visitNumber !== r.visit) return "visit_mismatch";
  }
  return null;
}

/** `offset`: decided net amount of units outside this problem (see LeafRules.offset). */
export function buildProblem(units: Unit[], live: readonly CompiledRule[], offset = 0): Problem {
  const singleRules = live.filter((r): r is SingleRule => r.kind === "single" && !r.stackable);
  const stackables = live
    .filter((r): r is SingleRule => r.kind === "single" && r.stackable)
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  const multiRules = live.filter((r): r is MultiRule => r.kind === "bxgy" || r.kind === "bundle");
  const orders = live
    .filter((r): r is OrderRule => r.kind === "order")
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1)); // the order leaf rules apply in

  const singles = units.map((u) =>
    singleRules
      .filter((r) => matches(r.target, u))
      .map((rule) => ({ rule, saving: singleSaving(rule, u.price) }))
      .filter((o) => o.saving > 0)
      .sort((a, b) => b.saving - a.saving || b.rule.priority - a.rule.priority || (a.rule.id < b.rule.id ? -1 : 1)),
  );
  const multis = units.map((u) => multiRules.filter((r) => multiEligible(r, u)));
  const multiUB = units.map((u, i) => multis[i].map((r) => multiUnitBound(r, u, units)));
  const ub = units.map((_, i) => Math.max(singles[i][0]?.saving ?? 0, ...multiUB[i]));
  const stackUB = stackables.reduce(
    (s, r) => s + units.reduce((t, u) => t + (matches(r.target, u) ? singleSaving(r, u.price) : 0), 0),
    0,
  );
  const subtotal = units.reduce((s, u) => s + u.price, offset);

  // Dominance: a unit whose only options are single-unit rules nobody else competes for
  // (no shared exclusivity group) gets its best rule outright - unless some spend threshold
  // could be lost by saving too much, in which case everything stays in the search.
  // Units under a stackable rule are excluded: the stackable may zero the unit anyway, and
  // the extra unit-level saving would only shrink the base for order-level percentages
  // (found by the oracle, seed 3727).
  const groupSize = new Map<string, number>();
  for (const r of live) if (r.group) groupSize.set(r.group, (groupSize.get(r.group) ?? 0) + 1);
  const lowestReachable = subtotal - ub.reduce((a, b) => a + b, 0);
  const thresholdAtRisk = orders.some((r) => r.minSubtotal > 0 && lowestReachable < r.minSubtotal);
  const fixed: Problem["fixed"] = [];
  if (!thresholdAtRisk) {
    units.forEach((u, i) => {
      const uncontested = singles[i].every((o) => !o.rule.group || groupSize.get(o.rule.group) === 1);
      const stacked = stackables.some((r) => matches(r.target, u));
      if (multis[i].length === 0 && uncontested && !stacked && singles[i].length > 0) fixed.push({ unit: i, ...singles[i][0] });
    });
  }
  const stackUnits = stackables.map((r) => units.flatMap((u, i) => (matches(r.target, u) ? [i] : [])));
  return { units, subtotal, singles, multis, multiUB, leaf: { stackables, orders, stackUnits, offset }, stackUB, fixed, thresholdAtRisk };
}

/**
 * Most one application of multi-unit rule `r` can attribute to unit `u`.
 * Buy-x-get-y: only a "get" unit is ever free. Bundle: the saving is spread by price, so u's share
 * is at most price * (1 - bundlePrice / largest possible bundle gross), plus 1 for rounding.
 */
function multiUnitBound(r: MultiRule, u: Unit, units: readonly Unit[]): number {
  if (r.kind === "bxgy") return matches(r.get, u) ? u.price : 0;
  let gross = 0;
  for (const item of r.items) {
    const top = units.reduce((m, x) => (matches(item.target, x) ? Math.max(m, x.price) : m), 0);
    gross += top * item.qty;
  }
  if (gross <= r.price) return 0;
  return Math.min(u.price, Math.floor((u.price * (gross - r.price)) / gross) + 1);
}

/** Price a cart under one compiled rule-set version. Pure: no I/O, same input -> same output. */
export function priceCart(cs: CompiledRuleSet, cart: Cart, ctx: PricingContext = {}, opts: PriceOptions = {}): PriceResult {
  const units = expandUnits(cart);
  const gross = units.reduce((s, u) => s + u.price, 0);
  const rejected = new Map<string, string>();
  const live: CompiledRule[] = [];
  for (const r of relevantRules(cs, units)) {
    const reason = precheck(r, ctx, gross);
    if (reason) rejected.set(r.id, reason);
    else live.push(r);
  }
  const problem = buildProblem(units, live);
  // Search one problem: greedy plus local search (cheap, never worse than greedy), then branch and
  // bound from that incumbent, which proves the optimum when it finishes within the node budget.
  const solve = (p: Problem) => {
    const { best: start, passes } = improveByBans(p, candidateApps(p), opts.passBudget ?? DEFAULT_PASS_BUDGET);
    return { ...branchAndBound(p, opts.nodeBudget ?? DEFAULT_NODE_BUDGET, start), passes };
  };
  // Large carts usually fall apart into small independent parts; each part gets the full budget.
  const parts = opts.split === false ? null : independentParts(problem, live);
  const unitRules = live.filter((r) => r.kind !== "order" && !(r.kind === "single" && r.stackable));
  const result = parts
    ? solveByParts(
        problem,
        parts,
        (idx, offset, withLeaf) => buildProblem(idx.map((i) => units[i]), withLeaf ? live : unitRules, offset),
        solve,
      )
    : solve(problem);
  return present(cs.version, cart, units, live, rejected, result.best, {
    passes: result.passes,
    nodes: result.nodes,
    complete: result.complete,
    parts: parts ? parts.free.length + (parts.stack ? 1 : 0) : 1,
  });
}

/** The greedy baseline, priced the same way, for comparisons in tests and the harness. */
export function priceCartGreedy(cs: CompiledRuleSet, cart: Cart, ctx: PricingContext = {}): PriceResult {
  const units = expandUnits(cart);
  const gross = units.reduce((s, u) => s + u.price, 0);
  const live = relevantRules(cs, units).filter((r) => precheck(r, ctx, gross) === null);
  return present(cs.version, cart, units, live, new Map(), greedy(buildProblem(units, live)), { passes: 1, nodes: 0, complete: true, parts: 1 });
}

function present(
  version: number,
  cart: Cart,
  units: readonly Unit[],
  live: readonly CompiledRule[],
  rejected: Map<string, string>,
  best: Solution,
  search: { passes: number; nodes: number; complete: boolean; parts: number },
): PriceResult {
  // Per-unit item savings -> per-line item discount.
  const unitSaving = new Array<number>(units.length).fill(0);
  for (const a of best.apps) a.units.forEach((i, k) => (unitSaving[i] += a.perUnit[k]));
  for (const st of best.leaf.stacks) st.perUnit.forEach((v, i) => (unitSaving[i] += v));
  const itemDiscount = cart.lines.map(() => 0);
  units.forEach((u, i) => (itemDiscount[u.line] += unitSaving[i]));

  // Order-level discount spread across lines by their net amount, exact to the cent.
  const gross = cart.lines.map((l) => l.unitPrice * l.qty);
  const afterItems = gross.map((g, l) => g - itemDiscount[l]);
  const orderTotal = best.leaf.orders.reduce((s, o) => s + o.amount, 0);
  const orderShare = spread(orderTotal, afterItems);

  const lines: QuoteLine[] = cart.lines.map((l, i) => ({
    line: i,
    sku: l.sku,
    qty: l.qty,
    unitPrice: l.unitPrice,
    gross: gross[i],
    itemDiscount: itemDiscount[i],
    orderDiscount: orderShare[i],
    net: gross[i] - itemDiscount[i] - orderShare[i],
  }));

  // Trace: one entry per applied rule.
  const applied = new Map<string, AppliedEntry>();
  const addUnits = (rule: string, idx: number[], saving: number) => {
    const e = applied.get(rule) ?? { rule, scope: "units" as const, units: [], saving: 0 };
    idx.forEach((i) => e.units.push(units[i].id));
    e.saving += saving;
    applied.set(rule, e);
  };
  for (const a of best.apps) addUnits(a.rule.id, a.units, a.saving);
  for (const st of best.leaf.stacks) {
    const idx = st.perUnit.flatMap((v, i) => (v > 0 ? [i] : []));
    addUnits(st.rule.id, idx, st.perUnit.reduce((x, y) => x + y, 0));
  }
  for (const o of best.leaf.orders) applied.set(o.rule.id, { rule: o.rule.id, scope: "order", units: [], saving: o.amount });
  for (const e of applied.values()) e.units.sort((a, b) => units.findIndex((u) => u.id === a) - units.findIndex((u) => u.id === b));

  const groupOwner = new Map<string, string>();
  for (const r of live) if (r.group && applied.has(r.id)) groupOwner.set(r.group, r.id);
  for (const r of live) {
    if (applied.has(r.id)) continue;
    rejected.set(r.id, whyNotApplied(r, units, best, groupOwner));
  }

  const subtotal = gross.reduce((a, b) => a + b, 0);
  return {
    version,
    subtotal,
    discount: subtotal - best.total,
    total: best.total,
    lines,
    trace: {
      version,
      applied: [...applied.values()].sort((a, b) => (a.rule < b.rule ? -1 : 1)),
      rejected: [...rejected].sort(([a], [b]) => (a < b ? -1 : 1)).map(([rule, reason]) => ({ rule, reason })),
      search,
    },
  };
}

function whyNotApplied(r: CompiledRule, units: readonly Unit[], best: Solution, groupOwner: Map<string, string>): string {
  if (r.group && groupOwner.has(r.group)) return `exclusive_with:${groupOwner.get(r.group)}`;
  if (r.kind === "order") return orderAmount(r, best.leaf.base) === 0 && best.leaf.base < r.minSubtotal ? "threshold_not_met" : "worse_total";
  if (r.kind !== "single" && units.filter((u) => multiEligible(r, u)).length < multiSize(r)) return "not_enough_units";
  return "worse_total";
}

/** Refund for returning whole lines: what the customer actually paid for them. */
export function refundForLines(result: PriceResult, lineIdx: readonly number[]): number {
  return lineIdx.reduce((s, i) => s + result.lines[i].net, 0);
}
