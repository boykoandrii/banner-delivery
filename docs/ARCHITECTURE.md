# Architecture

## Part A — the problem

The service serves promo banners at ~5000 req/s. Every request currently goes
straight to the database, so the database CPU spikes and p99 latency exceeds
500 ms.

The load is not the interesting part. The interesting part is the shape of the
data:

- The response is **identical for every caller**. There is no personalisation.
  (`?limit=` trims the tail of the same list; the CDN keys on the full URL
  including query string, so variants stay separately cacheable.)
- It changes **rarely** — a marketing manager edits a campaign a few times a
  day.
- It is read **~10^8 times** between two consecutive writes.

A workload with that read/write ratio should not be touching a database on the
read path at all. Every design decision below follows from that one
observation.

The target is one database query per TTL per process, and for the overwhelming
majority of requests never to reach Node at all.

---

## Layers

Each layer is more expensive than the one before it, and each exists to stop
traffic reaching the next.

```mermaid
flowchart LR
    C[Client] --> CDN[CDN edge<br/>max-age=60<br/>swr=300]
    CDN -->|~5% miss| N[Node / Fastify]
    N --> L1[L1 in-process LRU<br/>TTL 5s]
    L1 -->|miss| L2[L2 Redis<br/>TTL 60s]
    L2 -->|miss| DB[(PostgreSQL<br/>source of truth)]

    style CDN fill:#1f6f43,color:#fff
    style L1 fill:#25557d,color:#fff
    style L2 fill:#7d4a25,color:#fff
    style DB fill:#5b2d7d,color:#fff
```

| Layer | Where             | TTL              | Cost of a hit | Purpose                                         |
| ----- | ----------------- | ---------------- | ------------- | ----------------------------------------------- |
| CDN   | Edge PoP          | 60 s + 300 s SWR | ~0 to origin  | Removes ~95% of traffic before it exists for us |
| L1    | Node process heap | 5 s              | ~µs, no I/O   | Removes the network hop to Redis                |
| L2    | Redis             | 60 s             | ~1 ms         | Shared across pods; survives a restart          |
| DB    | PostgreSQL        | —                | ~10 ms + CPU  | Source of truth, touched once per TTL           |

**Why L1 at all, if Redis is only 1 ms?** At 5000 req/s, 1 ms of network wait
per request is 5 concurrent requests permanently parked in the event loop, plus
5000 round-trips/s of syscall and serialisation overhead. L1 turns the common
case into a synchronous map lookup. Its short TTL (5 s) bounds how stale a
single pod can be when a Pub/Sub message is missed.

**Why the CDN is the most important layer.** It is the only one that removes
load rather than relocating it. `stale-while-revalidate=300` matters as much as
`max-age`: without it, every TTL expiry releases a synchronised burst of
requests at the origin. With it, the edge keeps serving the slightly-stale copy
while one request refreshes in the background.

---

## Read path

```mermaid
sequenceDiagram
    participant R1 as Request 1
    participant R2 as Requests 2..5000
    participant S as BannerService
    participant M as inFlight map
    participant L2 as Redis
    participant DB as PostgreSQL

    R1->>S: getActiveBanners()
    S->>S: L1.peek() → miss
    S->>M: no entry → register promise
    Note over M: set() happens synchronously,<br/>before the first await

    R2->>S: getActiveBanners()
    S->>S: L1.peek() → miss
    S->>M: entry found
    M-->>R2: await the same promise

    S->>L2: GET banners:active
    L2-->>S: nil
    S->>DB: SELECT ... (one query, not 5000)
    DB-->>S: rows
    S->>L2: SET banners:active EX 60
    S->>S: L1.set(5s)
    M-->>R1: banners
    M-->>R2: banners
    Note over M: .finally() removes the entry
```

### Request collapsing

This is the mechanism that turns a cold cache from an outage into a non-event.
Without it, a TTL expiry at 5000 req/s sends 5000 concurrent identical
`SELECT`s — the stampede that produces the CPU spike in the problem statement.

Three details decide whether it actually works:

1. **`.finally()`, never `.then()`.** Cleanup registered on `.then` does not run
   for a rejected promise, so one failed query wedges a permanently-rejected
   promise in the map and every subsequent request replays that same failure
   forever. Covered by a test.

