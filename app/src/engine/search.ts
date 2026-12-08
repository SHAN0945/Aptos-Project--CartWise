import { evaluateMulti, multiEligible, multiSize, type MultiEval } from "./applications.js";
import { evaluateLeaf, type LeafResult, type LeafRules } from "./leaf.js";
import { percentOf } from "./money.js";
import type { MultiRule, OrderRule, SingleRule } from "./rules.js";
import type { Unit } from "./types.js";

/** A unit-consuming rule applied to specific units. */
export interface UnitApp {
  rule: SingleRule | MultiRule;
  units: number[]; // indices into Problem.units
  perUnit: number[];
  saving: number;
}

export interface Problem {
  units: Unit[]; // canonical order: price desc, sku asc, line asc
  subtotal: number;
  singles: { rule: SingleRule; saving: number }[][]; // per unit, non-stackable, best saving first
  multis: MultiRule[][]; // per unit
  multiUB: number[][]; // per unit, aligned with multis: most one application can save on that unit
  leaf: LeafRules;
  stackUB: number; // most all stackable rules together could save
  fixed: { unit: number; rule: SingleRule; saving: number }[]; // decided by dominance, never branched on
}

export interface Solution {
  total: number;
  apps: UnitApp[];
  leaf: LeafResult;
  prios: number[]; // priorities of applied rules, desc
  ids: string; // applied rule ids, sorted
  sig: string; // exact assignment, for the final tie-break
}

/**
 * Total order on solutions, so the answer never depends on search order:
 * lower total; then higher-priority rules; then lower rule ids; then assignment signature.
 */
export function compareSolutions(a: Solution, b: Solution): number {
  if (a.total !== b.total) return a.total - b.total;
  for (let k = 0; k < Math.min(a.prios.length, b.prios.length); k++) {
    if (a.prios[k] !== b.prios[k]) return b.prios[k] - a.prios[k];
  }
  if (a.prios.length !== b.prios.length) return a.prios.length - b.prios.length;
  if (a.ids !== b.ids) return a.ids < b.ids ? -1 : 1;
  return a.sig === b.sig ? 0 : a.sig < b.sig ? -1 : 1;
}

export function makeSolution(units: readonly Unit[], apps: readonly UnitApp[], leaf: LeafResult): Solution {
  const rules = new Map<string, number>();
  for (const a of apps) rules.set(a.rule.id, a.rule.priority);
  for (const s of leaf.stacks) rules.set(s.rule.id, s.rule.priority);
  for (const o of leaf.orders) rules.set(o.rule.id, o.rule.priority);
  const ids = [...rules.keys()].sort();
  const sig = [
    ...apps.map((a) => `${a.rule.id}:${a.units.map((i) => units[i].id).join(",")}`).sort(),
    ...leaf.stacks.map((s) => `+${s.rule.id}`),
    ...leaf.orders.map((o) => `$${o.rule.id}`),
  ].join("|");
  return {
    total: leaf.total,
    apps: apps.map((a) => ({ ...a, units: a.units.slice(), perUnit: a.perUnit.slice() })),
    leaf,
    prios: [...rules.values()].sort((a, b) => b - a),
    ids: ids.join(","),
    sig,
  };
}

/**
 * Most the order-level rules could take off a cart whose unit-level subtotal is at most `base`.
 * Amounts only grow with the subtotal, and at most one rule per exclusivity group applies.
 */
function orderUB(orders: readonly OrderRule[], base: number): number {
  let sum = 0;
  const perGroup = new Map<string, number>();
  for (const r of orders) {
    const v = r.percent !== undefined ? percentOf(base, r.percent) : (r.amount ?? 0);
    if (!r.group) sum += v;
    else perGroup.set(r.group, Math.max(perGroup.get(r.group) ?? 0, v));
  }
  for (const v of perGroup.values()) sum += v;
  return sum;
}

/**
 * Candidate applications of multi-unit rule `r` that use unit `anchor` plus free units after it.
 * Identical units (same cls) are interchangeable, so we choose how many of each class to take
 * and always take the lowest-index ones. That removes permutations of the same choice.
 */
