/**
 * Fixed-rate quote load against the deployed stack, with a rule-set publish half-way through.
 * Usage: [SEED=n] npx tsx harness/rate.ts [rps=200] [seconds=30] [base=http://localhost:8088]
 *
 * Requests are sent on a fixed schedule (open loop), not one after another, so a slow server
 * shows up as latency instead of quietly lowering the request rate.
 * Brief targets: 30-line carts, 500 active rules, 200 requests/s, p95 under 50 ms.
 *
 * Checks:
 *   - p95 latency at the target rate
 *   - no quote mixes rules from two versions (rule ids are prefixed with their version)
 *   - 200 old quotes, from both versions, replay to the same total and trace
 *   - every quote's line discounts add up exactly to its total discount
 */
import { performance } from "node:perf_hooks";
import { catalogue, randomCart, realisticRules, rng } from "./gen.js";

const RPS = Number(process.argv[2] ?? 200);
const SECONDS = Number(process.argv[3] ?? 30);
const BASE = process.argv[4] ?? "http://localhost:8088";

// SEED picks a different catalogue, rule sets and carts (blind runs); the default keeps runs comparable.
const SEED = Number(process.env.SEED ?? 2026);
const r = rng(SEED);
const cat = catalogue(r, 400, 40);
const ruleSet = (prefix: string) => realisticRules(r, cat, 500, 40).map((x) => ({ ...x, id: `${prefix}-${x.id}` }));
const before = ruleSet("A");
const after = ruleSet("B");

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
    json = { error: `non_json_${res.status}` };
  }
  const stages: Record<string, number> = {};
  for (const m of (res.headers.get("server-timing") ?? "").matchAll(/(\w+);dur=([\d.]+)/g)) stages[m[1]] = Number(m[2]);
  return { status: res.status, json, ms: performance.now() - t, stages };
}

function thirtyLineCart() {
  const c = randomCart(r, cat, 30, 3);
  while (c.lines.length < 30) {
    const p = r.pick(cat);
    c.lines.push({ sku: p.sku, category: p.category, unitPrice: p.price, qty: r.int(1, 3) });
  }
  return c;
}

const vA = await call("POST", "/rule-sets", { rules: before });
if (vA.status !== 201) throw new Error(`publish failed: ${JSON.stringify(vA.json)}`);
const prefixOf = new Map<number, string>([[vA.json.version, "A"]]);

// Warm-up, not measured: 3 s at the target rate, so every worker has compiled the version and the
// JIT has settled before timing starts (a judge may run this seconds after docker compose up).
const WARM_SECONDS = 3;
{
  const warm: Promise<unknown>[] = [];
  const w0 = performance.now();
  for (let i = 0; i < RPS * WARM_SECONDS; i++) {
    const wait = w0 + (i * 1000) / RPS - performance.now();
    if (wait > 1) await new Promise((res) => setTimeout(res, wait));
    warm.push(call("POST", "/quotes", { cart: thirtyLineCart() }));
  }
  await Promise.all(warm);
}

const total = RPS * SECONDS;
const carts = Array.from({ length: total }, thirtyLineCart);
const lat: number[] = [];
const stageMs = new Map<string, number[]>(); // server-side time per stage, from Server-Timing
const errors = new Map<string, number>();
const violations: string[] = [];
const quotes: { id: string; total: number; version: number }[] = [];
let published = false;

