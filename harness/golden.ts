/**
 * Golden pack: 40 hand-built carts with hand-computed expected totals (worked in each comment).
 * Eight are adversarial for greedy ("greedyWrong"). tests/golden.test.ts checks every case against
 * the engine, against the brute-force oracle, and checks greedy really fails the eight.
 * harness/verify.ts runs the same pack through the live API.
 * Prices are minor units: 2000 = $20.00.
 */
import type { Cart, PricingContext } from "../app/src/engine/types.js";

export interface GoldenCase {
  id: string;
  name: string;
  rules: unknown[];
  cart: Cart;
  ctx?: PricingContext;
  expected: {
    total: number;
    /** Rule ids that must appear in trace.applied (exactly this set when given). */
    applied?: string[];
    /** Expected per-line orderDiscount, when the case is about the spread. */
    orderSplit?: number[];
  };
  greedyWrong?: boolean;
}

const L = (sku: string, category: string, unitPrice: number, qty = 1) => ({ sku, category, unitPrice, qty });
const skus = (...s: string[]) => ({ skus: s });
const cats = (...c: string[]) => ({ categories: c });
const pct = (id: string, target: object, percent: number, extra: object = {}) => ({ id, type: "percent_off", target, percent, ...extra });
const off = (id: string, target: object, amount: number, extra: object = {}) => ({ id, type: "fixed_off", target, amount, ...extra });
const bxgy = (id: string, buy: object, buyQty: number, get: object, getQty: number, extra: object = {}) => ({
  id, type: "buy_x_get_y", buy: { target: buy, qty: buyQty }, get: { target: get, qty: getQty }, ...extra,
});
const bundle = (id: string, items: [object, number][], price: number, extra: object = {}) => ({
  id, type: "bundle", items: items.map(([target, qty]) => ({ target, qty })), price, ...extra,
});
const spend = (id: string, minSubtotal: number, d: { percent?: number; amount?: number }, extra: object = {}) => ({
  id, type: "spend_threshold", minSubtotal, ...d, ...extra,
});
const visit = (id: string, n: number, d: { percent?: number; amount?: number }, extra: object = {}) => ({ id, type: "nth_visit", n, ...d, ...extra });

const member = { customerId: "cust-1", visitNumber: 2, claimedRuleIds: [] as string[] };

