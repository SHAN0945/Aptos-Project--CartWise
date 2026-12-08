import { z } from "zod";

// ---------- JSON rule schema (what marketing publishes) ----------

const minor = z.number().int().nonnegative();
const percent = z.number().int().min(1).max(100);
const count = z.number().int().positive();
const targetSchema = z.object({
  skus: z.array(z.string()).default([]),
  categories: z.array(z.string()).default([]),
});
const common = {
  id: z.string().min(1),
  priority: z.number().int().default(0),
  group: z.string().min(1).optional(),
  oncePerCustomerDays: count.optional(),
};
const orderDiscount = { percent: percent.optional(), amount: minor.optional() };

export const ruleSchema = z.discriminatedUnion("type", [
  z.object({ ...common, type: z.literal("percent_off"), target: targetSchema, percent, stackable: z.boolean().default(false) }),
  z.object({ ...common, type: z.literal("fixed_off"), target: targetSchema, amount: minor, stackable: z.boolean().default(false) }),
  z.object({
    ...common,
    type: z.literal("buy_x_get_y"),
    buy: z.object({ target: targetSchema, qty: count }),
    get: z.object({ target: targetSchema, qty: count }),
    maxApplications: count.optional(),
  }),
  z.object({
    ...common,
    type: z.literal("bundle"),
    items: z.array(z.object({ target: targetSchema, qty: count })).min(1),
    price: minor,
    maxApplications: count.optional(),
  }),
  z.object({ ...common, type: z.literal("spend_threshold"), minSubtotal: minor, ...orderDiscount }),
  z.object({ ...common, type: z.literal("nth_visit"), n: count, ...orderDiscount }),
]);

export type Rule = z.infer<typeof ruleSchema>;
type RawTarget = z.infer<typeof targetSchema>;

function rawTargets(r: Rule): RawTarget[] {
  switch (r.type) {
    case "percent_off":
    case "fixed_off":
      return [r.target];
    case "buy_x_get_y":
      return [r.buy.target, r.get.target];
    case "bundle":
      return r.items.map((i) => i.target);
    default:
      return [];
  }
}

export const ruleSetSchema = z.array(ruleSchema).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  rules.forEach((r, i) => {
    if (seen.has(r.id)) ctx.addIssue({ code: "custom", path: [i, "id"], message: `duplicate rule id ${r.id}` });
    seen.add(r.id);
    if ((r.type === "spend_threshold" || r.type === "nth_visit") && (r.percent === undefined) === (r.amount === undefined)) {
      ctx.addIssue({ code: "custom", path: [i], message: "order rule needs exactly one of percent or amount" });
    }
    for (const t of rawTargets(r)) {
      if (t.skus.length + t.categories.length === 0) {
        ctx.addIssue({ code: "custom", path: [i], message: "target needs at least one sku or category" });
      }
    }
  });
});

// ---------- Compiled form (what the engine evaluates) ----------

export interface Target {
  skus: ReadonlySet<string>;
  categories: ReadonlySet<string>;
}

interface Base {
  id: string;
  ord: number; // position in id order within its rule set: comparing ords compares ids
  priority: number;
  group?: string;
  limitDays?: number;
}
/** percent_off / fixed_off: saving computed per unit. */
export interface SingleRule extends Base {
  kind: "single";
  target: Target;
  percent?: number;
  amount?: number;
  stackable: boolean;
}
export interface BxgyRule extends Base {
  kind: "bxgy";
  buy: Target;
  buyQty: number;
  get: Target;
  getQty: number;
  max: number;
}
export interface BundleRule extends Base {
  kind: "bundle";
  items: { target: Target; qty: number }[];
  price: number;
  max: number;
}
/** spend_threshold and nth_visit: discounts on the order, not on units. */
export interface OrderRule extends Base {
  kind: "order";
  minSubtotal: number;
  visit?: number;
  percent?: number;
  amount?: number;
}
export type MultiRule = BxgyRule | BundleRule;
export type CompiledRule = SingleRule | MultiRule | OrderRule;

export interface CompiledRuleSet {
  version: number;
  rules: readonly CompiledRule[];
  bySku: ReadonlyMap<string, CompiledRule[]>;
  byCategory: ReadonlyMap<string, CompiledRule[]>;
  orderRules: readonly OrderRule[];
}

const toTarget = (t: RawTarget): Target => ({ skus: new Set(t.skus), categories: new Set(t.categories) });

function compileRule(r: Rule): CompiledRule {
  const base: Base = { id: r.id, ord: -1, priority: r.priority, group: r.group, limitDays: r.oncePerCustomerDays };
  switch (r.type) {
    case "percent_off":
      return { ...base, kind: "single", target: toTarget(r.target), percent: r.percent, stackable: r.stackable };
    case "fixed_off":
      return { ...base, kind: "single", target: toTarget(r.target), amount: r.amount, stackable: r.stackable };
    case "buy_x_get_y":
      return {
        ...base,
        kind: "bxgy",
        buy: toTarget(r.buy.target),
        buyQty: r.buy.qty,
        get: toTarget(r.get.target),
        getQty: r.get.qty,
        max: r.maxApplications ?? Infinity,
      };
    case "bundle":
      return {
        ...base,
        kind: "bundle",
        items: r.items.map((i) => ({ target: toTarget(i.target), qty: i.qty })),
        price: r.price,
        max: r.maxApplications ?? Infinity,
      };
    case "spend_threshold":
      return { ...base, kind: "order", minSubtotal: r.minSubtotal, percent: r.percent, amount: r.amount };
    case "nth_visit":
      return { ...base, kind: "order", minSubtotal: 0, visit: r.n, percent: r.percent, amount: r.amount };
  }
}

/**
 * Compile once at publish time. The sku/category index means a cart only
 * touches rules that mention something in it, not all 500.
 */
export function compileRuleSet(version: number, input: unknown): CompiledRuleSet {
  const rules = ruleSetSchema.parse(input).map(compileRule).sort((a, b) => (a.id < b.id ? -1 : 1));
  rules.forEach((r, i) => (r.ord = i));
  const bySku = new Map<string, CompiledRule[]>();
  const byCategory = new Map<string, CompiledRule[]>();
  const orderRules: OrderRule[] = [];
  const add = (m: Map<string, CompiledRule[]>, key: string, r: CompiledRule) => {
    const list = m.get(key);
    if (list) {
      if (list[list.length - 1] !== r) list.push(r);
    } else m.set(key, [r]);
  };
  for (const r of rules) {
    if (r.kind === "order") {
      orderRules.push(r);
      continue;
    }
    for (const t of targetsOf(r)) {
      t.skus.forEach((s) => add(bySku, s, r));
      t.categories.forEach((c) => add(byCategory, c, r));
    }
  }
  return { version, rules, bySku, byCategory, orderRules };
}

export function targetsOf(r: SingleRule | MultiRule): Target[] {
  if (r.kind === "single") return [r.target];
  if (r.kind === "bxgy") return [r.buy, r.get];
  return r.items.map((i) => i.target);
}
