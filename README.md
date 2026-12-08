# Promotion & Pricing Engine (P3)

Prices carts against versioned promotion rules, picking the lowest valid total with a deterministic trace.

## Run

Prerequisite: Docker Desktop running.

```
docker compose up --build
curl http://localhost:8088/health
```

This starts Postgres, two app replicas (`app1`, `app2`) and an nginx load balancer on port 8088.

## Layout

| Path | Contents |
|---|---|
| `app/src/engine` | Pure pricing engine: rule compilation, search, spread, trace |
| `app/src/api` | HTTP routes |
| `app/src/store` | Postgres access: rule-set versions, quotes, redemptions |
| `harness/` | Data generator, golden carts, brute-force oracle, load and invariant scripts |
| `tests/` | Automated tests |
| `docs/design.md` | Design document |

## Known limits

_To be written._

## With another week

_To be written._
