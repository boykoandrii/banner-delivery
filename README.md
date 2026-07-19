# Banner Delivery Service

A promo-banner API built to serve ~5000 req/s while touching PostgreSQL roughly
once per cache TTL.

The full design rationale — layer choices, invalidation ordering, consistency
model, failure behaviour — is in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## Quickstart

```bash
docker compose up --build
curl -s localhost:7400/api/banners | jq
```

That is the whole setup: Postgres (schema + seed data applied automatically),
Redis, and the service.

### Local development

```bash
docker compose up -d postgres redis   # dependencies only
cp .env.example .env
npm install
npm run dev
```

### Tests and checks

```bash
npm test           # 60 tests, no live Postgres or Redis required
npm run test:cov   # with coverage
npm run check      # typecheck + eslint + prettier + tests
```

Every test runs against in-memory fakes, so the suite is fast and deterministic.

---

## API

### `GET /api/banners`

Public, unauthenticated. Returns active banners ordered by
`priority DESC, created_at DESC`.

```bash
curl 'localhost:7400/api/banners?limit=3'
```

| Parameter | Type           | Notes                                                                 |
| --------- | -------------- | --------------------------------------------------------------------- |
| `limit`   | integer, 1–100 | Optional. Applied **after** the cache, never as part of the cache key |

Unknown parameters (`utm_source`, `fbclid`, …) are ignored rather than rejected —
400-ing a player's banner strip over an analytics tag would be absurd. An
invalid `limit` is a client bug and does return `400`.

```json
{
  "data": [
    {
      "id": "…",
      "title": "Welcome Bonus 100%",
      "imageUrl": "https://cdn.example.com/welcome.png",
      "targetUrl": "https://example.com/promo/welcome",
      "priority": 100,
      "startDate": null,
      "endDate": null,
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ],
  "meta": { "count": 1 }
}
```

Response carries `Cache-Control: public, max-age=60, stale-while-revalidate=300`.

### `POST /admin/banners/:id/touch`

JWT Bearer, role `marketing_manager`. A deliberately minimal stand-in for the
CMS write path — it exists to exercise the real invalidation sequence
(commit → DEL → publish) rather than only describing it.

```bash
TOKEN=$(node -e "console.log(require('jsonwebtoken').sign(
  {sub:'demo', roles:['marketing_manager']},
  'dev-only-secret-change-me'))")

curl -X POST localhost:7400/admin/banners/<uuid>/touch \
  -H "Authorization: Bearer $TOKEN"
```

### Operational

| Endpoint       | Purpose                                                                                 |
| -------------- | --------------------------------------------------------------------------------------- |
| `GET /health`  | Liveness. Touches no dependency — a Redis outage must never get a healthy pod restarted |
| `GET /ready`   | Readiness. Postgres is required; Redis is reported but not fatal                        |
| `GET /metrics` | Prometheus exposition                                                                   |

---

## Verified behaviour

Measured against the running `docker compose` stack, not asserted from the
design. Reproduce with the commands below.

### Cache effectiveness — 3000 requests, 60 concurrent

```
banner_db_queries_total                             1
banner_cache_operations_total{layer="l1",result="hit"}   2979
banner_cache_operations_total{layer="l1",result="miss"}    21
banner_cache_operations_total{layer="l2",result="miss"}     1
banner_collapsed_requests_total                            20
```

3000 requests produced **one** database query. Of the 21 L1 misses, 20
collapsed onto the single in-flight load — request collapsing doing exactly
what it exists for.

```bash
seq 1 3000 | xargs -P 60 -I{} curl -s -o /dev/null localhost:7400/api/banners
curl -s localhost:7400/metrics | grep -E '^banner_(db|cache|collapsed)'
```

### Fail-open — Redis stopped mid-traffic

```bash
docker compose stop redis
for i in $(seq 1 40); do curl -s -o /dev/null -w '%{http_code} ' localhost:7400/api/banners; sleep 0.6; done
```

All 40 requests returned `200`, served from Postgres and L1. The circuit
breaker tripped after 5 failures and stopped issuing Redis commands
(`banner_circuit_breaker_state{name="redis"} 2`).

Restarting Redis walks the state machine back:

```
OPEN → HALF_OPEN → OPEN → HALF_OPEN → CLOSED
```

The second `OPEN` is the designed path where the probe fires while Redis is
still down and immediately re-opens rather than spending another five requests
rediscovering the outage.

### Invalidation

```bash
curl -s localhost:7400/metrics | grep '^banner_db_queries_total'   # 1
curl -X POST localhost:7400/admin/banners/<uuid>/touch -H "Authorization: Bearer $TOKEN"
curl -s localhost:7400/api/banners > /dev/null
curl -s localhost:7400/metrics | grep '^banner_db_queries_total'   # 2
```

The write forces the next read back to the source of truth.

### Ports

Nothing here binds a default port. Anyone reviewing this already has a Postgres
and a Redis running, and a test project that squats on 5432 or 6379 is a
nuisance to everything else on the machine.

| Service  | Host port | Container port |
| -------- | --------- | -------------- |
| App      | **7400**  | 7400           |
| Postgres | **7432**  | 5432           |
| Redis    | **7379**  | 6379           |

The 74xx block echoes the familiar numbers (`7432` ≈ 5432, `7379` ≈ 6379)
without colliding with them. Service-to-service addresses inside the compose
network still use the standard ports — nothing competes for them there.

Override if even these are taken:

```bash
APP_HOST_PORT=17400 POSTGRES_HOST_PORT=17432 REDIS_HOST_PORT=17379 docker compose up --build
```

---

## Note on the task statement: MongoDB vs PostgreSQL