export const goldenCarts: GoldenCase[] = [
  // ---------- each rule type on its own ----------
  { id: "G01", name: "percent off one item", rules: [pct("A", skus("shirt"), 10)], cart: { lines: [L("shirt", "tops", 2000)] },
    expected: { total: 1800, applied: ["A"] } }, // 2000 - 200
  { id: "G02", name: "fixed off one item", rules: [off("A", skus("shirt"), 300)], cart: { lines: [L("shirt", "tops", 2000)] },
    expected: { total: 1700, applied: ["A"] } },
  { id: "G03", name: "fixed off larger than the price stops at zero", rules: [off("A", skus("sock"), 300)], cart: { lines: [L("sock", "acc", 200)] },
    expected: { total: 0, applied: ["A"] } },
  { id: "G04", name: "percent off a category", rules: [pct("A", cats("tops"), 20)],
    cart: { lines: [L("shirt", "tops", 2000), L("tee", "tops", 1000), L("cap", "hats", 1000)] },
    expected: { total: 3400, applied: ["A"] } }, // tops 3000 - 600, cap 1000
  { id: "G05", name: "percent rounds half up per unit", rules: [pct("A", skus("mug"), 10)], cart: { lines: [L("mug", "home", 1005)] },
    expected: { total: 904 } }, // 10% of 1005 = 100.5 -> 101
  { id: "G06", name: "buy 2 get 1, cheapest unit free", rules: [bxgy("A", cats("tops"), 2, cats("tops"), 1)],
    cart: { lines: [L("shirt", "tops", 2000), L("tee", "tops", 1000), L("tank", "tops", 500)] },
    expected: { total: 3000, applied: ["A"] } }, // 3500 - 500
  { id: "G07", name: "buy 1 get 1 applies twice on four units", rules: [bxgy("A", skus("shirt"), 1, skus("shirt"), 1)],
    cart: { lines: [L("shirt", "tops", 2000, 4)] }, expected: { total: 4000 } },
  { id: "G08", name: "buy 1 get 1 picks the more valuable get unit", rules: [bxgy("A", skus("shirt"), 1, skus("cap", "beanie"), 1)],
    cart: { lines: [L("shirt", "tops", 2000), L("cap", "hats", 1000), L("beanie", "hats", 600)] },
    expected: { total: 2600 } }, // cap free: 3600 - 1000
  { id: "G09", name: "buy 2 get 1 with too few units does nothing", rules: [bxgy("A", skus("shirt"), 2, skus("shirt"), 1)],
    cart: { lines: [L("shirt", "tops", 2000, 2)] }, expected: { total: 4000, applied: [] } },
  { id: "G10", name: "bundle price", rules: [bundle("A", [[skus("burger"), 1], [skus("fries"), 1]], 1000)],
    cart: { lines: [L("burger", "mains", 800), L("fries", "sides", 400), L("drink", "drinks", 300)] },
    expected: { total: 1300, applied: ["A"] } }, // 1000 + 300
  { id: "G11", name: "bundle with a quantity of 2", rules: [bundle("A", [[skus("tee"), 2], [skus("cap"), 1]], 2000)],
    cart: { lines: [L("tee", "tops", 1000, 2), L("cap", "hats", 1000)] }, expected: { total: 2000 } },
  { id: "G12", name: "bundle limited to one application", rules: [bundle("A", [[skus("burger"), 1], [skus("fries"), 1]], 1000, { maxApplications: 1 })],
    cart: { lines: [L("burger", "mains", 800, 2), L("fries", "sides", 400, 2)] }, expected: { total: 2200 } }, // 1000 + 800 + 400
  { id: "G13", name: "spend threshold met, fixed amount", rules: [spend("A", 5000, { amount: 500 })], cart: { lines: [L("coat", "outer", 6000)] },
    expected: { total: 5500, applied: ["A"] } },
  { id: "G14", name: "spend threshold not met", rules: [spend("A", 5000, { amount: 500 })], cart: { lines: [L("coat", "outer", 4000)] },
    expected: { total: 4000, applied: [] } },
  { id: "G15", name: "spend threshold, percent", rules: [spend("A", 5000, { percent: 10 })], cart: { lines: [L("coat", "outer", 10000)] },
    expected: { total: 9000 } },
  { id: "G16", name: "nth visit matches", rules: [visit("A", 3, { percent: 10 })], cart: { lines: [L("shirt", "tops", 2000)] },
    ctx: { ...member, visitNumber: 3 }, expected: { total: 1800, applied: ["A"] } },
  { id: "G17", name: "nth visit on another visit", rules: [visit("A", 3, { percent: 10 })], cart: { lines: [L("shirt", "tops", 2000)] },
    ctx: member, expected: { total: 2000, applied: [] } },

  // ---------- customer limits ----------
  { id: "G18", name: "once per 30 days, not yet used", rules: [pct("W", skus("shirt"), 50, { oncePerCustomerDays: 30 })],
    cart: { lines: [L("shirt", "tops", 1000)] }, ctx: member, expected: { total: 500, applied: ["W"] } },
  { id: "G19", name: "once per 30 days, already used", rules: [pct("W", skus("shirt"), 50, { oncePerCustomerDays: 30 })],
    cart: { lines: [L("shirt", "tops", 1000)] }, ctx: { ...member, claimedRuleIds: ["W"] }, expected: { total: 1000, applied: [] } },
  { id: "G20", name: "once per 30 days needs a known customer", rules: [pct("W", skus("shirt"), 50, { oncePerCustomerDays: 30 })],
    cart: { lines: [L("shirt", "tops", 1000)] }, expected: { total: 1000, applied: [] } },
  { id: "G21", name: "used limited offer falls back to the next best in its group",
    rules: [pct("W", skus("shirt"), 50, { oncePerCustomerDays: 30, group: "g" }), pct("V", skus("shirt"), 20, { group: "g" })],
    cart: { lines: [L("shirt", "tops", 1000)] }, ctx: { ...member, claimedRuleIds: ["W"] }, expected: { total: 800, applied: ["V"] } },

  // ---------- exclusivity, stacking, tie-breaks ----------
  { id: "G22", name: "exclusivity group: better of two", rules: [pct("P", skus("shirt"), 10, { group: "g" }), pct("Q", skus("shirt"), 15, { group: "g" })],
    cart: { lines: [L("shirt", "tops", 2000)] }, expected: { total: 1700, applied: ["Q"] } },
  { id: "G23", name: "exclusivity group spans the whole cart", rules: [pct("P", skus("shirt"), 50, { group: "g" }), pct("Q", skus("cap"), 50, { group: "g" })],
    cart: { lines: [L("shirt", "tops", 2000), L("cap", "hats", 1000)] }, expected: { total: 2000, applied: ["P"] } }, // P: 1000+1000; Q: 2000+500
  { id: "G24", name: "sku rule beats a weaker category rule on the same unit", rules: [pct("C", cats("tops"), 10), off("S", skus("shirt"), 300)],
    cart: { lines: [L("shirt", "tops", 2000)] }, expected: { total: 1700, applied: ["S"] } },
  { id: "G25", name: "stackable applies on top, on the discounted price", rules: [pct("A", skus("shirt"), 10), pct("S", skus("shirt"), 5, { stackable: true })],
    cart: { lines: [L("shirt", "tops", 2000)] }, expected: { total: 1710, applied: ["A", "S"] } }, // 1800, then 5% of 1800 = 90
  { id: "G26", name: "stackable and threshold both value the post-promotion cart",
    rules: [pct("S", skus("coat"), 10, { stackable: true }), spend("T", 5000, { amount: 1000 })],
    cart: { lines: [L("coat", "outer", 5000)] }, expected: { total: 3500, applied: ["S", "T"] } }, // base 5000: T 1000, S 500
  { id: "G27", name: "two ungrouped order rules both apply", rules: [spend("T", 5000, { amount: 500 }), visit("V", 1, { percent: 10 })],
    cart: { lines: [L("coat", "outer", 6000)] }, ctx: { ...member, visitNumber: 1 }, expected: { total: 4900 } }, // 500 + 600
  { id: "G28", name: "grouped order rules: only the better one", rules: [spend("A", 0, { amount: 500 }, { group: "o" }), spend("B", 0, { percent: 10 }, { group: "o" })],
    cart: { lines: [L("coat", "outer", 8000)] }, expected: { total: 7200, applied: ["B"] } },
  { id: "G29", name: "equal savings: higher priority wins", rules: [pct("A", skus("shirt"), 10, { priority: 1 }), off("B", skus("shirt"), 200, { priority: 5 })],
    cart: { lines: [L("shirt", "tops", 2000)] }, expected: { total: 1800, applied: ["B"] } },
  { id: "G30", name: "equal savings and priority: lower rule id wins", rules: [off("R2", skus("shirt"), 200), off("R1", skus("shirt"), 200)],
    cart: { lines: [L("shirt", "tops", 2000)] }, expected: { total: 1800, applied: ["R1"] } },

  // ---------- money: exact spread ----------
  { id: "G31", name: "1000 spread over three equal lines is 333/333/334", rules: [spend("T", 0, { amount: 1000 })],
    cart: { lines: [L("a", "x", 1000), L("b", "x", 1000), L("c", "x", 1000)] }, expected: { total: 2000, orderSplit: [333, 333, 334] } },
  { id: "G32", name: "spread follows line value after item discounts", rules: [pct("A", skus("a"), 50), spend("T", 0, { amount: 300 })],
    cart: { lines: [L("a", "x", 2000), L("b", "x", 1000)] }, expected: { total: 1700, orderSplit: [150, 150] } }, // nets 1000/1000

  // ---------- greedy is wrong (8) ----------
  { id: "G33", name: "brief example: buy 2 shirts get a cap free vs 40% off shirts", greedyWrong: true,
    rules: [bxgy("X", skus("shirt"), 2, skus("cap"), 1), pct("Y", skus("shirt"), 40)],
    cart: { lines: [L("shirt", "tops", 2000, 2), L("cap", "hats", 1000)] },
    expected: { total: 3400, applied: ["Y"] } }, // greedy takes X (1000) -> 4000; Y on both shirts saves 1600
  { id: "G34", name: "bundle takes units two single rules use better", greedyWrong: true,
    rules: [bundle("B", [[skus("shirt"), 1], [skus("cap"), 1]], 2000), pct("Y", skus("shirt"), 40), pct("Z", skus("cap"), 50)],
    cart: { lines: [L("shirt", "tops", 2000, 2), L("cap", "hats", 1000)] },
    expected: { total: 2900, applied: ["Y", "Z"] } }, // greedy: B 1000 + Y 800 = 1800 -> 3200; Y+Y+Z = 2100 -> 2900
  { id: "G35", name: "buy-get blocks two medium single discounts", greedyWrong: true,
    rules: [bxgy("X", skus("shirt"), 1, skus("tee"), 1), pct("A", skus("shirt"), 35), pct("B", skus("tee"), 70)],
    cart: { lines: [L("shirt", "tops", 2000), L("tee", "tops", 1000)] },
    expected: { total: 1600, applied: ["A", "B"] } }, // greedy: X 1000 -> 2000; A 700 + B 700 -> 1600
  { id: "G36", name: "first rule taken claims the exclusivity group", greedyWrong: true,
    rules: [pct("P", skus("shirt"), 50, { group: "g" }), pct("Q", skus("cap"), 30, { group: "g" })],
    cart: { lines: [L("shirt", "tops", 2000), L("cap", "hats", 1000, 4)] },
    expected: { total: 4800, applied: ["Q"] } }, // greedy: P 1000 -> 5000; Q 4 x 300 -> 4800
  { id: "G37", name: "item discount drops the cart below a spend threshold", greedyWrong: true,
    rules: [pct("A", skus("shirt"), 20), spend("T", 5000, { amount: 1500 })],
    cart: { lines: [L("shirt", "tops", 3000), L("pants", "bottoms", 2500)] },
    expected: { total: 4000, applied: ["T"] } }, // greedy: A 600 -> base 4900, T lost -> 4900; skip A -> 5500 - 1500
  { id: "G38", name: "multi-buy bundle vs a per-unit discount", greedyWrong: true,
    rules: [bundle("B", [[skus("cap"), 3]], 2200), off("K", skus("cap"), 300)],
    cart: { lines: [L("cap", "hats", 1000, 3)] },
    expected: { total: 2100, applied: ["K"] } }, // greedy: B saves 800 -> 2200; K x 3 saves 900 -> 2100
  { id: "G39", name: "grouped bundle locks out a better percent rule", greedyWrong: true,
    rules: [bundle("R2", [[skus("shirt"), 1], [skus("cap"), 1]], 2000, { group: "g" }), pct("R1", skus("shirt"), 40, { group: "g" })],
    cart: { lines: [L("shirt", "tops", 2000, 2), L("cap", "hats", 1000)] },
    expected: { total: 3400, applied: ["R1"] } }, // greedy: R2 1000 owns g -> 4000; R1 on both shirts -> 3400
  { id: "G40", name: "item discount loses a percent threshold worth more", greedyWrong: true,
    rules: [pct("A", skus("coat"), 10), spend("T", 10000, { percent: 10 })],
    cart: { lines: [L("coat", "outer", 6000), L("boots", "shoes", 4500)] },
    expected: { total: 9450, applied: ["T"] } }, // greedy: A 600 -> 9900 < 10000; skip A -> 10500 - 1050
];
