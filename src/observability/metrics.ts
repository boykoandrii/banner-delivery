import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';
import type { CircuitState } from '../domain/circuit-state';
import type { CacheLayer, IMetrics } from '../ports/metrics';

const CIRCUIT_STATE_VALUE: Record<CircuitState, number> = {
  CLOSED: 0,
  HALF_OPEN: 1,
  OPEN: 2,
};

/** Structural, so this module never imports `pg`. */
export interface PoolStats {
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
}

/** Owns its registry — a shared global one makes tests fight over names. */
export class PrometheusMetrics implements IMetrics {
  readonly registry = new Registry();

  private readonly cacheOps: Counter<'layer' | 'result'>;
  private readonly collapsed: Counter<string>;
  private readonly dbQueries: Counter<string>;
  private readonly cacheErrors: Counter<'operation'>;
  private readonly circuit: Gauge<'name'>;
  readonly httpDuration: Histogram<'method' | 'route' | 'status'>;

  constructor() {
    // Brings in nodejs_eventloop_lag_seconds, heap/RSS and GC pause metrics.
    collectDefaultMetrics({ register: this.registry });

    this.cacheOps = new Counter({
      name: 'banner_cache_operations_total',
      help: 'Cache lookups by layer and outcome',
      labelNames: ['layer', 'result'] as const,
      registers: [this.registry],
    });

    this.collapsed = new Counter({
      name: 'banner_collapsed_requests_total',
      help: 'Requests served by attaching to an in-flight database load',
      registers: [this.registry],
    });

    this.dbQueries = new Counter({
      name: 'banner_db_queries_total',
      help: 'Queries that actually reached Postgres',
      registers: [this.registry],
    });

    this.cacheErrors = new Counter({
      name: 'banner_cache_errors_total',
      help: 'Cache operations that failed and fell back',
      labelNames: ['operation'] as const,
      registers: [this.registry],
    });

    this.circuit = new Gauge({
      name: 'banner_circuit_breaker_state',
      help: 'Circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
      labelNames: ['name'] as const,
      registers: [this.registry],
    });

    this.httpDuration = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request duration',
      labelNames: ['method', 'route', 'status'] as const,
      // Tuned for this service: an L1 hit lands in the first bucket, and
      // anything past 500 ms is the failure mode from the problem statement.
      buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [this.registry],
    });
  }

  recordCacheHit(layer: CacheLayer): void {
    this.cacheOps.inc({ layer, result: 'hit' });
  }

  recordCacheMiss(layer: CacheLayer): void {
    this.cacheOps.inc({ layer, result: 'miss' });
  }

  recordCollapsedRequest(): void {
    this.collapsed.inc();
  }

  recordDbQuery(): void {
    this.dbQueries.inc();
  }

  recordCacheError(operation: 'get' | 'set' | 'del' | 'publish'): void {
    this.cacheErrors.inc({ operation });
  }

  recordCircuitState(name: string, state: CircuitState): void {
    this.circuit.set({ name }, CIRCUIT_STATE_VALUE[state]);
  }

  /**
   * Sampled at scrape time rather than pushed: pool counters are already
   * maintained by `pg`, so mirroring every change would be pure overhead.
   * `waiting > 0` is the signal that matters — it means requests are queued
   * on a connection, which looks like plain slowness from the outside.
   */
  registerPoolCollector(pool: PoolStats): void {
    new Gauge({
      name: 'db_pool_connections',
      help: 'Postgres pool connections by state',
      labelNames: ['state'] as const,
      registers: [this.registry],
      collect(): void {
        this.set({ state: 'total' }, pool.totalCount);
        this.set({ state: 'idle' }, pool.idleCount);
        this.set({ state: 'waiting' }, pool.waitingCount);
      },
    });
  }

  async render(): Promise<string> {
    return await this.registry.metrics();
  }
}

export class NoopMetrics implements IMetrics {
  recordCacheHit(): void {}
  recordCacheMiss(): void {}
  recordCollapsedRequest(): void {}
  recordDbQuery(): void {}
  recordCacheError(): void {}
  recordCircuitState(): void {}
}