export function anchoredApplications(
  p: Problem,
  assigned: Uint8Array,
  r: MultiRule,
  anchor: number,
): { units: number[]; ev: MultiEval }[] {
  const need = multiSize(r) - 1;
  const classes: number[][] = [];
  const classPos = new Map<number, number>();
  for (let j = anchor + 1; j < p.units.length; j++) {
    if (assigned[j] || !multiEligible(r, p.units[j])) continue;
    const pos = classPos.get(p.units[j].cls);
    if (pos === undefined) {
      classPos.set(p.units[j].cls, classes.length);
      classes.push([j]);
    } else classes[pos].push(j);
  }
  const out: { units: number[]; ev: MultiEval }[] = [];
  const picked: number[] = [anchor];
  const rec = (k: number, left: number) => {
    if (left === 0) {
      const ev = evaluateMulti(r, picked.map((i) => p.units[i]));
      if (ev) out.push({ units: picked.slice(), ev });
      return;
    }
    if (k === classes.length) return;
    for (let take = Math.min(left, classes[k].length); take >= 0; take--) {
      for (let t = 0; t < take; t++) picked.push(classes[k][t]);
      rec(k + 1, left - take);
      picked.length -= take;
    }
  };
  if (need === 0) {
    const ev = evaluateMulti(r, [p.units[anchor]]);
    if (ev) out.push({ units: [anchor], ev });
  } else rec(0, need);
  return out.sort((a, b) => b.ev.saving - a.ev.saving); // stable: ties keep enumeration order
}

/** Mutable search state shared by branch-and-bound and the greedy baseline. */
class State {
  readonly assigned: Uint8Array;
  readonly net: number[];
  readonly apps: UnitApp[] = [];
  private readonly owners = new Map<string, { id: string; uses: number }>();
  private readonly appCount = new Map<string, number>();
  save = 0;

  constructor(private readonly p: Problem) {
    this.assigned = new Uint8Array(p.units.length);
    this.net = p.units.map((u) => u.price);
    for (const f of p.fixed) this.apply({ rule: f.rule, units: [f.unit], perUnit: [f.saving], saving: f.saving });
  }

  /**
   * Most the undecided units could still save, counting only rules that are still usable.
   * Group-aware: once a rule owns an exclusivity group, its rivals stop counting. This is what
   * lets the search drop branches that picked the wrong owner for a group.
   */
  remainingUB(): number {
    let total = 0;
    for (let i = 0; i < this.p.units.length; i++) {
      if (this.assigned[i]) continue;
      let best = 0;
      for (const o of this.p.singles[i]) {
        if (this.canUse(o.rule)) {
          best = o.saving; // sorted best first
          break;
        }
      }
      const ms = this.p.multis[i];
      for (let k = 0; k < ms.length; k++) {
        if (this.p.multiUB[i][k] > best && this.canUse(ms[k])) best = this.p.multiUB[i][k];
      }
      total += best;
    }
    return total;
  }

  canUse(r: SingleRule | MultiRule): boolean {
    if (r.group) {
      const o = this.owners.get(r.group);
      if (o && o.id !== r.id) return false;
    }
    return r.kind === "single" || (this.appCount.get(r.id) ?? 0) < r.max;
  }

  /** Mark unit i as decided with no unit-level rule. */
  skip(i: number): void {
    this.assigned[i] = 1;
  }
  unskip(i: number): void {
    this.assigned[i] = 0;
  }

  apply(app: UnitApp): void {
    const r = app.rule;
    if (r.group) {
      const o = this.owners.get(r.group);
      if (o) o.uses++;
      else this.owners.set(r.group, { id: r.id, uses: 1 });
    }
    this.appCount.set(r.id, (this.appCount.get(r.id) ?? 0) + 1);
    app.units.forEach((i, k) => {
      this.skip(i);
      this.net[i] -= app.perUnit[k];
    });
    this.save += app.saving;
    this.apps.push(app);
  }

  undo(): void {
    const app = this.apps.pop()!;
    const r = app.rule;
    if (r.group) {
      const o = this.owners.get(r.group)!;
      if (--o.uses === 0) this.owners.delete(r.group);
    }
    this.appCount.set(r.id, this.appCount.get(r.id)! - 1);
    app.units.forEach((i, k) => {
      this.unskip(i);
      this.net[i] += app.perUnit[k];
    });
    this.save -= app.saving;
  }

  ownerIds(): Map<string, string> {
    return new Map([...this.owners].map(([g, o]) => [g, o.id]));
  }

  /** Best complete solution for the current unit assignment, or `incumbent` if none beats it. */
  bestLeaf(incumbent: Solution | null): Solution | null {
    const leaf = evaluateLeaf(this.p.units, this.net, this.ownerIds(), this.p.leaf);
    if (incumbent && leaf.total > incumbent.total) return incumbent;
    const sol = makeSolution(this.p.units, this.apps, leaf);
    return !incumbent || compareSolutions(sol, incumbent) < 0 ? sol : incumbent;
  }
}

export interface SearchResult {
  best: Solution;
  nodes: number;
  complete: boolean;
}

/**
 * Branch and bound over units in canonical order. At each step take the first undecided unit
 * and branch on: (a) every multi-unit application it anchors, (b) every single-unit rule,
 * (c) no unit-level rule. Prune when an optimistic bound cannot beat the best found so far.
 * `nodeBudget` caps work; it counts nodes, not milliseconds, so the result stays deterministic.
 */