2. **`set()` synchronously, before the first `await`.** If registration sits
   behind an await, the event loop admits the other 4999 requests first and
   there is nothing to collapse onto. The L1 read is deliberately synchronous
   (`peek`) so the entire check-then-register sequence runs in one uninterrupted
   event-loop turn.

3. **It is per-process.** 10 pods × 4 workers means 40 queries at a cold start
   rather than one. That is fine — 40 instead of 5000 — but it is a real limit,
   and the staggering that keeps those 40 from landing simultaneously comes
   from L2 and the CDN, not from this map.

---

## Write path and invalidation

Order is not stylistic. Each step is wrong in any other position.

```mermaid
sequenceDiagram
    participant A as Admin (CMS)
    participant API as Pod A
    participant DB as PostgreSQL
    participant R as Redis
    participant B as Pods B..N

    A->>API: POST /admin/banners/:id (JWT)
    API->>DB: UPDATE ... ; COMMIT
    DB-->>API: committed
    Note over API,DB: 1. Commit FIRST

    API->>R: DEL banners:active
    Note over R: 2. DEL, not SET

    API->>API: drop own L1 + in-flight
    API->>R: PUBLISH banners:changed
    Note over API,R: 3. Broadcast (best effort)

    R-->>B: banners:changed
    B->>B: drop L1 + in-flight
```

**1. Commit first.** If we invalidated before committing, a concurrent reader
could miss the cache, read the pre-commit snapshot, and write the stale value
straight back — leaving the cache wrong for a full TTL with no further event
coming to fix it.

**2. `DEL`, not `SET`.** Two writes racing to `SET` can land in the opposite
order to the order they committed in. `DEL` is idempotent and lets the next
reader fetch whatever the current truth happens to be.

**3. Pub/Sub is an optimisation, not a guarantee.** Redis Pub/Sub is
fire-and-forget: a pod that is reconnecting misses the message entirely. It
buys ~50 ms convergence instead of one TTL. **The TTL on every layer is the
actual correctness bound.**

**Also drop the in-flight promise.** A load that started before the write
committed may still be holding a pre-commit snapshot. Clearing L1 without
detaching that promise lets new arrivals attach to it and republish stale data
into both layers immediately after the invalidation.

### Consistency model

Eventual, with a bounded window:

| Path                  | Worst-case staleness                   |
| --------------------- | -------------------------------------- |
| Pub/Sub delivered     | ~50 ms                                 |
| Pub/Sub message lost  | 60 s (L2 TTL) + 5 s (L1 TTL)           |
| Client behind the CDN | + up to 60 s, or 300 s if served stale |

This is a deliberate trade. A banner is not an account balance. If the domain
required read-your-writes, the answer would not be a longer TTL — it would be
versioned cache keys (`banners:active:v{version}`) with the version bumped
transactionally on write, which makes stale reads structurally impossible at
the cost of one extra lookup.

---

## Failure behaviour

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: failures >= threshold
    OPEN --> HALF_OPEN: resetTimeoutMs elapsed
    HALF_OPEN --> CLOSED: probe succeeds
    HALF_OPEN --> OPEN: probe fails
