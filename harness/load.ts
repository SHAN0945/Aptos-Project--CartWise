/**
 * Load + invariant run against the deployed stack (nginx -> two replicas -> Postgres).
 * Usage: npx tsx harness/load.ts [requests=2000] [concurrency=32] [base=http://localhost:8088]
 *
 * Each request is one customer journey: quote, check out, sometimes retry the checkout or return a line.
 * Few customers and many once-per-customer rules make checkouts for the same customer race on purpose.
 * Afterwards it checks, from the responses alone:
 *   - no customer redeemed a limited rule twice
 *   - every order total equals its quote's total, unless the order says it was repriced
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
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: `non_json_${res.status}` }; // e.g. nginx's own error page when no replica answered
  }
  return { status: res.status, json, ms: performance.now() - t, replica: res.headers.get("x-replica") ?? "?" };
}

/** Retry a request that failed in transport (5xx from nginx or a dying replica), as a client would. */
async function withRetry(method: string, path: string, body: unknown, onRetry: () => void) {
  for (let attempt = 0; ; attempt++) {
    const res = await call(method, path, body);
    if (res.status < 500 || attempt === 5) return { ...res, retried: attempt > 0 };
    onRetry();
    await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
  }
}

let retries = 0;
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

  // Checkout is idempotent per quote, so retrying after an unknown outcome is always safe.
  const o = await withRetry("POST", "/orders", { quoteId: q.json.quoteId }, () => retries++);
  lat.checkout.push(o.ms);
  count(statuses, `checkout ${o.status}${o.status >= 400 ? " " + o.json.error : ""}`);
  if (o.status !== 201 && !(o.retried && o.status === 200)) return; // 200 after a retry: the first attempt committed
  // An order keeps its quoted price unless the customer's state changed first (then repriced, and explained).
  if (o.json.repriced) count(statuses, "checkout repriced");
  else if (o.json.total !== q.json.total) violations.push(`order ${o.json.orderId} total ${o.json.total} != quote ${q.json.total}`);

  if (customerId) {
    for (const a of o.json.trace.applied) {
      if (!limited.has(a.rule)) continue;
      const key = `${customerId}|${a.rule}`;
      if (redeemed.has(key)) violations.push(`${customerId} redeemed ${a.rule} twice (${redeemed.get(key)}, ${o.json.orderId})`);
      redeemed.set(key, o.json.orderId);
    }
  }

  if (k % 10 === 3) {
    // A transport failure (replica killed) is retried like any client would; the server must still
    // return the same order, never a second one.
    const again = await withRetry("POST", "/orders", { quoteId: q.json.quoteId }, () => retries++);
    if (again.status !== 200 || again.json.orderId !== o.json.orderId) violations.push(`retry of ${q.json.quoteId} gave ${again.status}`);
  }
  if (k % 20 === 7) {
    const ret = await withRetry("POST", `/orders/${o.json.orderId}/returns`, { lines: [0] }, () => retries++);
    // After a failed attempt, 409 means the first attempt committed: safe, nothing refunded twice.
    const committedEarlier = ret.retried && ret.status === 409 && ret.json.error === "line_already_returned";
    if (!committedEarlier && (ret.status !== 201 || ret.json.refund !== o.json.lines[0].net)) {
      violations.push(`return on ${o.json.orderId}: ${ret.status} ${ret.json.refund}`);
    }
  }
}

/** Pricing counters per replica. nginx picks the replica, so ask until both have answered. */
async function metrics(): Promise<Map<string, any>> {
  const out = new Map<string, any>();
  for (let i = 0; i < 40 && out.size < 2; i++) {
    const m = await call("GET", "/metrics");
    if (m.status === 200) out.set(m.json.replica, m.json.pricing);
  }
  return out;
}

const before = await metrics();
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
console.log("replicas:", Object.fromEntries(replicas), `retries after 5xx: ${retries}`);
for (const [replica, m] of [...(await metrics())].sort()) {
  const b = before.get(replica) ?? { jobs: 0, engineMs: 0, wallMs: 0, refused: 0 };
  const jobs = m.jobs - b.jobs;
  const per = (k: string) => (jobs ? ((m[k] - b[k]) / jobs).toFixed(1) : "-");
  console.log(
    `pricing ${replica}: ${m.mode} x${m.workers}, ${jobs} jobs, engine ${per("engineMs")}ms/job, ` +
      `with queue+hand-off ${per("wallMs")}ms/job, refused ${m.refused - b.refused}`,
  );
}
console.log("statuses:", Object.fromEntries([...statuses].sort()));
console.log(violations.length ? `INVARIANT VIOLATIONS (${violations.length}):\n  ${violations.slice(0, 20).join("\n  ")}` : "invariants: all held");
process.exit(violations.length ? 1 : 0);
