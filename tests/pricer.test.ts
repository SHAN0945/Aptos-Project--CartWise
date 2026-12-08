import { afterEach, describe, expect, it } from "vitest";
import { catalogue, randomCart, realisticRules, rng } from "../harness/gen.js";
import { InlinePricer, PricerOverloaded, WorkerPricer } from "../app/src/pricing/pricer.js";

const r = rng(5);
const cat = catalogue(r, 200, 20);
const v1 = realisticRules(r, cat, 300, 20);
const v2 = realisticRules(r, cat, 300, 20).map((x, i) => (i % 7 === 0 ? { ...x, oncePerCustomerDays: 7 } : x));
const ctx = { customerId: "c", visitNumber: 2, claimedRuleIds: [] };

// Workers start through tsx here, which takes a second or more when the oracle test runs alongside.
describe("worker pricing pool", { timeout: 30_000 }, () => {
  let pool: WorkerPricer | null = null;
  afterEach(async () => {
    await pool?.close();
    pool = null;
  });

  it("returns exactly what inline pricing returns, across versions and workers", async () => {
    pool = new WorkerPricer({ size: 3 });
    const inline = new InlinePricer();
    const jobs = Array.from({ length: 120 }, (_, i) => ({ version: i % 2 ? 1 : 2, cart: randomCart(r, cat, 20, 3) }));
    const viaPool = await Promise.all(jobs.map((j) => pool!.price(j.version, j.version === 1 ? v1 : v2, j.cart, ctx, {})));
    for (let i = 0; i < jobs.length; i++) {
      const expected = await inline.price(jobs[i].version, jobs[i].version === 1 ? v1 : v2, jobs[i].cart, ctx, {});
      expect(viaPool[i]).toEqual(expected);
    }
  });

  it("refuses work beyond the queue bound instead of queueing without limit", async () => {
    pool = new WorkerPricer({ size: 1, maxQueue: 2 });
    const cart = randomCart(r, cat, 30, 3);
    const settled = await Promise.allSettled(Array.from({ length: 8 }, () => pool!.price(1, v1, cart, ctx, {})));
    const refused = settled.filter((s) => s.status === "rejected");
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(3); // one running + two queued
    expect(refused).toHaveLength(5);
    for (const s of refused) expect((s as PromiseRejectedResult).reason).toBeInstanceOf(PricerOverloaded);
  });

  it("fails only the in-flight job when a worker dies, then keeps serving", async () => {
    pool = new WorkerPricer({ size: 1 });
    const cart = randomCart(r, cat, 30, 3);
    await pool.price(1, v1, cart, ctx, {}); // version 1 is now loaded in that worker
    const doomed = pool.price(1, v1, cart, ctx, {});
    const queued = pool.price(1, v1, cart, ctx, {});
    await (pool as unknown as { slots: { worker: { terminate(): Promise<number> } }[] }).slots[0].worker.terminate();
    await expect(doomed).rejects.toThrow(/exited/);
    // The replacement worker starts empty, so it must be sent the rules again.
    expect((await queued).total).toBe((await new InlinePricer().price(1, v1, cart, ctx, {})).total);
    expect(pool.size).toBe(1);
  });

  it("reports an engine error for that job without killing the worker", async () => {
    pool = new WorkerPricer({ size: 1 });
    await expect(pool.price(1, [{ id: "bad", type: "nope" }], { lines: [] }, ctx, {})).rejects.toThrow();
    const cart = randomCart(r, cat, 5, 1);
    expect((await pool.price(1, v1, cart, ctx, {})).version).toBe(1);
  });
});
