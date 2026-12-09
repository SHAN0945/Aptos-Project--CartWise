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
  thresholdAtRisk: boolean; // some spend threshold could be lost by saving too much at unit level
}

export interface Solution {
  total: number;
  apps: UnitApp[];
  leaf: LeafResult;
  prios: number[]; // priorities of applied rules, desc
  ords: number[]; // applied rules' positions in id order, ascending: compares like their ids
  sig: string; // exact assignment, for the final tie-break
}

/**
 * Total order on solutions, so the answer never depends on search order:
 * lower total; then higher-priority rules; then lower rule ids, compared one sorted id at a time
 * (as ords, which are positions in id order); then assignment signature.
 */
export type SolutionKey = Pick<Solution, "total" | "prios" | "ords" | "sig">;

export function compareSolutions(a: SolutionKey, b: SolutionKey): number {
  if (a.total !== b.total) return a.total - b.total;
  for (let k = 0; k < Math.min(a.prios.length, b.prios.length); k++) {
    if (a.prios[k] !== b.prios[k]) return b.prios[k] - a.prios[k];
  }
  if (a.prios.length !== b.prios.length) return a.prios.length - b.prios.length;
  for (let k = 0; k < a.ords.length; k++) if (a.ords[k] !== b.ords[k]) return a.ords[k] - b.ords[k]; // same length here
  return a.sig === b.sig ? 0 : a.sig < b.sig ? -1 : 1;
}

type RankKey = Pick<Solution, "prios" | "ords">;

// rankKey's "seen this leaf" marks, by rule ord. A stamp per call avoids clearing the array.
let seenAt = new Int32Array(1024);
let stamp = 0;

/** The tie-break key except the signature: distinct applied rules' priorities desc, and their ords. */
function rankKey(apps: readonly UnitApp[], leaf: LeafResult): RankKey {
  if (++stamp === 0x7fffffff) {
    seenAt.fill(0);
    stamp = 1;
  }
  const rules: { ord: number; priority: number }[] = [];
  const see = (r: { ord: number; priority: number }) => {
    if (r.ord >= seenAt.length) {
      const grown = new Int32Array(Math.max(r.ord + 1, seenAt.length * 2));
      grown.set(seenAt);
      seenAt = grown;
    }
    if (seenAt[r.ord] !== stamp) {
      seenAt[r.ord] = stamp;
      rules.push(r);
    }
  };
  for (const a of apps) see(a.rule);
  for (const s of leaf.stacks) see(s.rule);
  for (const o of leaf.orders) see(o.rule);
  rules.sort((x, y) => x.ord - y.ord);
  return { prios: rules.map((r) => r.priority).sort((x, y) => y - x), ords: rules.map((r) => r.ord) };
}

function signature(units: readonly Unit[], apps: readonly UnitApp[], leaf: LeafResult): string {
  return [
    ...apps.map((a) => `${a.rule.id}:${a.units.map((i) => units[i].id).join(",")}`).sort(),
    ...leaf.stacks.map((s) => `+${s.rule.id}`),
    ...leaf.orders.map((o) => `$${o.rule.id}`),
  ].join("|");
}

