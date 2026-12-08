/**
 * Blind test: the engine on data no test or tuning has seen. Seeds are drawn fresh each run
 * (printed, so a failure can be replayed with --seed), shapes differ from the unit tests, and the
 * engine runs with its shipping defaults (the oracle unit test uses an unbounded node budget).
 *
 *   npx tsx harness/blind.ts [--seed N] [--small 3000] [--large 400]
 *
 * Small carts, against the brute-force oracle: when the search reports complete, the total must
 * equal the oracle's exactly; it is never worse than greedy.
 * Large carts (1-60 lines, 50-800 realistic rules), checked on every cart:
 *   - lines add up: gross - item - order = net, all >= 0, and they sum to the quote's discount
 *   - never worse than greedy
 *   - pricing the same cart again gives an identical result
 *   - shuffling the order of cart lines does not change the total
 */
import { isDeepStrictEqual } from "node:util";
import { randomInt } from "node:crypto";
import { priceCart, priceCartGreedy } from "../app/src/engine/price.js";
import { compileRuleSet } from "../app/src/engine/rules.js";
import type { Cart } from "../app/src/engine/types.js";
import { catalogue, randomCart, randomRules, realisticRules, rng, type Rng } from "./gen.js";
import { oracleTotal } from "./oracle.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : undefined;
};
const base = arg("seed") ?? randomInt(1_000_000, 2_000_000_000);
const SMALL = arg("small") ?? 3000;
const LARGE = arg("large") ?? 400;
console.log(`blind test, base seed ${base} (replay with --seed ${base})`);

const failures: string[] = [];
const fail = (msg: string) => {
  failures.push(msg);
  if (failures.length <= 10) console.log(`  FAIL ${msg}`);
};

const unitsOf = (c: Cart) => c.lines.reduce((s, l) => s + l.qty, 0);

function shuffled<T>(r: Rng, xs: readonly T[]): T[] {
  const out = xs.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 1. Small carts against the oracle, with default engine options.
let complete = 0;
let incompleteBelowOracle = 0;
let greedyWrong = 0;
for (let k = 0; k < SMALL; k++) {
  const seed = base + k;
  const r = rng(seed);
  const cat = catalogue(r, r.int(3, 10), r.int(1, 4));
  const rules = compileRuleSet(1, randomRules(r, cat, r.int(1, 7), 4));
  let cart = randomCart(r, cat, 4, 3);
  while (unitsOf(cart) > 10) cart = randomCart(r, cat, 4, 3); // keep brute force tractable
  const ctx = { customerId: "c", visitNumber: r.int(1, 4) };
  const q = priceCart(rules, cart, ctx);
  const expected = oracleTotal(rules, cart, ctx);
  const greedy = priceCartGreedy(rules, cart, ctx).total;
  if (q.total > greedy) fail(`small seed ${seed}: engine ${q.total} worse than greedy ${greedy}`);
  if (greedy > expected) greedyWrong++;
  if (q.total < expected) fail(`small seed ${seed}: engine ${q.total} below the oracle's optimum ${expected} (impossible price)`);
  if (q.trace.search.complete) {
    complete++;
    if (q.total !== expected) fail(`small seed ${seed}: search complete but engine ${q.total} != oracle ${expected}`);
  } else if (q.total !== expected) incompleteBelowOracle++;
}
console.log(
  `small carts: ${SMALL} priced; search complete on ${complete}, all of them equal to the oracle; ` +
    `${SMALL - complete} truncated, ${incompleteBelowOracle} of those short of the optimum; greedy was wrong on ${greedyWrong}`,
);

// 2. Large carts: invariants on every cart.
let truncated = 0;
for (let k = 0; k < LARGE; k++) {
  const seed = base + 1_000_000 + k;
  const r = rng(seed);
  const cat = catalogue(r, r.int(50, 600), r.int(5, 60));
  const rules = compileRuleSet(1, realisticRules(r, cat, r.int(50, 800), 40));
  const cart = randomCart(r, cat, r.int(1, 60), 4);
  const ctx = { customerId: `c${seed}`, visitNumber: r.int(1, 5) };
  const q = priceCart(rules, cart, ctx);
  if (!q.trace.search.complete) truncated++;

  let sum = 0;
  q.lines.forEach((l, i) => {
    if (l.gross - l.itemDiscount - l.orderDiscount !== l.net) fail(`large seed ${seed} line ${i}: gross - discounts != net`);
    if (l.net < 0 || l.itemDiscount < 0 || l.orderDiscount < 0) fail(`large seed ${seed} line ${i}: negative amount`);
    sum += l.itemDiscount + l.orderDiscount;
  });
  if (sum !== q.discount) fail(`large seed ${seed}: line discounts ${sum} != discount ${q.discount}`);
  if (q.subtotal - q.discount !== q.total) fail(`large seed ${seed}: subtotal - discount != total`);

  const greedy = priceCartGreedy(rules, cart, ctx).total;
  if (q.total > greedy) fail(`large seed ${seed}: engine ${q.total} worse than greedy ${greedy}`);

  if (!isDeepStrictEqual(priceCart(rules, cart, ctx), q)) fail(`large seed ${seed}: second pricing differs`);

  const reordered = priceCart(rules, { lines: shuffled(r, cart.lines) }, ctx);
  if (reordered.total !== q.total) fail(`large seed ${seed}: shuffled lines give ${reordered.total}, original ${q.total}`);
}
console.log(`large carts: ${LARGE} priced (1-60 lines, 50-800 rules); search truncated on ${truncated}; invariants checked on every cart`);

console.log(failures.length ? `BLIND TEST FAILED: ${failures.length} failure(s)` : "BLIND TEST PASSED");
process.exit(failures.length ? 1 : 0);
