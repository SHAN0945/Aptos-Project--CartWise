import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app/src/app.js";
import { exampleCart, exampleRules } from "../app/src/api/dashboard.js";

/**
 * API + Postgres integration tests. Needs a scratch database it may wipe:
 *   TEST_DATABASE_URL=postgres://pricing:pricing@localhost:55432/pricing_test npm test
 * Skipped when the variable is unset. Two apps with separate pools stand in for two replicas.
 */
const url = process.env.TEST_DATABASE_URL;
const schema = readFileSync(new URL("../db/001_schema.sql", import.meta.url), "utf8");

const line = (sku: string, unitPrice: number, qty = 1, category = "c1") => ({ sku, category, unitPrice, qty });

describe.skipIf(!url).each([0, 2])("API over Postgres, %i pricing workers", (workers) => {
  const pools: pg.Pool[] = [];
  let a: ReturnType<typeof buildApp>;
  let b: ReturnType<typeof buildApp>;

  beforeAll(() => {
    pools.push(new pg.Pool({ connectionString: url, max: 5 }), new pg.Pool({ connectionString: url, max: 5 }));
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
  });

  // Fresh apps per test: each caches compiled rule sets by version, and the database is wiped between tests.
  beforeEach(async () => {
    await pools[0].query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await pools[0].query(schema);
    a = buildApp(pools[0], { replicaId: "a", workers });
    b = buildApp(pools[1], { replicaId: "b", workers });
  });

  afterEach(async () => {
    await Promise.all([a.close(), b.close()]);
  });

  const post = (app: typeof a, url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as object });
  const publish = async (rules: unknown[]) => {
    const r = await post(a, "/rule-sets", { rules });
    expect(r.statusCode).toBe(201);
    return r.json().version as number;
  };
  const quote = async (cart: unknown, customerId?: string, app = a) => {
    const r = await post(app, "/quotes", { cart, customerId });
    expect(r.statusCode, r.body).toBe(201);
    return r.json();
  };

  it("refuses to quote before any rule set exists", async () => {
    const r = await post(a, "/quotes", { cart: { lines: [line("s1", 1000)] } });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe("no_rule_set_published");
  });

  it("validates rule sets and numbers versions", async () => {
    const bad = await post(a, "/rule-sets", { rules: [{ id: "X", type: "percent_off", target: {}, percent: 10 }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("invalid_request");
    expect(await publish([])).toBe(1);
    expect(await publish([{ id: "R1", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }])).toBe(2);
    const cur = await a.inject({ method: "GET", url: "/rule-sets/current" });
    expect(cur.json().version).toBe(2);
    expect((await a.inject({ method: "GET", url: "/rule-sets/9" })).statusCode).toBe(404);
  });

  it("serializes concurrent publishes into distinct versions", async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => post(i % 2 ? a : b, "/rule-sets", { rules: [] })));
    expect(rs.map((r) => r.statusCode).every((s) => s === 201)).toBe(true);
    expect(rs.map((r) => r.json().version).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("rejects malformed carts and ids", async () => {
    await publish([]);
    expect((await post(a, "/quotes", { cart: { lines: [] } })).statusCode).toBe(400);
    expect((await post(a, "/quotes", { cart: { lines: [line("s1", 10.5)] } })).statusCode).toBe(400);
    expect((await post(a, "/quotes", { cart: { lines: [line("s1", 100, 150), line("s2", 100, 60)] } })).statusCode).toBe(400);
    expect((await a.inject({ method: "GET", url: "/quotes/not-a-uuid" })).statusCode).toBe(404);
    expect((await post(a, "/orders", { quoteId: "nope" })).statusCode).toBe(400);
    expect((await post(a, "/orders", { quoteId: crypto.randomUUID() })).statusCode).toBe(404);
  });

  it("quotes, checks out once, and replays checkout idempotently on either replica", async () => {
    await publish([{ id: "R1", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }]);
    const q = await quote({ lines: [line("s1", 1000, 2), line("s2", 500)] });
    expect(q.total).toBe(2300);
    expect((await b.inject({ method: "GET", url: `/quotes/${q.quoteId}` })).json().total).toBe(2300);

    const first = await post(a, "/orders", { quoteId: q.quoteId });
    expect(first.statusCode).toBe(201);
    const again = await post(b, "/orders", { quoteId: q.quoteId });
    expect(again.statusCode).toBe(200);
    expect(again.json().orderId).toBe(first.json().orderId);
    expect(first.json().total).toBe(2300);

    const m = (await a.inject({ method: "GET", url: "/metrics" })).json();
    expect(m).toMatchObject({ replica: "a", pricing: { mode: workers ? "workers" : "inline", workers, jobs: 1 } });
  });

  it("reports per-stage server timing on a quote", async () => {
    await publish([{ id: "R1", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }]);
    const res = await post(a, "/quotes", { cart: { lines: [line("s1", 1000)] } });
    expect(res.statusCode).toBe(201);
    expect(res.headers["server-timing"]).toMatch(/^read;dur=[\d.]+, price;dur=[\d.]+, write;dur=[\d.]+$/);
  });

  it("survives Postgres dropping every connection (as on a restart) and keeps serving", async () => {
    await publish([{ id: "R1", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }]);
    await quote({ lines: [line("s1", 1000)] }, "u1", a);
    await quote({ lines: [line("s1", 1000)] }, "u1", b); // both pools now hold idle connections

    // What a restart does to the apps: the server ends every other connection to the database.
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const { rows } = await admin.query(
      "SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
    await admin.end();
    expect(rows[0].n).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 200)); // let the pools see the closed connections

    // Unhandled, the pools' 'error' events would have crashed the process (and failed this run).
    const q = await quote({ lines: [line("s1", 1000)] }, "u1", b);
    expect(q.total).toBe(900);
    expect((await post(a, "/orders", { quoteId: q.quoteId })).statusCode).toBe(201);
  });

  it("lets exactly one of many concurrent checkouts of the same quote create the order", async () => {
    await publish([]);
    const q = await quote({ lines: [line("s1", 1000)] });
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => post(i % 2 ? a : b, "/orders", { quoteId: q.quoteId })));
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 200)).toHaveLength(9);
    expect(new Set(rs.map((r) => r.json().orderId)).size).toBe(1);
    const { rows } = await pools[0].query("SELECT COUNT(*)::int AS n FROM orders");
    expect(rows[0].n).toBe(1);
  });

  it("honours a quote's rule-set version after a newer version is published", async () => {
    await publish([{ id: "R1", type: "fixed_off", target: { skus: ["s1"] }, amount: 300 }]);
    const q = await quote({ lines: [line("s1", 1000)] });
    await publish([]);
    const o = await post(b, "/orders", { quoteId: q.quoteId });
    expect(o.statusCode).toBe(201);
    expect(o.json()).toMatchObject({ total: 700, version: 1 });
    expect((await quote({ lines: [line("s1", 1000)] })).total).toBe(1000);
  });

  it("replays a quote under its own version after a newer one is published (brief: v12 then v13)", async () => {
    await publish([
      { id: "X", type: "buy_x_get_y", buy: { target: { skus: ["shirt"] }, qty: 2 }, get: { target: { skus: ["cap"] }, qty: 1 } },
      { id: "Y", type: "percent_off", target: { skus: ["shirt"] }, percent: 40 },
    ]);
    const q = await quote({ lines: [line("shirt", 2000, 2, "tops"), line("cap", 1000, 1, "hats")] });
    expect(q.total).toBe(3400);
    await publish([{ id: "Z", type: "percent_off", target: { skus: ["cap"] }, percent: 90 }]);

    const r = await b.inject({ method: "GET", url: `/quotes/${q.quoteId}/replay` });
    expect(r.statusCode).toBe(200);
    const rep = r.json();
    expect(rep).toMatchObject({ quoteId: q.quoteId, matches: true, version: 1, total: 3400, quotedTotal: 3400 });
    expect(rep.trace).toEqual(q.trace);
    expect(rep.lines).toEqual(q.lines);
    expect((await quote({ lines: [line("cap", 1000, 1, "hats")] })).total).toBe(100); // new quotes use v2
  });

  it("replays with the customer context the quote was priced with, not today's", async () => {
    await publish([
      { id: "WELCOME", type: "percent_off", target: { skus: ["s1"] }, percent: 50, oncePerCustomerDays: 30 },
      { id: "SECOND", type: "nth_visit", n: 1, amount: 100 },
    ]);
    const q = await quote({ lines: [line("s1", 1000)] }, "erin");
    expect(q.total).toBe(400);
    expect((await post(a, "/orders", { quoteId: q.quoteId })).statusCode).toBe(201); // erin now has a claim and a visit
    const rep = (await b.inject({ method: "GET", url: `/quotes/${q.quoteId}/replay` })).json();
    expect(rep).toMatchObject({ matches: true, total: 400 });
  });

  it("serves the optional dashboard, whose script parses and whose example rules and cart price as shown", async () => {
    const page = await a.inject({ method: "GET", url: "/dashboard" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    const script = page.body.match(/<script>([\s\S]*)<\/script>/)![1];
    expect(() => new Function(script)).not.toThrow(); // syntax only; it is not run here
    await publish(exampleRules);
    const q = await quote(exampleCart, "alice");
    // SHIRT40 beats CAP-FREE (3400 vs 4000), then WELCOME takes 500 off a subtotal over 3000.
    expect(q.trace.applied.map((x: { rule: string }) => x.rule)).toEqual(["SHIRT40", "WELCOME"]);
    expect(q.total).toBe(2900);
  });

  it("returns 404 when replaying an unknown quote", async () => {
    await publish([]);
    expect((await a.inject({ method: "GET", url: `/quotes/${crypto.randomUUID()}/replay` })).statusCode).toBe(404);
  });

  it("simulates last week's orders under a draft without publishing it", async () => {
    await publish([{ id: "TEN", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }]);
    for (const cart of [{ lines: [line("s1", 1000)] }, { lines: [line("s1", 1000, 2), line("s2", 500)] }]) {
      const q = await quote(cart);
      expect((await post(a, "/orders", { quoteId: q.quoteId })).statusCode).toBe(201);
    }
    const old = await quote({ lines: [line("s1", 1000)] });
    await post(a, "/orders", { quoteId: old.quoteId });
    await pools[0].query("UPDATE orders SET created_at = now() - interval '10 days' WHERE quote_id = $1", [old.quoteId]);

    const r = await post(b, "/simulations", {
      rules: [{ id: "HALF", type: "percent_off", target: { skus: ["s1"] }, percent: 50 }, { id: "T", type: "spend_threshold", minSubtotal: 2000, amount: 100 }],
    });
    expect(r.statusCode).toBe(200);
    // Actual: 900 + (1800 + 500) = 3200. Draft: 500 + (1000 + 500 = 1500, under 2000: no T) = 2000.
    expect(r.json()).toMatchObject({ orders: 2, truncated: false, actualTotal: 3200, draftTotal: 2000, difference: -1200 });
    expect(r.json().rules).toEqual([{ rule: "HALF", orders: 2, saving: 1500 }]);
    expect(r.json().biggestChanges.map((c: { actual: number; draft: number }) => [c.actual, c.draft])).toEqual([[2300, 1500], [900, 500]]);
    expect((await a.inject({ method: "GET", url: "/rule-sets/current" })).json().version).toBe(1); // nothing published

    expect((await post(a, "/simulations", { rules: [{ id: "X", type: "percent_off", target: {}, percent: 10 }] })).statusCode).toBe(400);
  });

  it("refuses an expired quote", async () => {
    await publish([]);
    const q = await quote({ lines: [line("s1", 1000)] });
    await pools[0].query("UPDATE quotes SET expires_at = now() - interval '1 second' WHERE id = $1", [q.quoteId]);
    const r = await post(a, "/orders", { quoteId: q.quoteId });
    expect(r.statusCode).toBe(410);
    expect(r.json().error).toBe("quote_expired");
  });

  it("lets a once-per-customer promotion be redeemed once, even racing across replicas", async () => {
    await publish([{ id: "WELCOME", type: "percent_off", target: { skus: ["s1"] }, percent: 50, oncePerCustomerDays: 30 }]);
    const cart = { lines: [line("s1", 1000)] };
    const q1 = await quote(cart, "alice", a);
    const q2 = await quote(cart, "alice", b);
    expect(q1.total).toBe(500);
    expect(q2.total).toBe(500);

    // Brief: exactly one redemption gets the offer; the other order is priced without it, with the reason.
    const [r1, r2] = await Promise.all([post(a, "/orders", { quoteId: q1.quoteId }), post(b, "/orders", { quoteId: q2.quoteId })]);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]);
    const orders = [r1.json(), r2.json()].sort((x, y) => x.total - y.total);
    expect(orders[0]).toMatchObject({ total: 500, quotedTotal: 500, repriced: false });
    expect(orders[0].trace.applied.map((x: { rule: string }) => x.rule)).toEqual(["WELCOME"]);
    expect(orders[1]).toMatchObject({ total: 1000, quotedTotal: 500, repriced: true });
    expect(orders[1].trace.rejected).toContainEqual({ rule: "WELCOME", reason: "customer_limit" });

    const { rows } = await pools[0].query("SELECT customer_id, rule_id FROM claims");
    expect(rows).toEqual([{ customer_id: "alice", rule_id: "WELCOME" }]);

    const q3 = await quote(cart, "alice");
    expect(q3.total).toBe(1000);
    expect(q3.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "customer_limit" });
    expect((await quote(cart, "bob")).total).toBe(500);
    const anon = await quote(cart);
    expect(anon.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "customer_required" });
  });

  it("gives a once-per-30-days offer to exactly one of 200 concurrent redemptions across two replicas", async () => {
    await publish([{ id: "WELCOME", type: "fixed_off", target: { skus: ["s1"] }, amount: 300, oncePerCustomerDays: 30 }]);
    const cart = { lines: [line("s1", 1000)] };
    const quotes = await Promise.all(Array.from({ length: 200 }, (_, i) => quote(cart, "frank", i % 2 ? a : b)));
    expect(quotes.every((q) => q.total === 700)).toBe(true); // nothing reserved at quote time

    const rs = await Promise.all(quotes.map((q, i) => post(i % 2 ? b : a, "/orders", { quoteId: q.quoteId })));
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    const orders = rs.map((r) => r.json());
    const redeemed = orders.filter((o) => o.trace.applied.some((x: { rule: string }) => x.rule === "WELCOME"));
    expect(redeemed).toHaveLength(1);
    expect(redeemed[0].total).toBe(700);
    const others = orders.filter((o) => o !== redeemed[0]);
    expect(others.every((o) => o.total === 1000 && o.repriced)).toBe(true);
    expect(others.every((o) => o.trace.rejected.some((x: { rule: string; reason: string }) => x.rule === "WELCOME" && x.reason === "customer_limit"))).toBe(true);
    const { rows } = await pools[0].query("SELECT COUNT(*)::int AS n FROM claims WHERE customer_id = 'frank'");
    expect(rows[0].n).toBe(1);
  });

  it("counts visits per calendar month from completed orders", async () => {
    await publish([{ id: "SECOND", type: "nth_visit", n: 2, percent: 10 }]);
    const cart = { lines: [line("s1", 1000)] };
    const q1 = await quote(cart, "carol");
    expect(q1.total).toBe(1000);
    expect((await post(a, "/orders", { quoteId: q1.quoteId })).statusCode).toBe(201);
    const q2 = await quote(cart, "carol");
    expect(q2.total).toBe(900);
    expect((await post(a, "/orders", { quoteId: q2.quoteId })).statusCode).toBe(201);
    await pools[0].query("UPDATE orders SET created_at = created_at - interval '40 days' WHERE customer_id = 'carol'");
    expect((await quote(cart, "carol")).total).toBe(1000); // last month's visits do not count
  });

  it("accepts a quote whose context changed when the total did not", async () => {
    await publish([{ id: "R1", type: "percent_off", target: { skus: ["s1"] }, percent: 10 }]);
    const cart = { lines: [line("s1", 1000)] };
    const q1 = await quote(cart, "dave");
    const q2 = await quote(cart, "dave");
    expect((await post(a, "/orders", { quoteId: q1.quoteId })).statusCode).toBe(201);
    const r = await post(b, "/orders", { quoteId: q2.quoteId }); // visit number moved 1 -> 2, no rule cares
    expect(r.statusCode).toBe(201);
    expect(r.json().total).toBe(900);
  });

  it("refunds returned lines at the price paid, once each", async () => {
    await publish([
      { id: "B", type: "bundle", items: [{ target: { skus: ["s1"] }, qty: 1 }, { target: { skus: ["s2"] }, qty: 1 }], price: 1200 },
      { id: "T", type: "spend_threshold", minSubtotal: 1000, amount: 100 },
    ]);
    const q = await quote({ lines: [line("s1", 1000), line("s2", 500), line("s3", 333)] });
    const order = (await post(a, "/orders", { quoteId: q.quoteId })).json();
    expect(order.total).toBe(q.total);

    const r1 = await post(b, `/orders/${order.orderId}/returns`, { lines: [0, 0] });
    expect(r1.statusCode).toBe(201);
    expect(r1.json().refund).toBe(order.lines[0].net);
    expect((await post(a, `/orders/${order.orderId}/returns`, { lines: [0, 2] })).json()).toEqual({ error: "line_already_returned", lines: [0] });
    expect((await post(a, `/orders/${order.orderId}/returns`, { lines: [3] })).statusCode).toBe(400);
    const r2 = await post(a, `/orders/${order.orderId}/returns`, { lines: [1, 2] });
    expect(r1.json().refund + r2.json().refund).toBe(order.total);
  });

  it("never refunds a line twice under concurrent returns", async () => {
    await publish([]);
    const q = await quote({ lines: [line("s1", 1000), line("s2", 500)] });
    const order = (await post(a, "/orders", { quoteId: q.quoteId })).json();
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => post(i % 2 ? a : b, `/orders/${order.orderId}/returns`, { lines: [1] })));
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 409)).toHaveLength(5);
  });
});