```

**Fail-open.** Redis is an optimisation, never a dependency. Every cache
read/write goes through `ResilientCache`, which converts an error into a cache
miss. A dead Redis degrades the service to "Postgres-only, slower" rather than
taking it down.

Two deliberate scope limits on that sentence. The Pub/Sub publish does **not**
go through the wrapper — it is caught locally in `BannerInvalidator`, so a
publish failure never trips the breaker; losing it costs convergence time, not
correctness. And once the circuit is open, the per-request skip is logged at
`debug`, not `error`: at 5000 req/s an outage would otherwise generate a log
line per request and bury its own cause. The outage stays visible through
`banner_cache_errors_total` and the breaker-state gauge.

The trade-off is explicit: a read error becomes indistinguishable from a miss.
That is correct here (worst case: we query Postgres) but would be wrong for a
cache used as a lock or a rate limiter, where failing **closed** is the safe
direction.

**Circuit breaker.** Fail-open alone is not enough. Without a breaker, every
request during a Redis outage pays a full command timeout before falling back.
At 5000 req/s a 100 ms timeout means 500 requests permanently parked doing
nothing — the event loop backs up and the whole pod degrades. The breaker turns
that timeout into an instant local throw, and admits exactly one probe per
reset interval to detect recovery.

| Failure              | Behaviour                                                                    |
| -------------------- | ---------------------------------------------------------------------------- |
| Redis down           | Fail-open to Postgres; breaker trips after 5 failures; L1 absorbs most reads |
| Postgres down        | 500 with a generic body; L1/L2 keep serving until their TTLs expire          |
| Pub/Sub lost         | Convergence degrades from ~50 ms to one TTL                                  |
| Corrupt cache entry  | Treated as a miss, logged, one extra query                                   |
| Cold start, all pods | ~40 queries (one per process), not 5000                                      |

---

## Observability

Averages hide exactly the failures that matter — measure percentiles.

| Signal                        | Why                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| p50 / p95 / **p99** latency   | An average of 20 ms hides 1% of requests at 2 s                                                                                                         |
| Cache hit ratio **per layer** | An aggregate number cannot tell "L1 cold" from "Redis down"                                                                                             |
| **Event loop lag**            | The Node-specific signal. It is what turns "the database is slow" into "every endpoint on this pod is slow", and it is invisible in database dashboards |
| RSS / heap / GC pause         | Catches an unbounded cache before it OOMs                                                                                                               |
| Circuit breaker state         | Turns "latency is up" into "Redis is the cause" instantly                                                                                               |
| DB pool active/idle           | Pool exhaustion looks like slowness from the outside                                                                                                    |
| Collapsed request count       | Direct evidence the collapsing is working                                                                                                               |

Exposed at `/metrics` (Prometheus), all of it implemented here.

The proposed production stack is `prom-client` → Prometheus → Grafana. Adding
OpenTelemetry for distributed traces is the natural next step and is **not**
implemented in this exercise — request correlation currently stops at the
`x-request-id` propagated into every log line.

The alert that matters is not "latency > 500 ms" — it is **cache hit ratio
dropping**, which precedes the latency symptom.

---

## Layering

`BannerService` imports neither `pg` nor `ioredis` — only interfaces from
`ports/`. `new Pool()` and `new Redis()` appear in `container.ts` and nowhere
else.

One edge deviates from a strict downward-only rule: `ResilientCache`
(an adapter) imports `CircuitBreaker` from `services/`. The breaker is a
dependency-free resilience primitive rather than a domain service, so this is
a shared utility rather than a layering inversion — but it is a real edge and
the diagram below draws it.

```mermaid
flowchart TD
    subgraph http
        Routes[routes + middleware]
    end
    subgraph services
        BS[BannerService]
        BI[BannerInvalidator]
        CB[CircuitBreaker]
    end
    subgraph ports
        P[ICacheClient · IBannerRepository<br/>ILogger · IMetrics · IPubSub]
    end
    subgraph adapters
        RC[RedisCache] --> P
        IMC[InMemoryCache] --> P
        PR[PostgresRepository] --> P
        RES[ResilientCache] --> P
    end

    Routes --> BS
    Routes --> BI
    BS --> P
    BI --> P
    RES --> CB
    Container[container.ts<br/>composition root] -.wires.-> adapters
    Container -.wires.-> services
```

`container.ts` is the only module allowed to call `new Pool()` or
`new Redis()`. No DI framework: there are a handful of objects and one wiring
order, so constructor injection is enough. `tsyringe` would add a dependency, a
build-time transform and a layer of indirection to solve a problem this
codebase does not have.

---

## What this design does not do

Being explicit about the limits is part of the design.

- **Collapsing is per-process.** 40 workers means 40 cold-start queries.
  Cross-process collapsing would need a distributed lock, whose failure modes
  (lock holder dies mid-query) are worse than 40 queries.
- **No cache warming.** A deploy starts cold. At this hit ratio it does not
  matter; if it did, the fix is a startup fetch before the readiness probe
  passes, not a longer TTL.
- **Single cache key.** Correct while the response is identical for everyone. If
  banners ever become geo- or segment-targeted, the key gains a dimension and
  the hit ratio drops — that is a product decision with a direct infrastructure
  cost, and it should be made knowingly.
- **JWT revocation is not immediate.** Bounded by the access token lifetime.
  Immediate revocation needs a denylist lookup, which puts a database round-trip
  back on a request path this design exists to keep clean.
