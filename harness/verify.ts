/**
 * Checks every Definition of Done item from the brief against the running stack
 * (`docker compose up`), and prints one PASS/FAIL line per item.
 *
 * Usage: npm run verify -- [--rps 200] [--seconds 30] [--chaos] [--base http://localhost:8088]
 *   --chaos  also runs the load harness while killing and restarting one replica (needs docker).
 */
import { spawn, spawnSync } from "node:child_process";
import { goldenCarts } from "./golden.js";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const BASE = arg("base", "http://localhost:8088");
const RPS = arg("rps", "200");
const SECONDS = arg("seconds", "30");
const CHAOS = process.argv.includes("--chaos");
const results: { item: string; pass: boolean; detail: string }[] = [];
const record = (item: string, pass: boolean, detail: string) => {
  results.push({ item, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${item}: ${detail}`);
};

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}
const publish = async (rules: unknown[]) => {
  const r = await call("POST", "/rule-sets", { rules });
  if (r.status !== 201) throw new Error(`publish failed: ${JSON.stringify(r.json)}`);
  return r.json.version as number;
};
const run = Date.now().toString(36); // fresh customer ids on every run

// 1. Golden pack, through the API.
{
  let ok = 0;
  const failures: string[] = [];
  for (const g of goldenCarts) {
    await publish(g.rules);
    const customerId = g.ctx?.customerId ? `${run}-${g.id}` : undefined;
    // Recreate the customer history the case assumes: earlier visits this month and used offers.
    const prior = (g.ctx?.visitNumber ?? 1) - 1;
    for (let k = 0; k < prior; k++) {
      const useOffer = k === 0 && (g.ctx?.claimedRuleIds?.length ?? 0) > 0;
      const cart = useOffer ? g.cart : { lines: [{ sku: "filler", category: "filler", unitPrice: 100, qty: 1 }] };
      const q = await call("POST", "/quotes", { customerId, cart });
      await call("POST", "/orders", { quoteId: q.json.quoteId });
    }
    const q = await call("POST", "/quotes", { customerId, cart: g.cart });
    const applied = (q.json.trace?.applied ?? []).map((a: { rule: string }) => a.rule).sort();
    const good =
      q.status === 201 &&
      q.json.total === g.expected.total &&
      (!g.expected.applied || JSON.stringify(applied) === JSON.stringify([...g.expected.applied].sort()));
    if (good) ok++;
    else failures.push(`${g.id} got ${q.json.total} expected ${g.expected.total}`);
  }
  const adversarial = goldenCarts.filter((g) => g.greedyWrong).length;
  record("40 golden carts", ok === goldenCarts.length, `${ok}/${goldenCarts.length} correct, ${adversarial} of them where greedy is wrong${failures.length ? "; " + failures.join("; ") : ""}`);
}

// 2. Same cart 1,000 times, across both replicas: same total and trace.
{
  const g = goldenCarts.find((x) => x.greedyWrong)!;
  await publish([...g.rules, { id: "TIE1", type: "fixed_off", target: { skus: ["cap"] }, amount: 100 }, { id: "TIE2", type: "fixed_off", target: { skus: ["cap"] }, amount: 100 }]);
  const seen = new Set<string>();
  for (let k = 0; k < 1000; k += 50) {
    const batch = await Promise.all(Array.from({ length: 50 }, () => call("POST", "/quotes", { cart: g.cart })));
    for (const q of batch) seen.add(JSON.stringify({ total: q.json.total, lines: q.json.lines, applied: q.json.trace.applied, rejected: q.json.trace.rejected }));
  }
  record("same cart priced 1,000 times", seen.size === 1, `${seen.size} distinct result(s) over 1,000 quotes`);
}

// 3. 200 concurrent redemptions of a once-per-30-days offer by one customer, across replicas.
{
  await publish([{ id: "ONCE", type: "percent_off", target: { skus: ["shirt"] }, percent: 50, oncePerCustomerDays: 30 }]);
  const customerId = `${run}-race`;
  const cart = { lines: [{ sku: "shirt", category: "tops", unitPrice: 2000, qty: 1 }] };
  const quotes = await Promise.all(Array.from({ length: 200 }, () => call("POST", "/quotes", { customerId, cart })));
  const orders = await Promise.all(quotes.map((q) => call("POST", "/orders", { quoteId: q.json.quoteId })));
  const got = orders.filter((o) => o.json.trace?.applied?.some((a: { rule: string }) => a.rule === "ONCE"));
  const explained = orders.filter((o) => o.json.trace?.rejected?.some((x: { rule: string; reason: string }) => x.rule === "ONCE" && x.reason === "customer_limit"));
  const created = orders.filter((o) => o.status === 201).length;
  record(
    "200 concurrent once-per-30-days redemptions",
    got.length === 1 && explained.length === 199 && created === 200,
    `${got.length} got the offer, ${explained.length} priced without it (customer_limit in trace), ${created} orders placed`,
  );
}

// 4-6. Mid-load publish, version isolation, 200 replays, exact line sums, p95 at the target rate.
{
  const out = spawnSync(`npx tsx harness/rate.ts ${Number(RPS)} ${Number(SECONDS)} ${JSON.stringify(BASE)}`, { encoding: "utf8", shell: true });
  const text = out.stdout + out.stderr;
  const line = (re: RegExp) => text.split("\n").find((l) => re.test(l)) ?? "(no output)";
  const invariants = /invariants: all held/.test(text);
  const replay = line(/replayed/);
  record("new version mid-load: no mixed versions, 200 replays match", invariants && /replayed 200\/200/.test(replay), replay.trim());
  record("line discounts add up exactly, every quote", invariants, invariants ? "checked on every quote of the load run" : line(/VIOLATION/));
  record(`p95 under 50 ms at ${RPS}/s`, /PASS p95/.test(text), `${line(/^latency/).trim()} (${line(/achieved/).trim()})`);
}

// Optional chaos: kill and restart a replica during the journey load; invariants must hold.
if (CHAOS) {
  const load = spawn(`npx tsx harness/load.ts 2500 32 ${JSON.stringify(BASE)}`, { shell: true });
  let text = "";
  load.stdout.on("data", (d) => (text += d));
  load.stderr.on("data", (d) => (text += d));
  await new Promise((r) => setTimeout(r, 6000));
  spawnSync("docker", ["compose", "kill", "app2"], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 6000));
  spawnSync("docker", ["compose", "up", "-d", "app2"], { stdio: "ignore" });
  await new Promise((r) => load.on("close", r));
  const ok = /invariants: all held/.test(text);
  const retries = text.split("\n").find((l) => l.includes("retries after 5xx")) ?? "";
  const lines = text.split("\n");
  const violations = lines.slice(Math.max(0, lines.findIndex((l) => l.includes("VIOLATION")))).slice(0, 6);
  record("replica killed mid-load", ok, ok ? `invariants held; ${retries.trim()}` : violations.join(" | "));
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
