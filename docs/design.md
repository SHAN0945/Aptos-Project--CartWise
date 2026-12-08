# Design: Promotion & Pricing Engine

## 1. The hard core

Given a cart and a set of promotion rules, find the lowest valid total and say exactly why.

Each unit (a line with qty 3 is 3 units) can be used by at most one non-stackable unit-level rule: a percent or fixed discount, one application of a buy-x-get-y, or one application of a bundle. Rules in the same exclusivity group cannot both apply. Stackable discounts and order-level rules (spend thresholds, nth visit) are valued afterwards, on the subtotal that is left once unit-level rules have applied. Choosing which units go to which rule is a set-packing problem. Greedy (biggest saving first) is wrong on adversarial carts: a big bundle can take a unit that two smaller rules would have used for more.

The engine (`app/src/engine`) solves it in three stages:

1. **Greedy plus local search.** Greedy, then repeatedly ban one applied rule and rerun greedy, keeping any ban that lowers the total. Each pass is linear, and passes are capped at 40.
2. **Branch and bound** from that starting answer, over units in a fixed order, with:
   - an upper bound that accounts for exclusivity groups;
   - symmetry breaking between identical units;
   - dominance, which fixes uncontested units in advance.

   When it finishes, the answer is proven optimal.
3. **Budget in nodes, not milliseconds.** The same input always gives the same output, on any machine and under any load. The trace's `search.complete` says whether optimality was proven.

Ties are broken by a total order: lower total, then higher-priority rules, then lower rule ids, then the exact assignment. The result therefore never depends on search order.

**Correctness evidence.** `tests/oracle.test.ts` prices 10,000 random small carts with adversarial rule mixes and compares each total to a naive brute-force oracle (`harness/oracle.ts`), which shares rule semantics but not search. Every total must match exactly.

**Budget choice.** Measured with `harness/budget.ts` (500 rules, 60 carts per size, compared against a 200k-node reference). At the default of 500 nodes, 30-line carts take p95 ~37 ms and match the reference on every cart. Across all sizes, two of 240 carts missed a saving (75 and 190 minor units). At 20,000 nodes, 30-line p95 was ~1.5 s and found nothing extra.

**Money.** Integer minor units only. Order-level discounts are spread across lines by largest remainder, so line amounts always sum to the order total exactly. A refund is the net paid for the returned lines.

## 2. Assumptions

- The caller (a cart service) supplies sku, category and unit price. The engine trusts them; it does not own a catalogue.
- "Visit" means a completed order. The visit number is the customer's orders this calendar month (UTC) plus one.
- `oncePerCustomerDays: N` means a customer may redeem the rule at most once in any N-day window, counted from checkout time.
- Anonymous customers never get customer-limited or nth-visit rules (`customer_required`, `visit_unknown`).
- A cart is at most 100 lines and 200 units. Units, not lines, drive search cost.

## 3. Components

| Component | Responsibility |
|---|---|
| `engine/` | Pure function `priceCart(ruleSet, cart, ctx) -> result + trace`. No I/O. |
| `pricing/` | A worker-thread pool that runs the engine off the event loop. Each worker compiles a rule-set version once, and its rules are sent to it only the first time. One job per worker; a bounded queue. |
| `store/store.ts` | Postgres: publishes rule sets, stores quotes, checks out, handles returns. Caches each version's rules. |
| `api/routes.ts` | HTTP and request validation (zod). |
| nginx | Round-robin across two stateless replicas. |

API:

| Method and path | Purpose |
|---|---|
| `POST /rule-sets` | Validate and publish the next version (201) |
| `GET /rule-sets/current`, `GET /rule-sets/:version` | Read a version |
| `POST /quotes` `{customerId?, cart}` | Price at the current version; store a quote that holds for 15 minutes |
| `GET /quotes/:id` | Read a quote |
| `POST /orders` `{quoteId}` | Check out: 201 created, or 200 for a repeat of the same quote |
| `GET /orders/:id` | Read an order |
| `GET /metrics` | This replica's pricing counters: jobs, engine time, time including queueing, refusals |
| `POST /orders/:id/returns` `{lines}` | Refund whole lines at the net paid |

## 4. Data model

See `db/001_schema.sql`.

- `rule_sets(version, rules)`: immutable, so a compiled version can be cached forever.
- `quotes`: the cart, the customer context it was priced with, the result and the expiry.
- `orders`: `UNIQUE(quote_id)`.
- `claims(customer_id, rule_id, order_id, expires_at)`: one row per limited rule redeemed.
- `returns(order_id, line)`: primary key on `(order_id, line)`.