export function branchAndBound(p: Problem, nodeBudget: number, incumbent: Solution | null = null): SearchResult {
  const s = new State(p);
  const n = p.units.length;
  const singleOrd = new Int32Array(n).fill(-1);
  let best: Solution | null = incumbent;
  let nodes = 0;
  let complete = true;

  const dfs = (from: number): void => {
    let i = from;
    while (i < n && s.assigned[i]) i++;
    if (i === n) {
      best = s.bestLeaf(best);
      return;
    }
    // The budget only stops the search once a complete solution exists. The first descent
    // is at most one node per unit, so there is always an answer to return.
    if (nodes++ >= nodeBudget && best) {
      complete = false;
      return;
    }
    if (best) {
      const sub = p.subtotal - s.save;
      const lowerBound = sub - s.remainingUB() - p.stackUB - orderUB(p.leaf.orders, sub);
      if (lowerBound > best.total) return;
    }

    for (const r of p.multis[i]) {
      if (!s.canUse(r)) continue;
      for (const c of anchoredApplications(p, s.assigned, r, i)) {
        s.apply({ rule: r, units: c.units, perUnit: c.ev.perUnit, saving: c.ev.saving });
        dfs(i + 1);
        s.undo();
        if (!complete) return;
      }
    }

    // Symmetry breaking: identical neighbouring units take single options in non-decreasing order,
    // so {A on #1, B on #2} and {B on #1, A on #2} are not both explored.
    const prev = i - 1;
    const minOrd = prev >= 0 && p.units[prev].cls === p.units[i].cls && singleOrd[prev] >= 0 ? singleOrd[prev] : 0;
    const opts = p.singles[i];
    for (let k = minOrd; k <= opts.length; k++) {
      singleOrd[i] = k;
      if (k < opts.length) {
        const { rule, saving } = opts[k];
        if (!s.canUse(rule)) continue;
        s.apply({ rule, units: [i], perUnit: [saving], saving });
        dfs(i + 1);
        s.undo();
      } else {
        s.skip(i);
        dfs(i + 1);
        s.unskip(i);
      }
      if (!complete) break;
    }
    singleOrd[i] = -1;
  };

  dfs(0);
  return { best: best!, nodes, complete };
}

/** Every application available on the starting cart, biggest saving first. Enumerated once. */
export function candidateApps(p: Problem): UnitApp[] {
  const s = new State(p);
  const cands: UnitApp[] = [];
  for (let i = 0; i < p.units.length; i++) {
    if (s.assigned[i]) continue;
    for (const { rule, saving } of p.singles[i]) cands.push({ rule, units: [i], perUnit: [saving], saving });
    for (const r of p.multis[i]) {
      for (const c of anchoredApplications(p, s.assigned, r, i)) {
        cands.push({ rule: r, units: c.units, perUnit: c.ev.perUnit, saving: c.ev.saving });
      }
    }
  }
  return cands.sort((a, b) => b.saving - a.saving); // stable: ties keep unit order
}

/**
 * Greedy: take candidates biggest saving first, skipping any that clash with what is already
 * taken or use a banned rule. With no bans this is the baseline that goes wrong on adversarial carts.
 */
export function greedyPass(p: Problem, cands: readonly UnitApp[], banned: ReadonlySet<string>): Solution {
  const s = new State(p);
  for (const c of cands) {
    if (!banned.has(c.rule.id) && c.units.every((i) => !s.assigned[i]) && s.canUse(c.rule)) s.apply(c);
  }
  for (let i = 0; i < p.units.length; i++) if (!s.assigned[i]) s.skip(i);
  return s.bestLeaf(null)!;
}

export const greedy = (p: Problem): Solution => greedyPass(p, candidateApps(p), new Set());

/**
 * Local search for large carts: greedy's typical mistake is one rule grabbing units another rule
 * would use better. Try banning each applied unit-level rule in turn; keep any ban that lowers the
 * best solution, and repeat. `maxPasses` bounds the work; each pass is one linear greedy run.
 */
export function improveByBans(p: Problem, cands: readonly UnitApp[], maxPasses: number): { best: Solution; passes: number } {
  let banned = new Set<string>();
  let best = greedyPass(p, cands, banned);
  let passes = 1;
  for (let improved = true; improved && passes < maxPasses; ) {
    improved = false;
    const appliedIds = [...new Set(best.apps.map((a) => a.rule.id))].sort();
    for (const id of appliedIds) {
      if (passes++ >= maxPasses) break;
      const trial = new Set(banned).add(id);
      const sol = greedyPass(p, cands, trial);
      if (compareSolutions(sol, best) < 0) {
        best = sol;
        banned = trial;
        improved = true;
        break;
      }
    }
  }
  return { best, passes };
}
