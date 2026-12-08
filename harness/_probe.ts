import { performance } from "node:perf_hooks";
import { priceCart, priceCartGreedy } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";
const r = rng(42); const cat = catalogue(r, 400, 40);
const rs = compileRuleSet(1, realisticRules(r, cat, 500, 40));
const carts = Array.from({ length: 200 }, () => { const c = randomCart(r, cat, 30, 3); while (c.lines.length < 30) c.lines.push({ ...c.lines[c.lines.length % 7], qty: 1 }); return c; });
const ctx = { customerId: "c", visitNumber: 2 };
const g = carts.map(c => priceCartGreedy(rs, c, ctx).total);
for (const b of [0, 100, 300, 1000, 3000]) {
  const ts: number[] = []; let better = 0, complete = 0, saved = 0;
  carts.forEach((c, i) => { const t = performance.now(); const q = priceCart(rs, c, ctx, { nodeBudget: b }); ts.push(performance.now() - t); if (q.total < g[i]) { better++; saved += g[i] - q.total; } if (q.trace.search.complete) complete++; });
  ts.sort((a, b) => a - b);
  console.log(`budget=${b} p50=${ts[100].toFixed(1)} p95=${ts[190].toFixed(1)}ms complete=${complete}/200 beatsGreedy=${better}/200 extraSaved=${saved}`);
}
