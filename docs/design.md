# Design: Promotion and pricing engine (P3)

## 1. The hard core, and the answers

**Best price is a combinatorial search.** Each unit (qty 3 = 3 units) can be used by one non-stackable rule: a percent or fixed discount, or one application of a buy-x-get-y or bundle. One rule per exclusivity group. Stackables and order rules (spend threshold, nth visit) are valued afterwards, on what is left. Picking units for rules is set packing. Greedy is wrong whenever a big saving takes units that smaller rules would use better (8 of the 40 golden carts). The engine:

1. **Indexes** rules by sku and category when a version is published, so a cart only touches rules that mention it.
2. **Splits** the cart into parts that cannot affect each other (`engine/parts.ts`): units linked by a multi-unit rule or a shared group. Search cost becomes the sum over parts, not the product. The split is used only when it provably keeps the optimum; a 600-cart test compares it with the full search.
3. **Greedy, then local search:** ban one applied rule at a time and rerun greedy, keeping any ban that lowers the total. Never worse than greedy.
4. **Branch and bound** from that answer, with a group-aware upper bound, symmetry breaking for identical units, and dominance for uncontested units. Stops after a **node budget** (200), not a time limit, so the same input always gives the same answer on any machine. `trace.search.complete` says whether the optimum was proven.

Ties: lower total, then higher-priority rules, then lower rule ids, then the exact unit assignment. **Evidence:** 10,000 random adversarial carts match a brute-force oracle exactly; 40 golden carts are checked against the engine, the oracle and greedy.

**Latency.** Pricing never touches the database: rules are compiled once per version, and the customer facts it needs (visit number, used offers) are read before pricing starts. It runs in worker threads, so the event loop only does I/O. At 200 quotes/s the limit was total CPU, so the fixes came from CPU profiles: match stackable rules once per cart, not at every leaf; compare tie-break keys in place instead of building them at every tying leaf; sort leaf rules once per cart; in local search, build a solution only when a greedy rerun beats the current best; a node budget of 200 (500 would find 0.1 points more savings for 1.4x the CPU); and two pricing threads per replica, since more only fought Postgres for cores. Each engine fix was checked to leave every price and trace unchanged. Result: about 3 ms (p50) per 30-line cart, and p95 22–29 ms at 200 quotes/s end to end (README).

**Where a once-per-30-days claim is reserved.** Only at checkout, inside the order's transaction. Quoting is read-only and reserves nothing, so an **abandoned quote holds nothing back** and simply expires after 15 minutes.

**Spreading a discount without losing a cent.** Largest remainder over line nets after item discounts, with ties to the last line: 1,000 over three equal lines is 333/333/334. Lines always sum exactly to the discount, and a partial return refunds the net paid (property-tested).

## 2. Components

```
 client ──> nginx :8088 ──┬──> app1 ─┐   each app (Node):
  (round robin; a failed  └──> app2 ─┤     api/      Fastify routes, zod validation, /dashboard
   replica is skipped 2 s)            │     store/    rule sets, quotes, orders (checkout, claims,
                                      │               returns), simulation; one transaction helper
                                      │     pricing/  worker-thread pool (2), bounded queue
                                      │       └─ engine/  pure: index, split, search, spread, trace
                                      └──> Postgres: rule_sets, quotes, orders, claims, returns
 harness/ (separate): generator, golden pack, brute-force oracle, load + invariant checker, verify
```

## 3. Assumptions

- The caller (cart service) supplies sku, category and unit price; the engine trusts them.
- A visit is a completed order; the visit number is this calendar month's orders (UTC) plus one.
- `oncePerCustomerDays: N`: at most one redemption in any N days, counted from checkout. Anonymous carts never get limited or nth-visit rules.
- At most 100 lines and 200 units per cart.

## 4. Data model (`db/001_schema.sql`)

| Table | Key points |
|---|---|
| `rule_sets(version, rules)` | Immutable; the highest version is live |
| `quotes` | Version, cart, customer context, search budgets, result, total, expiry: everything a replay needs |
| `orders` | `UNIQUE(quote_id)`; `quoted_total`, `repriced` |
| `claims(customer_id, rule_id, order_id, expires_at)` | One row per limited rule redeemed |
| `returns(order_id, line)` | Primary key blocks a second refund of a line |

## 5. Consistency model

- **Versions.** Publishing inserts the next version under an advisory lock: one atomic row, so every replica sees the old version or the new one, never a mix. A quote records its version and is priced entirely with it. Checkout and `GET /quotes/{id}/replay` use that version, its stored customer context and search budgets, so a replay matches field for field.
- **Customer limits across replicas.** Checkout takes a per-customer advisory lock (`pg_advisory_xact_lock(2, hashtext(customer))`), so two branches checking out one customer are serialised. Under the lock it re-reads used offers and visit count. If they changed since the quote, the cart is repriced at the quote's version: the order goes through without the offer, `repriced: true` with the quoted total alongside, and the trace says why (`customer_limit`). The claim row is written in the same transaction.
- **Idempotency.** One order per quote (`UNIQUE(quote_id)`): retrying a checkout returns the same order (200).
- **Time.** All timestamps use the database clock, so replica clock skew changes nothing.

## 6. Failure modes

| Failure | Handling |
|---|---|
| Search budget runs out | Best found so far (never worse than greedy); `search.complete: false` |
| Offer used elsewhere between quote and checkout | Repriced without it, explained in the trace |
| Checkout retried, or replica killed mid-checkout | Transaction rolls back or commits once; retry returns the same order. Tested by killing a replica under load: invariants held |
| Quote expired | `410`; client re-quotes |
| Pricing queue full (> 256 per replica) | `503 overloaded` + `Retry-After`, not unbounded latency |
| Pricing worker crashes | Only its job fails; it is replaced and sent the rules again |
| Invalid rules or cart | `400` with the problems listed; nothing stored |
| Database restarts or goes down | Requests fail with `500` while it is down and `/health` fails. Replicas stay up: lost connections are dropped from the pool and reopened on the next query (a restart under load once crashed both replicas, until this was fixed; now tested by killing every connection). A replica that does crash restarts by itself |

## 7. Deliberately left out

- A real admin UI. There is only `/dashboard`, one optional page over the public API for trying it by hand. The brief is an engine behind an API; the trace answers "why this price", and replay answers "why that price three months ago".
- Authentication, and who may publish rules.
- Rule start and end dates (publish a new version instead); partial-quantity returns.
- Releasing a claim on return: kept, so buy, return, buy again cannot reuse an offer.
- Idempotency keys on returns: a retried return gets `409 line_already_returned` (never a double refund).
- **Risk that remains:** on carts above about 40 units the search seldom finishes, so the price is the best found, not a proven optimum; and latency headroom depends on CPU: 200 quotes/s needs about 3 cores' worth of CPU, so p95 holds with 4 cores (30–41 ms) but not with 3, or on a laptop throttled by heat. Production would size replicas for peak load.
