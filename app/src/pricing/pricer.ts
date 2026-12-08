import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { priceCart, type PriceOptions, type PriceResult } from "../engine/price.js";
import { compileRuleSet, type CompiledRuleSet } from "../engine/rules.js";
import type { Cart, PricingContext } from "../engine/types.js";

/**
 * Prices a cart at a rule-set version. `rules` is that version's raw JSON; versions are
 * immutable, so implementations may compile once and cache by version.
 */
export interface Pricer {
  price(version: number, rules: unknown, cart: Cart, ctx: PricingContext): Promise<PriceResult>;
  close(): Promise<void>;
}

/** Thrown when the pricing queue is full: the caller should shed the request (503), not wait. */
export class PricerOverloaded extends Error {
  constructor() {
    super("pricing queue full");
  }
}

/** Prices on the calling thread. Simple, and right for tests and single-core hosts. */
export class InlinePricer implements Pricer {
  private readonly compiled = new Map<number, CompiledRuleSet>();
  constructor(private readonly opts: PriceOptions = {}) {}

  async price(version: number, rules: unknown, cart: Cart, ctx: PricingContext): Promise<PriceResult> {
    let cs = this.compiled.get(version);
    if (!cs) this.compiled.set(version, (cs = compileRuleSet(version, rules)));
    return priceCart(cs, cart, ctx, this.opts);
  }

  async close(): Promise<void> {}
}

export interface PoolOptions {
  size?: number;
  /** Jobs allowed to wait for a worker before new ones are refused with PricerOverloaded. */
  maxQueue?: number;
  price?: PriceOptions;
}

interface Job {
  id: number;
  version: number;
  rules: unknown;
  cart: Cart;
  ctx: PricingContext;
  resolve: (r: PriceResult) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: Worker;
  loaded: Set<number>; // versions this worker has compiled
  job: Job | null;
}

/**
 * A fixed pool of worker threads, one job per worker at a time (pricing is synchronous CPU work).
 * The main thread stays free for I/O, so database round trips and health checks are not stuck
 * behind a long search. Rules travel to a worker once per version, not with every request.
 */
export class WorkerPricer implements Pricer {
  private readonly slots: Slot[] = [];
  private readonly queue: Job[] = [];
  private readonly maxQueue: number;
  private nextId = 1;
  private closed = false;

  constructor(private readonly opts: PoolOptions = {}) {
    const size = opts.size ?? Math.max(1, availableParallelism() - 1);
    this.maxQueue = opts.maxQueue ?? 256;
    for (let i = 0; i < size; i++) this.slots.push(this.spawn());
  }

  get size(): number {
    return this.slots.length;
  }

  price(version: number, rules: unknown, cart: Cart, ctx: PricingContext): Promise<PriceResult> {
    if (this.closed) return Promise.reject(new Error("pricer closed"));
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, version, rules, cart, ctx, resolve, reject };
      const idle = this.slots.find((s) => !s.job);
      if (idle) this.run(idle, job);
      else if (this.queue.length >= this.maxQueue) reject(new PricerOverloaded());
      else this.queue.push(job);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const j of this.queue.splice(0)) j.reject(new Error("pricer closed"));
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
  }

  private spawn(): Slot {
    // In dev and tests the sources are TypeScript run through tsx; in production, compiled JS.
    const ts = import.meta.url.endsWith(".ts");
    const worker = new Worker(new URL(`./worker.${ts ? "ts" : "js"}`, import.meta.url), {
      workerData: { price: this.opts.price ?? {} },
      execArgv: ts ? ["--import", "tsx"] : [],
    });
    const slot: Slot = { worker, loaded: new Set(), job: null };
    worker.on("message", (m: { id: number; result?: PriceResult; error?: string }) => {
      const job = slot.job;
      if (!job || job.id !== m.id) return;
      slot.job = null;
      if (m.error !== undefined) job.reject(new Error(m.error));
      else {
        slot.loaded.add(job.version);
        job.resolve(m.result!);
      }
      this.drain(slot);
    });
    // A crashed worker fails only its own job; a fresh one takes its place.
    worker.on("error", (e: Error) => this.replace(slot, e));
    worker.on("exit", (code) => {
      if (!this.closed && code !== 0) this.replace(slot, new Error(`pricing worker exited with code ${code}`));
    });
    return slot;
  }

  private replace(slot: Slot, err: Error): void {
    const i = this.slots.indexOf(slot);
    if (i < 0 || this.closed) return;
    slot.job?.reject(err);
    slot.job = null;
    void slot.worker.terminate();
    const fresh = this.spawn();
    this.slots[i] = fresh;
    this.drain(fresh);
  }

  private drain(slot: Slot): void {
    const next = this.queue.shift();
    if (next) this.run(slot, next);
  }

  private run(slot: Slot, job: Job): void {
    slot.job = job;
    slot.worker.postMessage({
      id: job.id,
      version: job.version,
      rules: slot.loaded.has(job.version) ? undefined : job.rules,
      cart: job.cart,
      ctx: job.ctx,
    });
  }
}

export function createPricer(workers: number, opts: PoolOptions = {}): Pricer {
  return workers > 0 ? new WorkerPricer({ ...opts, size: workers }) : new InlinePricer(opts.price);
}
