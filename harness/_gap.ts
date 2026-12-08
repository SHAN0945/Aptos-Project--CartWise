import { priceCart, priceCartGreedy } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";
const r = rng(7); const cat = catalogue(r, 400, 40);
const rs = compileRuleSet(1, realisticRules(r, cat, 500, 40));
const ctx = { customerId: "c", visitNumber: 2 };
for (const lines of [5, 8, 12, 20]) {
  let n = 0, opt = 0, gWrong = 0, lsWrong = 0, gGap = 0, lsGap = 0;
  for (let k = 0; k < 60; k++) {
    const c = randomCart(r, cat, lines, 2); while (c.lines.length < lines) c.lines.push({ ...c.lines[0], sku: c.lines[0].sku, qty: 1 });
    const full = priceCart(rs, c, ctx, { nodeBudget: 300000 });
    if (!full.trace.search.complete) continue; n++;
    const g = priceCartGreedy(rs, c, ctx).total; const ls = priceCart(rs, c, ctx, { nodeBudget: 0 }).total;
    if (g > full.total) { gWrong++; gGap += g - full.total; } if (ls > full.total) { lsWrong++; lsGap += ls - full.total; }
  }
  console.log(`lines=${lines}: solved ${n}/60 | greedy suboptimal ${gWrong} (lost ${gGap}) | greedy+local suboptimal ${lsWrong} (lost ${lsGap})`);
}
