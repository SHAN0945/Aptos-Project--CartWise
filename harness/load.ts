/**
 * Load + invariant run against the deployed stack (nginx -> two replicas -> Postgres).
 * Usage: npx tsx harness/load.ts [requests=2000] [concurrency=32] [base=http://localhost:8088]
 *
 * Each request is one customer journey: quote, check out, sometimes retry the checkout or return a line.
 * Few customers and many once-per-customer rules make checkouts for the same customer race on purpose.
 * Afterwards it checks, from the responses alone:
 *   - no customer redeemed a limited rule twice
 *   - every order total equals the total of the quote it came from
 *   - a retried checkout returns the same order
 *   - refunds equal the net of the returned lines
 */
import { performance } from "node:perf_hooks";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";

const N = Number(process.argv[2] ?? 2000);
const C = Number(process.argv[3] ?? 32);
const BASE = process.argv[4] ?? "http://localhost:8088";

const r = rng(99);
const cat = catalogue(r, 400, 40);
const rules = realisticRules(r, cat, 500, 40).map((x, i) => (i % 10 === 0 ? { ...x, oncePerCustomerDays: 30 } : x));
const limited = new Set(rules.filter((x) => "oncePerCustomerDays" in x).map((x) => x.id));
const customers = Array.from({ length: 40 }, (_, i) => `cust${i}`);

async function call(method: string, path: string, body?: unknown) {
  const t = performance.now();
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as any;
  return { status: res.status, json, ms: performance.now() - t, replica: res.headers.get("x-replica") ?? "?" };
}

const lat: Record<string, number[]> = { quote: [], checkout: [] };
const statuses = new Map<string, number>();
const replicas = new Map<string, number>();
const violations: string[] = [];
const redeemed = new Map<string, string>(); // customer|rule -> orderId
const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

async function journey(k: number) {
  const customerId = k % 5 === 0 ? undefined : customers[k % customers.length];
  const cart = randomCart(r, cat, 30, 3);
  const q = await call("POST", "/quotes", { customerId, cart });
  lat.quote.push(q.ms);
  count(replicas, q.replica);
  count(statuses, `quote ${q.status}`);
  if (q.status !== 201) return;

  const o = await call("POST", "/orders", { quoteId: q.json.quoteId });
  lat.checkout.push(o.ms);
  count(statuses, `checkout ${o.status}${o.status >= 400 ? " " + o.json.error : ""}`);
  if (o.status !== 201) return;
  if (o.json.total !== q.json.total) violations.push(`order ${o.json.orderId} total ${o.json.total} != quote ${q.json.total}`);

  if (customerId) {
    for (const a of o.json.trace.applied) {
      if (!limited.has(a.rule)) continue;
      const key = `${customerId}|${a.rule}`;
      if (redeemed.has(key)) violations.push(`${customerId} redeemed ${a.rule} twice (${redeemed.get(key)}, ${o.json.orderId})`);
      redeemed.set(key, o.json.orderId);
    }
  }

  if (k % 10 === 3) {
    const again = await call("POST", "/orders", { quoteId: q.json.quoteId });
    if (again.status !== 200 || again.json.orderId !== o.json.orderId) violations.push(`retry of ${q.json.quoteId} gave ${again.status}`);
  }
  if (k % 20 === 7) {
    const ret = await call("POST", `/orders/${o.json.orderId}/returns`, { lines: [0] });
    if (ret.status !== 201 || ret.json.refund !== o.json.lines[0].net) violations.push(`return on ${o.json.orderId}: ${ret.status} ${ret.json.refund}`);
  }
}

const pub = await call("POST", "/rule-sets", { rules });
if (pub.status !== 201) throw new Error(`publish failed: ${JSON.stringify(pub.json)}`);
console.log(`published version ${pub.json.version}: ${rules.length} rules, ${limited.size} once-per-customer`);

const t0 = performance.now();
let next = 0;
await Promise.all(
  Array.from({ length: C }, async () => {
    while (next < N) await journey(next++);
  }),
);
const secs = (performance.now() - t0) / 1000;

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]?.toFixed(1);
console.log(`${N} journeys, concurrency ${C}, ${secs.toFixed(1)}s (${(N / secs).toFixed(0)} journeys/s)`);
for (const [k, v] of Object.entries(lat)) console.log(`${k.padEnd(8)} p50=${pct(v, 50)}ms p95=${pct(v, 95)}ms p99=${pct(v, 99)}ms`);
console.log("replicas:", Object.fromEntries(replicas));
console.log("statuses:", Object.fromEntries([...statuses].sort()));
console.log(violations.length ? `INVARIANT VIOLATIONS (${violations.length}):\n  ${violations.slice(0, 20).join("\n  ")}` : "invariants: all held");
process.exit(violations.length ? 1 : 0);
