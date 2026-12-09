# Promotion and pricing engine (P3)

Prices carts against versioned promotion rules. It finds the lowest valid total, returns a trace of the rules applied and rejected (with reasons), and enforces once-per-30-days customer limits across two replicas. Design and reasoning: [docs/design.md](docs/design.md) (also as [docs/design.pdf](docs/design.pdf)).

## Run

Prerequisites: Docker running, with at least 4 CPU cores and about 2 GB of memory available to it (Docker Desktop's default is all cores); Node 22+ for the tests and harness (checked on 22 and 24). Without Node, the checks can run in a container on the stack's network:
`docker run --rm --network p3-pricing_default -v "${PWD}:/w" -v /w/node_modules -w /w node:22-alpine sh -c "npm ci && npx tsx harness/verify.ts --base http://lb:80"` (works in bash and PowerShell)

```
docker compose up --build        # Postgres, two app replicas, nginx on :8088 (leave it running)
# in a second terminal:
npm ci                           # only for tests and harness
npm run verify                   # checks every Definition of Done item against the running stack
```

`npm run verify -- --chaos` also kills and restarts a replica during load. `docker compose down -v` stops everything and resets the database. If only the p95 check misses on the very first run after install (antivirus scanning new files, Docker still settling), run `npm run verify` again; see Known limits for how to tell a busy host from a slow engine.

Try it by hand (all amounts are integer minor units, 2000 = $20.00). These are bash commands; on Windows, run them in Git Bash or WSL, since PowerShell treats `curl` and the quoting differently, or use the dashboard below:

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

Or open http://localhost:8088/dashboard: an optional page over the same API to publish rules, quote a cart and see its trace, replay, check out and run a simulation. Nothing else depends on it.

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
| `GET /dashboard` | Optional page over the endpoints above |

## Tests and harness

| Command | What it shows |
|---|---|
| `npm test` | Engine: 10,000 random carts vs a brute-force oracle, 40 golden carts, split vs whole search, property-based spread tests, and metamorphic tests (7 changes with a known effect on the best price, such as splitting a line, renaming rules or removing one, over 5,000 carts each). Postgres tests are skipped |
| `npm run test:db` | Everything, plus API tests on real Postgres with two in-process replicas: 200-way redemption race, concurrent checkouts, returns, publishes, replay, simulation. Starts a throwaway Postgres on port 55432 and removes it afterwards |
| `npm run verify -- [--rps 200] [--seconds 30] [--chaos]` | Against `docker compose up`: golden pack via the API, 1,000 identical quotes, 200 concurrent redemptions, mid-load publish + 200 replays, exact line sums, p95 at the target rate; `--chaos` kills and restarts a replica during a load run |
| `npm run blind -- [--seed N]` | The engine on data nothing was tuned on: fresh random seeds each run (printed, replayable), shipping defaults. 3,000 small carts against the brute-force oracle, 400 large carts (1–60 lines, 50–800 rules) checked for exact line sums, never worse than greedy, identical repeat pricing, and the same total with cart lines shuffled. `SEED=n npx tsx harness/rate.ts` does the same for the load test |
| `npx tsx harness/rate.ts [rps] [seconds]` | Fixed-rate quote load (30-line carts, 500 rules) with a publish half-way |
| `npx tsx harness/load.ts [journeys] [concurrency]` | Quote, checkout, retry and return journeys, with an invariant checker |
| `npx tsx harness/bench.ts`, `harness/budget.ts` | In-process engine latency; missed savings vs search budget |

Last `npm run verify -- --chaos`, run as a reviewer would: the zip unzipped into a new folder, plain `docker compose up`, on the development laptop (12 logical cores, everything on one machine): 7/7 checks passed. 40/40 golden carts, 1 distinct result over 1,000 quotes, exactly 1 of 200 racing redemptions got the offer, 200/200 replays matched across a mid-load publish, line sums exact on every quote, invariants held with a replica killed mid-load, and **p95 24.0 ms at 200 quotes/s** (p50 14.7, p99 30.9; 30-line carts, 500 rules, 6,000 quotes in 30 s). Output: [docs/verify-run.png](docs/verify-run.png). Other runs of the same build gave p95 21.6, 22.0 and 22.5 ms; back-to-back runs while the laptop was busy went up to 48 ms and twice missed the target, which is the busy-host case under Known limits. Blind runs on unseen seeds: `npm run blind` passed on 4 seeds (18,000 oracle-checked carts, 2,200 large carts); the load test on 3 unseen seeds gave p95 33.5, 26.6 and 29.2 ms at 200/s with every invariant held. Postgres restarted during a 200/s run: about 50 requests got a 500 while it was down, both replicas stayed up and reconnected, replays matched and every invariant held.

## Layout

| Path | Contents |
|---|---|
| `app/src/engine` | Pure engine: rule compilation and index, cart split, search, spread, trace |
| `app/src/pricing` | Worker-thread pool running the engine off the event loop |
| `app/src/store` | Postgres, one file per area: `rule-sets`, `quotes` (create, replay), `orders` (checkout, claims, returns), `simulation`, `customers`; `db` holds the transaction helper and lock spaces |
| `app/src/api` | HTTP routes and validation; `dashboard.ts`, the optional page |
| `harness/` | Generator, golden pack, oracle, load, rate and invariant scripts, `verify` |
| `tests/` | Automated tests |
| `db/` | Schema |

## Known limits

- **Latency headroom depends on the machine.** p95 at `harness/rate.ts` (30-line carts, 500 rules, after a 3 s unmeasured warm-up), on the development laptop (12 logical cores, everything on one machine): 22–24 ms at 200/s; on a cool machine, 36 ms at 250/s and 67 ms at 300/s. To see what a weaker reviewer machine gets, every container was pinned to fewer cores (`cpuset`): with 4 cores, p95 was 30–41 ms at 200/s; with 3 cores, about 400 ms, because the stack needs about 3 cores' worth of CPU at that rate and requests queue. After an hour of continuous load the laptop throttled its CPU to about 65% of base clock, and p95 at 200/s rose to 80–220 ms with every correctness check still passing. So the p95 check needs about 4 free cores at normal clock speed; pricing CPU per quote is the limit, not a lock or a slow query. `POST /quotes` returns a `Server-Timing` header (`read`, `price`, `write`); at 200/s they were p50/p95 1.5/2.7, 6.8/12.2 and 3.1/5.0 ms. The rest of the client's time is nginx, Docker Desktop's port forwarding and the 11 KB response with its trace.
- **The p95 check needs a host with free memory.** On the development laptop with under 1.5 GB of RAM free, Windows paged the Docker VM (up to 18,000 pages/s) and the same build swung from p95 30 ms to over 1 s between runs, while every correctness check still passed. `harness/rate.ts` prints server-side stage times that tell the two apart: if `read` (one indexed query, normally about 3 ms) is slow as well as `price`, the host is starved, not the engine. Close memory-heavy applications, or give Docker more memory, before measuring.
- **How the target was reached: profile, fix, measure.** At 200/s the bottleneck was total CPU, not one slow step: pricing needed more cores than the machine had, so requests queued (p95 1.4 s). Each fix below came from a CPU profile of the engine (`node --cpu-prof` over `harness/bench.ts`), and each was checked to leave every price, rule and trace unchanged by hashing the output of 500 carts before and after.
  1. Stackable rules were re-matched against every unit at every search leaf (two-thirds of CPU). Matched once per cart instead.
  2. Leaves that tie the best total (about 80% of them) built a full tie-break key with strings and copies (39% of CPU). Now compared in place against the incumbent's key, read off lists the search keeps up to date; the full key is built only for a new best.
  3. Leaf evaluation sorted the picked rules and kept values in maps (20%). Rules are now sorted once per cart, values kept in arrays.
  4. Node budget 500 → 200: 2.5x less search CPU at the time (1.4x after fixes 6 and 7) for 0.1 points of savings on 30-line carts (table in `app/src/engine/price.ts`, from `harness/budget.ts`).
  5. Two pricing threads per replica instead of four. More threads mostly fought Postgres and Docker's networking for the same cores: p95 at 200/s went from 31–43 ms to 24 ms, and at 300/s from 141 ms to 67 ms (measurements in `docker-compose.yml`).
  6. Local search reran greedy up to 40 times and built a full solution (tie-break key, signature, copies) for every run, though almost all runs lose. Each run now checks against the current best first and builds a solution only when it wins. Search leaves are likewise ranked without their per-unit amounts, which only a new best needs. Together: engine p50 3.4–3.6 → 3.0–3.3 ms on `harness/bench.ts`.
  7. Smaller: nginx reuses upstream connections; quote JSON is stored with lz4 rather than pglz compression.
  Engine time per 30-line cart went from p50 8.5 ms / mean 12 ms to p50 about 3 ms.
- **Optimality is proven only when the search finishes.** Small and medium carts finish (all golden carts, all oracle carts). On carts above about 40 units the 200-node budget usually runs out, and the price is the best found: never worse than greedy plus local search. `trace.search.complete` says which.
- Returns are whole lines only; once-per-30-days claims are not released on return.
- No authentication, and no rule start or end dates.

## With another week

- Run replicas, Postgres and the load generator on separate hosts and re-measure; then size workers per core.
- A tighter, incremental search bound: it would let more large carts finish within the node budget, proving the optimum, and cut CPU per quote further. It would also let a truncated search report how far its price can be from the optimum; with today's bound that figure is too loose to be useful (tried: about the size of the whole discount). Leaf evaluation is still the largest item in the profile (about a quarter of engine time).
- Cache quotes by (version, cart, customer context) for repeated identical carts.
- Rule start and end dates, partial-quantity returns, idempotency keys on returns.
