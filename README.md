# Promotion & Pricing Engine (P3)

Prices carts against versioned promotion rules, picking the lowest valid total with a deterministic trace.

## Run

Prerequisite: Docker Desktop running.

```
docker compose up --build
curl http://localhost:8088/health
```

This starts Postgres, two app replicas (`app1`, `app2`) and an nginx load balancer on port 8088.

Try it:

```
curl -X POST localhost:8088/rule-sets -H 'content-type: application/json'   -d '{"rules":[{"id":"TEN","type":"percent_off","target":{"skus":["shirt"]},"percent":10}]}'
curl -X POST localhost:8088/quotes -H 'content-type: application/json'   -d '{"customerId":"alice","cart":{"lines":[{"sku":"shirt","category":"tops","unitPrice":2000,"qty":2}]}}'
curl -X POST localhost:8088/orders -H 'content-type: application/json' -d '{"quoteId":"<quoteId from above>"}'
```

All amounts are integer minor units (cents). The API is listed in `docs/design.md` section 3.

## Test

| Command | What it runs |
|---|---|
| `npm test` | Engine tests and the 10,000-cart brute-force oracle; Postgres tests are skipped |
| `npm run test:db` | Everything, including API tests against a throwaway Postgres container it starts on port 55432 |
| `npx tsx harness/bench.ts` | In-process engine latency: 30-line carts, 500 rules |
| `npx tsx harness/budget.ts` | Missed savings vs latency for each search budget |
| `npx tsx harness/load.ts [journeys] [concurrency]` | Load and invariant run through nginx against `docker compose up`; prints per-replica pricing time from `/metrics` |

## Layout

| Path | Contents |
|---|---|
| `app/src/engine` | Pure pricing engine: rule compilation, search, spread, trace |
| `app/src/api` | HTTP routes |
| `app/src/pricing` | Worker-thread pool that runs the engine off the event loop |
| `app/src/store` | Postgres access: rule-set versions, quotes, redemptions |
| `harness/` | Data generator, brute-force oracle, benchmarks, load and invariant scripts |
| `tests/` | Automated tests |
| `docs/design.md` | Design document |

## Known limits

- **Optimality is proven only when the search finishes.** Small carts finish. On most 30-line carts the 500-node budget runs out, and the answer is the best found: greedy plus local search, then improved by the search. `trace.search.complete` reports which.
- **Throughput is CPU-bound.** Pricing runs in worker threads (`PRICING_WORKERS`, default 4 per replica in compose), at 12–13 ms per quote on an idle machine. On one 12-core host that also runs Postgres and the load generator, two replicas reached about 112 journeys/s (quote + checkout) with quote p95 267 ms. See `docs/design.md` section 6a.
- Returns are whole lines only, and once-per-customer claims are not given back on return.
- No authentication, and no rule start or end dates.

## With another week

- Measure capacity with replicas on separate hosts; one shared machine is the limit now.
- Profile branch and bound: nodes on large carts cost about 0.03 ms each, and an incremental bound would cut that.
- Rule scheduling (valid from / to) and partial-quantity returns.
- A quote cache keyed by (version, cart, customer context) for repeated identical carts.
