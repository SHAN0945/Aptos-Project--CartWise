/**
 * Brute-force oracle. Deliberately naive and independent of the engine's search:
 * no bounds, no symmetry breaking, no class grouping. It tries every way to assign
 * units to rules, and every subset of non-unit rules, and returns the lowest total.
 * Only usable on small carts; that is the point - it is obviously correct, not fast.
 *
 * It shares only rule semantics with the engine (what one application saves),
 * not how the best combination is found.
 */
import { evaluateMulti, matches, multiEligible, multiSize, singleSaving } from "../app/src/engine/applications.js";
import { percentOf } from "../app/src/engine/money.js";
import { expandUnits } from "../app/src/engine/price.js";
import type { CompiledRule, CompiledRuleSet, MultiRule, OrderRule, SingleRule } from "../app/src/engine/rules.js";
import type { Cart, PricingContext } from "../app/src/engine/types.js";

export function oracleTotal(cs: CompiledRuleSet, cart: Cart, ctx: PricingContext = {}): number {
  const units = expandUnits(cart);
  const live = cs.rules.filter((r) => applicable(r, ctx));
  const singles = live.filter((r): r is SingleRule => r.kind === "single" && !r.stackable);
  const multis = live.filter((r): r is MultiRule => r.kind === "bxgy" || r.kind === "bundle");
  const leafRules = live.filter((r): r is SingleRule | OrderRule => r.kind === "order" || (r.kind === "single" && r.stackable));

  const n = units.length;
  const used = new Array<boolean>(n).fill(false);
  const net = units.map((u) => u.price);
  const appliedRules: CompiledRule[] = [];
  const uses = new Map<string, number>();
  let best = Infinity;

  const groupFree = (r: CompiledRule) => !r.group || appliedRules.every((a) => a.group !== r.group || a.id === r.id);

  const leaf = () => {
    for (let mask = 0; mask < 1 << leafRules.length; mask++) {
      const picked = leafRules.filter((_, k) => mask & (1 << k));
      const all = [...appliedRules, ...picked];
      const groupsOk = all.every((a) => !a.group || all.every((b) => b.group !== a.group || b.id === a.id));
      if (!groupsOk) continue;
      // Leaf rules are valued against the cart after unit-level promotions (see engine/leaf.ts).
      const net2 = net.slice();
      const base = net.reduce((a, b) => a + b, 0);
      const ordered = picked.slice().sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
      for (const r of ordered) {
        if (r.kind !== "single") continue;
        units.forEach((u, i) => {
          if (matches(r.target, u)) net2[i] -= Math.min(singleSaving(r, net[i]), net2[i]);
        });
      }
      let remaining = net2.reduce((a, b) => a + b, 0);
      for (const r of ordered) {
        if (r.kind !== "order" || base < r.minSubtotal) continue;
        const amt = r.percent !== undefined ? percentOf(base, r.percent) : Math.min(r.amount ?? 0, base);
        remaining -= Math.min(amt, remaining);
      }
      best = Math.min(best, remaining);
    }
  };

  const rec = (i: number) => {
    while (i < n && used[i]) i++;
    if (i === n) return leaf();
    // no unit-level rule on unit i
    used[i] = true;
    rec(i + 1);
    used[i] = false;
    for (const r of singles) {
      if (!matches(r.target, units[i]) || !groupFree(r)) continue;
      const s = singleSaving(r, net[i]);
      used[i] = true;
      net[i] -= s;
      appliedRules.push(r);
      rec(i + 1);
      appliedRules.pop();
      net[i] += s;
      used[i] = false;
    }
    for (const r of multis) {
      if (!multiEligible(r, units[i]) || !groupFree(r) || (uses.get(r.id) ?? 0) >= r.max) continue;
      const others = units.map((_, j) => j).filter((j) => j > i && !used[j]);
      forEachSubset(others, multiSize(r) - 1, (pick) => {
        const idx = [i, ...pick];
        const ev = evaluateMulti(r, idx.map((j) => units[j]));
        if (!ev) return;
        idx.forEach((j, k) => {
          used[j] = true;
          net[j] -= ev.perUnit[k];
        });
        appliedRules.push(r);
        uses.set(r.id, (uses.get(r.id) ?? 0) + 1);
        rec(i + 1);
        uses.set(r.id, uses.get(r.id)! - 1);
        appliedRules.pop();
        idx.forEach((j, k) => {
          used[j] = false;
          net[j] += ev.perUnit[k];
        });
      });
    }
  };
  rec(0);
  return best;
}

function applicable(r: CompiledRule, ctx: PricingContext): boolean {
  if (r.limitDays !== undefined && (!ctx.customerId || ctx.claimedRuleIds?.includes(r.id))) return false;
  if (r.kind === "order" && r.visit !== undefined && ctx.visitNumber !== r.visit) return false;
  return true;
}

function forEachSubset(items: number[], k: number, visit: (pick: number[]) => void) {
  const pick: number[] = [];
  const rec = (start: number) => {
    if (pick.length === k) return visit(pick);
    for (let s = start; s < items.length; s++) {
      pick.push(items[s]);
      rec(s + 1);
      pick.pop();
    }
  };
  rec(0);
}