## 5. Consistency model

- **Rule-set versions.** A quote is priced at the version that was current when it was made, and checkout honours that version until the quote expires, even if newer versions have been published. Publishing takes an advisory lock, so concurrent publishes get distinct, consecutive versions.
- **Once-per-customer and visit counts across replicas.** Checkout runs in one transaction under a per-customer advisory lock (`pg_advisory_xact_lock(2, hashtext(customer))`), so checkouts for one customer are serialised whichever replica serves them. Under the lock it re-reads the customer's live claims and visit number. If they differ from the quote's, it reprices at the quote's version:
  - same total: the order goes through, with the repriced breakdown;
  - different total: `409 quote_stale` with both totals. The price never changes silently.

  Claims are inserted in the same transaction as the order.
- **Idempotent checkout.** Repeating a checkout for the same quote returns the same order. `UNIQUE(quote_id)` with `ON CONFLICT DO NOTHING` covers anonymous quotes, which take no lock.
- **Returns.** Taken under `SELECT ... FOR UPDATE` on the order; the primary key on `(order_id, line)` blocks double refunds.
- **Time.** Every timestamp and expiry uses the database's `now()`, so clock skew between replicas cannot change an outcome.

Verified by `tests/api.test.ts`, with two in-process apps on separate pools standing in for the two replicas:
- concurrent once-per-customer checkouts give exactly one 201 and one 409;
- 10 concurrent checkouts of one quote create one order;
- 6 concurrent returns of one line give one refund;
- 8 concurrent publishes get versions 1 to 8.

Also verified end to end by `harness/load.ts` through nginx: 2,000 journeys at concurrency 32 with every invariant holding.

## 6. Failure modes and handling

| Failure | Behaviour |
|---|---|
| Cart too large for the search budget | Best answer found within the budget (never worse than greedy); `search.complete: false` in the trace |
| Customer context changed between quote and checkout | Reprice; `409 quote_stale` if the total moved |
| Quote expired | `410 quote_expired`; the client re-quotes |
| Checkout retried after a timeout | Same order returned (200) |
| Replica dies mid-checkout | Transaction rolls back; the retry goes to the other replica and is idempotent |
| No rule set published | `503 no_rule_set_published` |
| Invalid rules or cart | `400 invalid_request` with zod issues; nothing is stored |
| Database unavailable | 500, and `/health` fails so the load balancer can see it |
| Pricing queue full (more than 256 waiting per replica) | `503 overloaded` with `Retry-After: 1`, instead of unbounded latency |
| Pricing worker crashes | Only its in-flight job fails (500); a fresh worker replaces it and is sent the rules again |
| Replica killed under load | Verified with `harness/load.ts`: only requests in flight on that replica fail (502). nginx skips it for 2 s and retries refused connections on the other replica. Clients retry checkouts safely; one checkout committed just before the kill, and its retry returned the same order. All invariants held. |

## 6a. Capacity

Measured with `harness/load.ts` on one 12-core machine that runs everything: both replicas, Postgres, nginx and the load generator. Results:

- **The thread hand-off costs about 1 ms.** At low concurrency the engine takes 12–13 ms per quote, and about 1 ms more with the hand-off included.
- **Workers raise throughput but hit the machine's limit.** At concurrency 32, two replicas went from 56–62 journeys/s inline to 112 with 4 workers each.

| Workers per replica | Journeys/s | Quote p95 |
|---|---|---|
| 0 (inline) | 56–62 | 514 ms |
| 2 | 86 | 505 ms |
| 3 | 105 | 300 ms |
| 4 | 112 | 267 ms |
| 5 | about 100 | 300 ms |

Beyond 4 workers, per-job engine time rises (13 ms idle against 37–53 ms under load) because every process shares the same cores. On separate hosts, throughput should grow with the number of replica cores. That has not been measured here.

## 7. Deliberately left out

- Authentication and authorisation, including who may publish rules.
- Rule scheduling (start and end dates). Publish a new version instead.
- Partial-quantity returns: returns are whole lines only.
- Giving a once-per-customer claim back on return. Claims are kept so that buy, return and buy again cannot reuse the promotion.
- Idempotency keys on returns. A retried return after a lost response gets `409 line_already_returned`. That is safe (never a double refund), but the client then has to read the order to learn the refund.
