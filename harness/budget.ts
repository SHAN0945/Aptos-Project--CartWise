/** Missed savings and latency per node budget, against a 200k-node reference. Usage: npx tsx harness/budget.ts */
import { performance } from "node:perf_hooks";
import { priceCart } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import { catalogue, randomCart, rng } from "./gen.js";
import { realisticRules } from "./gen.js";
const r = rng(7); const cat = catalogue(r, 400, 40);
const rs = compileRuleSet(1, realisticRules(r, cat, 500, 40));
const ctx = { customerId: "c", visitNumber: 2 };
const budgets = [0, 500, 2000, 5000, 20000];
for (const lines of [5, 8, 12, 30]) {
  const carts = Array.from({ length: 60 }, () => { const c = randomCart(r, cat, lines, 2); while (c.lines.length < lines) c.lines.push({ ...c.lines[0], qty: 1 }); return c; });
  const ref = carts.map(c => priceCart(rs, c, ctx, { nodeBudget: 200000 }).total);
  const row: string[] = [];
  for (const b of budgets) {
    const ts: number[] = []; let miss = 0, lost = 0;
    carts.forEach((c, i) => { const t = performance.now(); const q = priceCart(rs, c, ctx, { nodeBudget: b }); ts.push(performance.now() - t); if (q.total > ref[i]) { miss++; lost += q.total - ref[i]; } });
    ts.sort((a, b) => a - b);
    row.push(`b=${b}: miss ${miss} (${lost}) p50 ${ts[30].toFixed(1)} p95 ${ts[57].toFixed(1)}`);
  }
  console.log(`lines=${lines}\n  ` + row.join("\n  "));
}
