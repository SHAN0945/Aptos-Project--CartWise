import { availableParallelism } from "node:os";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { priceCart, type PriceOptions, type PriceResult } from "../engine/price.js";
import { compileRuleSet, type CompiledRuleSet } from "../engine/rules.js";
import type { Cart, PricingContext } from "../engine/types.js";

/**
 * Prices a cart at a rule-set version. `rules` is that version's raw JSON; versions are
 * immutable, so implementations may compile once and cache by version. `opts` (search budgets)
 * travel with each job, because a quote records them and its replay must use the same ones.
 */
export interface Pricer {
  price(version: number, rules: unknown, cart: Cart, ctx: PricingContext, opts: PriceOptions): Promise<PriceResult>;
  stats(): PricerStats;
  close(): Promise<void>;
}

/** Counters since start. engineMs is time inside the engine; wallMs adds queueing and thread hand-off. */
export interface PricerStats {
  mode: "inline" | "workers";
  workers: number;
  jobs: number;
  engineMs: number;
  wallMs: number;
  queued: number;
  refused: number;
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

  private jobs = 0;
  private ms = 0;

  async price(version: number, rules: unknown, cart: Cart, ctx: PricingContext, opts: PriceOptions): Promise<PriceResult> {
    const t = performance.now();
    let cs = this.compiled.get(version);
    if (!cs) this.compiled.set(version, (cs = compileRuleSet(version, rules)));
    const out = priceCart(cs, cart, ctx, opts);
    this.jobs++;
    this.ms += performance.now() - t;
    return out;
  }

  stats(): PricerStats {
    return { mode: "inline", workers: 0, jobs: this.jobs, engineMs: Math.round(this.ms), wallMs: Math.round(this.ms), queued: 0, refused: 0 };
  }

  async close(): Promise<void> {}
}

export interface PoolOptions {
  size?: number;
  /** Jobs allowed to wait for a worker before new ones are refused with PricerOverloaded. */
  maxQueue?: number;
}

interface Job {
  id: number;
  version: number;
  rules: unknown;
  cart: Cart;
  ctx: PricingContext;
  opts: PriceOptions;
  start: number;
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
  private jobs = 0;
  private engineMs = 0;
  private wallMs = 0;
  private refused = 0;

  constructor(private readonly opts: PoolOptions = {}) {
    const size = opts.size ?? Math.max(1, availableParallelism() - 1);
    this.maxQueue = opts.maxQueue ?? 256;
    for (let i = 0; i < size; i++) this.slots.push(this.spawn());
  }

  get size(): number {
    return this.slots.length;
  }

  price(version: number, rules: unknown, cart: Cart, ctx: PricingContext, opts: PriceOptions): Promise<PriceResult> {
    if (this.closed) return Promise.reject(new Error("pricer closed"));
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, version, rules, cart, ctx, opts, start: performance.now(), resolve, reject };
      const idle = this.slots.find((s) => !s.job);
      if (idle) this.run(idle, job);
      else if (this.queue.length >= this.maxQueue) {
        this.refused++;
        reject(new PricerOverloaded());
      } else this.queue.push(job);
    });
  }

  stats(): PricerStats {
    return {
      mode: "workers",
      workers: this.slots.length,
      jobs: this.jobs,
      engineMs: Math.round(this.engineMs),
      wallMs: Math.round(this.wallMs),
      queued: this.queue.length,
      refused: this.refused,
    };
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
      execArgv: ts ? ["--import", "tsx"] : [],
    });
    const slot: Slot = { worker, loaded: new Set(), job: null };
    worker.on("message", (m: { id: number; result?: PriceResult; error?: string; ms: number }) => {
      const job = slot.job;
      if (!job || job.id !== m.id) return;
      slot.job = null;
      if (m.error !== undefined) job.reject(new Error(m.error));
      else {
        slot.loaded.add(job.version);
        this.jobs++;
        this.engineMs += m.ms;
        this.wallMs += performance.now() - job.start;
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
      opts: job.opts,
    });
  }
}

export function createPricer(workers: number, opts: PoolOptions = {}): Pricer {
  return workers > 0 ? new WorkerPricer({ ...opts, size: workers }) : new InlinePricer();
}