console.log(`seed ${SEED}; v${vA.json.version} live; warmed up for ${WARM_SECONDS}s (not measured); sending ${total} quotes at ${RPS}/s for ${SECONDS}s, publishing a new version at ${SECONDS / 2}s`);
const t0 = performance.now();
const inflight: Promise<void>[] = [];
for (let i = 0; i < total; i++) {
  const due = t0 + (i * 1000) / RPS;
  const wait = due - performance.now();
  if (wait > 1) await new Promise((res) => setTimeout(res, wait));
  if (!published && i >= total / 2) {
    published = true;
    inflight.push(
      call("POST", "/rule-sets", { rules: after }).then((p) => {
        if (p.status !== 201) violations.push(`mid-load publish failed: ${p.status}`);
        else prefixOf.set(p.json.version, "B");
      }),
    );
  }
  inflight.push(
    call("POST", "/quotes", { customerId: `c${i % 50}`, cart: carts[i] }).then((q) => {
      lat.push(q.ms);
      for (const [k, v] of Object.entries(q.stages)) (stageMs.get(k) ?? stageMs.set(k, []).get(k)!).push(v);
      if (q.status !== 201) {
        errors.set(`${q.status} ${q.json.error}`, (errors.get(`${q.status} ${q.json.error}`) ?? 0) + 1);
        return;
      }
      quotes.push({ id: q.json.quoteId, total: q.json.total, version: q.json.version });
      const lineSum = q.json.lines.reduce((s: number, l: any) => s + l.itemDiscount + l.orderDiscount, 0);
      if (lineSum !== q.json.discount) violations.push(`quote ${q.json.quoteId}: lines sum ${lineSum} != discount ${q.json.discount}`);
      if (q.json.trace.version !== q.json.version) violations.push(`quote ${q.json.quoteId}: trace version differs`);
      const ids = [...q.json.trace.applied, ...q.json.trace.rejected].map((x: { rule: string }) => x.rule);
      const prefixes = new Set(ids.map((id: string) => id.split("-")[0]));
      if (prefixes.size > 1) violations.push(`quote ${q.json.quoteId} mixes rules from versions ${[...prefixes].join(", ")}`);
      (q.json as any)._prefixes = prefixes;
      const expected = prefixOf.get(q.json.version);
      if (expected && prefixes.size === 1 && !prefixes.has(expected)) {
        violations.push(`quote ${q.json.quoteId} says v${q.json.version} but used rules from another version`);
      }
    }),
  );
}
await Promise.all(inflight);
const secs = (performance.now() - t0) / 1000;

// Replay 200 quotes spread over both versions.
const byVersion = [...new Set(quotes.map((q) => q.version))];
const sample = quotes.filter((_, k) => k % Math.max(1, Math.floor(quotes.length / 200)) === 0).slice(0, 200);
let replayed = 0;
for (const q of sample) {
  const rep = await call("GET", `/quotes/${q.id}/replay`);
  if (rep.status !== 200 || !rep.json.matches || rep.json.total !== q.total || rep.json.version !== q.version) {
    violations.push(`replay of ${q.id} (v${q.version}): status ${rep.status}, matches ${rep.json.matches}, total ${rep.json.total} vs ${q.total}`);
  } else replayed++;
}

lat.sort((a, b) => a - b);
const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))].toFixed(1);
const p95 = Number(pct(95));
console.log(`sent ${total} quotes in ${secs.toFixed(1)}s (${(total / secs).toFixed(0)}/s achieved)`);
console.log(`latency p50=${pct(50)}ms p95=${pct(95)}ms p99=${pct(99)}ms max=${lat[lat.length - 1].toFixed(1)}ms`);
const stagePct = (xs: number[], p: number) => xs.sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))].toFixed(1);
console.log(`server stages p50/p95: ${[...stageMs].map(([k, xs]) => `${k} ${stagePct(xs, 50)}/${stagePct(xs, 95)}ms`).join(", ")}`);
console.log(`versions seen: ${byVersion.map((v) => `v${v}`).join(", ")}; replayed ${replayed}/${sample.length} with matching totals and traces`);
if (errors.size) console.log("errors:", Object.fromEntries(errors));
console.log(`${p95 < 50 ? "PASS" : "FAIL"} p95 ${p95}ms (target < 50ms at ${RPS}/s)`);
console.log(violations.length ? `INVARIANT VIOLATIONS (${violations.length}):\n  ${violations.slice(0, 20).join("\n  ")}` : "invariants: all held");
process.exit(violations.length || errors.size ? 1 : 0);