The task description mentions MongoDB, but the DDL supplied with it is
unambiguously PostgreSQL — `UUID`, `gen_random_uuid()`, `TIMESTAMP`,
`CREATE TABLE`. These cannot both be right.

**This implementation follows the DDL and uses PostgreSQL.** The schema was
given in concrete, executable form; the database name was mentioned in prose.
When a specification contradicts itself, the more specific and more verifiable
artefact wins.

The choice is also mostly insulated from the design: `IBannerRepository` is the
only place that knows what the storage engine is. Moving to MongoDB means one
new adapter and no changes above it.

---

## Authentication flow

The task did not specify one, so here is the reasoning.

### `GET /api/banners` is public, by design

Not an oversight — a decision, and the one the whole architecture rests on.

Authentication implies a per-user response. A per-user response cannot be
cached at a CDN, and the CDN is the layer that removes ~95% of the traffic. Put
a token check on this endpoint and every request reaches Node, every request
needs a cache key with a user dimension, and the hit ratio collapses. The
performance goal and per-user authentication on this endpoint are mutually
exclusive.

The data justifies it: banner content is public marketing material, identical
for every visitor, and visible to anyone who opens the site. Authentication
would protect nothing while costing the entire caching strategy.

Abuse is handled where it is cheap, not with identity:

- **Rate limiting at the edge** (per IP / ASN), in front of the CDN, so an
  abusive client is rejected before consuming origin capacity.
- **In-process rate limiting** as defence in depth for anyone who finds the
  origin directly (`@fastify/rate-limit`, in-memory — a Redis-backed limiter
  would add the network round-trip this design exists to remove).
- **CDN and WAF** for volumetric attacks.

### `/admin/*` — JWT Bearer with RBAC

| Aspect        | Choice                                                | Reasoning                                                                                     |
| ------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Transport     | `Authorization: Bearer <jwt>`                         | Not a cookie — no CSRF surface, and the CMS is a separate origin                              |
| Algorithm     | HS256, **pinned** on verify                           | Leaving the algorithm open allows `alg: none` and the RS256→HS256 key-confusion attack        |
| Access token  | Short-lived (~15 min)                                 | Bounds the damage from a leaked token                                                         |
| Refresh token | Long-lived, rotating, stored server-side              | The real revocation point; rotation detects replay                                            |
| Authorisation | RBAC — `marketing_manager` writes, `admin` everything | Coarse roles fit the actual org structure; per-banner ACLs would be invented complexity       |
| Verification  | Signature + claims only, **no database lookup**       | An admin request must not add a round-trip to a service designed to touch the database rarely |

**The trade-off, stated plainly:** stateless verification means revocation is
not immediate. A compromised token stays valid until it expires. That is
acceptable at a 15-minute lifetime for a CMS with a handful of operators; if it
were not, the fix is a denylist checked on each request — which puts a database
round-trip back on the request path, and should therefore be a conscious
decision rather than a default.

Identity itself (login, password storage, MFA, session issuance) belongs in a
dedicated auth service. This service verifies tokens; it does not mint them.

---

## Design decisions and trade-offs

Detailed reasoning lives in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The
short version:

| Decision                        | Alternative rejected     | Why                                                                                          |
| ------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| Four cache layers               | Single Redis cache       | Each layer removes load from the next; the CDN is the only one that removes it entirely      |
| Request collapsing              | Nothing                  | A cold cache at 5000 req/s is 5000 concurrent identical queries                              |
| `.finally()` for cleanup        | `.then()`                | A rejected promise would wedge in the map and replay the failure forever                     |
| Commit → DEL → publish          | Any other order          | Invalidating before commit lets a reader repopulate the stale value                          |
| `DEL` the key                   | `SET` the new value      | Concurrent writes can land out of order; `DEL` is idempotent                                 |
| Fail-open on Redis              | Fail-closed              | The cache is an optimisation; correct here, wrong for a lock or a limiter                    |
| Hand-written circuit breaker    | `opossum`                | ~60 lines, and the state machine is the point of the exercise                                |
| Constructor DI                  | `tsyringe` / decorators  | Three dependencies. A framework would add indirection to solve a problem that does not exist |
| Single cache key                | Key per query variant    | The response is identical for every caller; variants would shred the hit ratio               |
| `limit` applied after the cache | `limit` in the cache key | Same reason                                                                                  |

### Known limits

- **Collapsing is per-process.** 10 pods × 4 workers = 40 cold-start queries,
  not 1. Acceptable (versus 5000); cross-process collapsing would need a
  distributed lock whose failure modes are worse than the problem.
- **Eventual consistency**, bounded by TTL — ~50 ms when the Pub/Sub message
  lands, up to one TTL when it does not.
- **No cache warming.** A deploy starts cold.
- **The admin endpoint is a demonstration**, not a CMS.

---

## Stack

Node.js · TypeScript (`strict`, plus `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes`) · Fastify 5 · PostgreSQL · Redis · Jest ·
ESLint + Prettier · pino · prom-client · zod

## Project layout

```
src/
├── index.ts            bootstrap, graceful shutdown
├── container.ts        composition root — the only place with new Pool()/new Redis()
├── config/env.ts       env validation (zod), fails fast at boot
├── domain/             Banner type, snake_case → camelCase mapping
├── ports/              interfaces only: ICacheClient, IBannerRepository, ILogger, IMetrics
├── adapters/           redis-cache, in-memory-cache (L1 + test double), resilient-cache, postgres-repo
├── services/           banner-service (cache-aside + collapsing), invalidator, circuit-breaker
├── http/               server, routes/, middleware/ (error handler, auth)
└── observability/      metrics (prom-client), logger (pino)
```
