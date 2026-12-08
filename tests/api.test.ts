import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app/src/app.js";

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

    const [r1, r2] = await Promise.all([post(a, "/orders", { quoteId: q1.quoteId }), post(b, "/orders", { quoteId: q2.quoteId })]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    const stale = [r1, r2].find((r) => r.statusCode === 409)!.json();
    expect(stale).toEqual({ error: "quote_stale", quotedTotal: 500, currentTotal: 1000 });

    const { rows } = await pools[0].query("SELECT customer_id, rule_id FROM claims");
    expect(rows).toEqual([{ customer_id: "alice", rule_id: "WELCOME" }]);

    const q3 = await quote(cart, "alice");
    expect(q3.total).toBe(1000);
    expect(q3.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "customer_limit" });
    expect((await quote(cart, "bob")).total).toBe(500);
    const anon = await quote(cart);
    expect(anon.trace.rejected).toContainEqual({ rule: "WELCOME", reason: "customer_required" });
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
