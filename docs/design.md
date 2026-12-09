# Design: Promotion and pricing engine (P3)

## 1. The hard parts, and how they are solved

**Best price is a search problem.** A line with quantity 3 is 3 units. Each unit takes at most one non-stackable promotion, and each exclusivity group at most one promotion. Stackable and order-level discounts are worked out last, on what is left. Greedy (biggest saving first) fails when a big promotion takes units smaller ones would use better: 8 of the 40 golden carts. The engine:

1. **Indexes** rules by sku and category at publish, so a cart only looks at rules for its items.
2. **Splits** the cart into parts that cannot affect each other, so work adds up instead of multiplying (only when it provably keeps the best price).
3. **Improves greedy:** ban one applied rule at a time, rerun greedy, keep any ban that lowers the total.
4. **Branch and bound:** explore other choices, skip branches that provably cannot win, never explore identical units twice. It stops after **200 steps (nodes), not a time limit**, so a cart gets the same answer on any machine; `trace.search.complete` says if the best price was proven. Ties go to higher-priority rules, then lower rule ids, then unit assignment. 10,000 random carts match a brute-force checker.

**Speed.** Pricing never waits on the database: rules are compiled once per version and customer facts are read first. It runs in 2 worker threads per replica. Every speed-up came from a CPU profile and changed no price (list in README): about 3 ms per 30-line cart, p95 22–29 ms at 200 quotes/s.

**Where a once-per-30-days offer is claimed.** Only at checkout, inside the order's transaction. A quote reserves nothing, so **an abandoned quote holds nothing back**; it expires after 15 minutes.

**Splitting a discount without losing a cent.** Each line gets its whole-cent share (by price after item discounts); leftover cents go to the biggest fractions, ties to the last line: 1,000 over three lines is 333, 333, 334. Lines always add up exactly; a return refunds what was paid (property-tested).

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

- The cart service sends sku, category and unit price (trusted); at most 100 lines and 200 units.
- A visit is a completed order; visit number = this month's orders (UTC) + 1.
- `oncePerCustomerDays: N`: one use in any N days, from checkout. Carts without a customer get no limited or Nth-visit offers.

## 4. Data model (`db/001_schema.sql`)

| Table | What it holds |
|---|---|
| `rule_sets(version, rules)` | Never changed; the highest version is live |
| `quotes` | Version, cart, customer facts, search limits, result, expiry: all a replay needs |
| `orders` | One per quote (`UNIQUE(quote_id)`); quoted total; `repriced` |
| `claims(customer_id, rule_id, order_id, expires_at)` | One row per limited offer used |
| `returns(order_id, line)` | Primary key stops a double refund |

## 5. Keeping data consistent

- **Versions.** Publishing adds the next version as one row (under a lock, so numbers never clash), so every replica sees the old version or the new one, never a mix. A quote stores its version, customer facts and search limits; checkout and replay reuse them, so a replay matches exactly.
- **Customer limits across replicas.** Checkout locks that customer in the database (`pg_advisory_xact_lock(2, hashtext(customer))`), so two branches go one at a time, and re-reads used offers under the lock. If they changed since the quote, the order is repriced without the offer, marked `repriced`, with `customer_limit` in the trace. The claim is written in the same transaction.
- **Retries and time.** One order per quote (`UNIQUE(quote_id)`), so a retried checkout returns the same order. All times come from the database clock.

## 6. What can fail, and what happens

| Failure | What happens |
|---|---|
| Search hits its step limit | Best price found (never worse than greedy); `search.complete: false` |
| Offer used elsewhere before checkout | Repriced without it, explained in the trace |
| Checkout retried, or replica killed mid-checkout | Transaction happens fully or not at all; a retry returns the same order (tested under load) |
| Pricing overloaded (256 queued) or a pricing thread crashes | `503` with `Retry-After`; a crashed thread fails only its request and is replaced |
| Invalid rules or cart; expired quote | `400` listing the problems, nothing stored; `410`, client re-quotes |
| Database restarts | `500` while down; replicas stay up and reconnect (tested by killing every connection). A crashed replica restarts by itself |

## 7. Left out on purpose

- A real admin UI: only `/dashboard`, an optional page over the API. The trace and replay already answer "why this price".
- Logins and publish permissions; rule start and end dates (publish a new version); partial-quantity returns.
- Giving an offer back on return (so buy, return, buy again cannot reuse it); idempotency keys on returns (a repeat gets `409`, never a double refund).
- **Risks that remain:** carts above about 40 units usually hit the step limit, so their price is the best found, not a proven minimum. 200 quotes/s needs about 3 cores of CPU: p95 holds with 4 free cores (30–41 ms), not with 3.
