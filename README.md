# Promotion and pricing engine (P3)

Prices carts against versioned promotion rules. It finds the lowest valid total, returns a trace of the rules applied and rejected (with reasons), and enforces once-per-30-days customer limits across two replicas. Design and reasoning: [docs/design.md](docs/design.md).

## Run

Prerequisites: Docker Desktop running; Node 24+ for the tests and harness.

```
docker compose up --build        # Postgres, two app replicas, nginx on :8088
npm ci                           # only for tests and harness
npm run verify                   # checks every Definition of Done item against the running stack
```

Try it by hand (all amounts are integer minor units, 2000 = $20.00):

```
curl -X POST localhost:8088/rule-sets -H 'content-type: application/json' \
  -d '{"rules":[{"id":"Y","type":"percent_off","target":{"skus":["shirt"]},"percent":40},
                {"id":"X","type":"buy_x_get_y","buy":{"target":{"skus":["shirt"]},"qty":2},"get":{"target":{"skus":["cap"]},"qty":1}}]}'
curl -X POST localhost:8088/quotes -H 'content-type: application/json' \
  -d '{"customerId":"alice","cart":{"lines":[{"sku":"shirt","category":"tops","unitPrice":2000,"qty":2},{"sku":"cap","category":"hats","unitPrice":1000,"qty":1}]}}'
# -> total 3400 (greedy would give 4000); trace: Y applied to shirt#1, shirt#2; X rejected: worse_total
curl localhost:8088/quotes/<quoteId>/replay      # reprices under the quote's own version: "matches": true
curl -X POST localhost:8088/orders -H 'content-type: application/json' -d '{"quoteId":"<quoteId>"}'
```

## API

| Method and path | Purpose |
|---|---|
| `POST /rule-sets` `{rules}` | Validate and publish the next version (atomic) |
| `GET /rule-sets/current`, `GET /rule-sets/{version}` | Read a version |
| `POST /quotes` `{customerId?, cart}` | Price at the live version; read-only apart from storing the quote (valid 15 min) |
| `GET /quotes/{id}` | Read a quote |
| `GET /quotes/{id}/replay` | Reprice under the quote's version, context and budgets; `matches` says it reproduced exactly |
| `POST /orders` `{quoteId}` | Check out: 201, or 200 with the same order on a retry. `repriced` if an offer was used elsewhere first |
| `GET /orders/{id}` | Read an order |
| `POST /orders/{id}/returns` `{lines}` | Refund whole lines at the net paid |
| `POST /simulations` `{rules, from?, to?}` | What orders in a window (default: last 7 days) would have cost under a draft rule set |
| `GET /health`, `GET /metrics` | Liveness; per-replica pricing counters |

## Tests and harness

| Command | What it shows |
|---|---|
| `npm test` | Engine: 10,000 random carts vs a brute-force oracle, 40 golden carts, split vs whole search, property-based spread tests. Postgres tests are skipped |
| `npm run test:db` | Everything, plus API tests on real Postgres with two in-process replicas: 200-way redemption race, concurrent checkouts, returns, publishes, replay, simulation. Starts a throwaway Postgres on port 55432 |
| `npm run verify -- [--rps 200] [--seconds 30] [--chaos]` | Against `docker compose up`: golden pack via the API, 1,000 identical quotes, 200 concurrent redemptions, mid-load publish + 200 replays, exact line sums, p95 at the target rate; `--chaos` kills and restarts a replica during a load run |
| `npx tsx harness/rate.ts [rps] [seconds]` | Fixed-rate quote load (30-line carts, 500 rules) with a publish half-way |
| `npx tsx harness/load.ts [journeys] [concurrency]` | Quote, checkout, retry and return journeys, with an invariant checker |
| `npx tsx harness/bench.ts`, `harness/budget.ts` | In-process engine latency; missed savings vs search budget |

Last `npm run verify -- --chaos` on the development laptop: every correctness check passed (40/40 golden carts, 1 distinct result over 1,000 quotes, exactly 1 of 200 racing redemptions got the offer, 200/200 replays matched across a mid-load publish, invariants held with a replica killed mid-load). The p95 check did not pass; see below.

## Layout

| Path | Contents |
|---|---|
| `app/src/engine` | Pure engine: rule compilation and index, cart split, search, spread, trace |
| `app/src/pricing` | Worker-thread pool running the engine off the event loop |
| `app/src/store` | Postgres: versions, quotes, checkout, claims, returns, simulation |
| `app/src/api` | HTTP routes and validation |
| `harness/` | Generator, golden pack, oracle, load, rate and invariant scripts, `verify` |
| `tests/` | Automated tests |
| `db/` | Schema |

## Known limits

- **p95 under 50 ms at 200 requests/s is not met on one laptop.** Everything shares 12 logical cores: two replicas, Postgres, nginx and the load generator. Measured with `harness/rate.ts` (30-line carts of about 60 units, 500 rules): p95 about 50–90 ms at 60 requests/s (it varies run to run on a shared laptop), 125 ms at 100/s; at 150/s and above the CPU saturates and requests queue. The engine itself takes p50 8.5 ms, p95 21 ms per cart when the machine is idle. Under load the same work takes about 30 ms, because the CPU is shared; Docker Desktop's port forwarding adds about 5 ms per request. Profile and fix so far: re-matching stackable rules at every search leaf took two-thirds of CPU time; precomputing it per cart halved engine time. Every correctness invariant held at every rate tried.
- **Where a quote's time goes.** `POST /quotes` returns a `Server-Timing` header (`read`, `price`, `write`). Measured one quote at a time on the stack (30-line cart, 500 rules, 250 quotes): read 1.4 / 2.5 ms, price 10.6 / 28.4 ms, write 2.6 / 3.9 ms (p50 / p95). The client saw 26.9 / 46.0 ms, so about 12 ms per request is outside the server stages: Docker Desktop port forwarding, nginx and serialising an 11.5 KB response with its trace. Pricing is the stage to cut; the next fix is in "Next steps".
- **Optimality is proven only when the search finishes.** Small and medium carts finish (all golden carts, all oracle carts). On carts above about 40 units the 500-node budget usually runs out, and the price is the best found: never worse than greedy plus local search. `trace.search.complete` says which.
- Returns are whole lines only; once-per-30-days claims are not released on return.
- No authentication, and no rule start or end dates.

## With another week

- Run replicas, Postgres and the load generator on separate hosts and re-measure; then size workers per core.
- Make the search bound incremental and evaluate leaves without allocating, the next hot spots in the profile. A tighter bound would also let more large carts finish, proving the optimum.
- Cache quotes by (version, cart, customer context) for repeated identical carts.
- Rule start and end dates, partial-quantity returns, idempotency keys on returns.
