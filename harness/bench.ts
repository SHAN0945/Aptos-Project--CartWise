/**
 * In-process engine benchmark at the target shape: 30-line carts, 500 active rules.
 * Measures pricing only (no HTTP). Usage: npx tsx harness/bench.ts [carts] [seed]
 */
import { performance } from "node:perf_hooks";
import { priceCart } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";

const carts = Number(process.argv[2] ?? 2000);
const r = rng(Number(process.argv[3] ?? 42));
const cat = catalogue(r, 400, 40);
const rules = compileRuleSet(1, realisticRules(r, cat, 500, 40));
const ctx = { customerId: "c1", visitNumber: 2 };

const times: number[] = [];
let truncated = 0;
let nodes = 0;
for (let i = 0; i < carts; i++) {
  const cart = randomCart(r, cat, 30, 3);
  while (cart.lines.length < 30) cart.lines.push({ ...cart.lines[cart.lines.length % 7], qty: 1 });
  const t0 = performance.now();
  const q = priceCart(rules, cart, ctx);
  times.push(performance.now() - t0);
  if (!q.trace.search.complete) truncated++;
  nodes += q.trace.search.nodes;
}
times.sort((a, b) => a - b);
const pct = (p: number) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))].toFixed(2);
console.log(`carts=${carts} rules=500 lines=30`);
console.log(`p50=${pct(50)}ms p95=${pct(95)}ms p99=${pct(99)}ms max=${times[times.length - 1].toFixed(2)}ms`);
console.log(`avg nodes=${Math.round(nodes / carts)} search truncated on ${truncated}/${carts} carts`);