export function makeSolution(
  units: readonly Unit[],
  apps: readonly UnitApp[],
  leaf: LeafResult,
  key: RankKey = rankKey(apps, leaf),
  sig: string = signature(units, apps, leaf),
): Solution {
  return {
    total: leaf.total,
    apps: apps.map((a) => ({ ...a, units: a.units.slice(), perUnit: a.perUnit.slice() })),
    leaf,
    ...key,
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
  private readonly distinct: (SingleRule | MultiRule)[] = []; // rules with appCount > 0, by ord
  private readonly distinctPrios: number[] = []; // their priorities, desc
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
    const n = (this.appCount.get(r.id) ?? 0) + 1;
    this.appCount.set(r.id, n);
    if (n === 1) {
      let at = this.distinct.length;
      while (at > 0 && this.distinct[at - 1].ord > r.ord) at--;
      this.distinct.splice(at, 0, r);
      let pa = this.distinctPrios.length;
      while (pa > 0 && this.distinctPrios[pa - 1] < r.priority) pa--;
      this.distinctPrios.splice(pa, 0, r.priority);
    }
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
    const n = this.appCount.get(r.id)! - 1;
    this.appCount.set(r.id, n);
    if (n === 0) {
      this.distinct.splice(this.distinct.indexOf(r), 1);
      this.distinctPrios.splice(this.distinctPrios.indexOf(r.priority), 1);
    }
    app.units.forEach((i, k) => {
      this.unskip(i);
      this.net[i] += app.perUnit[k];
    });
    this.save -= app.saving;
  }

  /**
   * Best complete solution for the current unit assignment, or `incumbent` if none beats it.
   * Same order as compareSolutions, but builds only as much as it takes to decide: most leaves
   * lose or tie on total, so they are ranked on a leaf without per-unit amounts, compared in
   * place, and the signature (the costly part) only on a full tie. Only a winner is built.
   */
  bestLeaf(incumbent: Solution | null): Solution | null {
    const { units, leaf: rules } = this.p;
    const full = () => evaluateLeaf(units, this.net, this.owners, rules);
    if (!incumbent) return makeSolution(units, this.apps, full());
    const leaf = evaluateLeaf(units, this.net, this.owners, rules, false);
    if (leaf.total !== incumbent.total) return leaf.total < incumbent.total ? makeSolution(units, this.apps, full()) : incumbent;
    const head = this.compareKey(leaf, incumbent);
    if (head > 0) return incumbent;
    if (head < 0) return makeSolution(units, this.apps, full());
    const sig = signature(units, this.apps, leaf);
    return sig < incumbent.sig ? makeSolution(units, this.apps, full(), undefined, sig) : incumbent;
  }

  /**
   * compareSolutions on priorities then ords, for this assignment plus `leaf` against `b`,
   * read off the lists apply and undo maintain. Stops at the first difference, allocates little.
   */
  private compareKey(leaf: LeafResult, b: Solution): number {
    const extra: { ord: number; priority: number }[] = [];
    for (const s of leaf.stacks) if (!this.appCount.get(s.rule.id)) extra.push(s.rule);
    for (const o of leaf.orders) if (!this.appCount.get(o.rule.id)) extra.push(o.rule);
    const dp = this.distinctPrios;
    const ep = extra.map((r) => r.priority).sort((x, y) => y - x);
    const n = dp.length + ep.length;
    for (let k = 0, i = 0, j = 0; k < Math.min(n, b.prios.length); k++) {
      const v = j >= ep.length || (i < dp.length && dp[i] >= ep[j]) ? dp[i++] : ep[j++];
      if (v !== b.prios[k]) return b.prios[k] - v;
    }
    if (n !== b.prios.length) return n - b.prios.length;
    const d = this.distinct;
    extra.sort((x, y) => x.ord - y.ord);
    for (let k = 0, i = 0, j = 0; k < n; k++) {
      const v = j >= extra.length || (i < d.length && d[i].ord < extra[j].ord) ? d[i++].ord : extra[j++].ord;
      if (v !== b.ords[k]) return v - b.ords[k];
    }
    return 0;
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
export function greedyPass(p: Problem, cands: readonly UnitApp[], banned: ReadonlySet<string>): Solution;
export function greedyPass(p: Problem, cands: readonly UnitApp[], banned: ReadonlySet<string>, incumbent: Solution): Solution;
export function greedyPass(p: Problem, cands: readonly UnitApp[], banned: ReadonlySet<string>, incumbent: Solution | null = null): Solution {
  const s = new State(p);
  for (const c of cands) {
    if (!banned.has(c.rule.id) && c.units.every((i) => !s.assigned[i]) && s.canUse(c.rule)) s.apply(c);
  }
  for (let i = 0; i < p.units.length; i++) if (!s.assigned[i]) s.skip(i);
  return s.bestLeaf(incumbent)!;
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
      // Returns `best` itself unless the trial beats it, without building a losing solution.
      const sol = greedyPass(p, cands, trial, best);
      if (sol !== best) {
        best = sol;
        banned = trial;
        improved = true;
        break;
      }
    }
  }
  return { best, passes };
}
