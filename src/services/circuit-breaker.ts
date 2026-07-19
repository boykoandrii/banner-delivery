import type { CircuitState } from '../domain/circuit-state';

export class CircuitOpenError extends Error {
  constructor(public readonly circuitName: string) {
    super(`Circuit breaker "${circuitName}" is OPEN`);
    this.name = 'CircuitOpenError';
  }
}

export interface CircuitBreakerOptions {
  readonly name: string;
  readonly failureThreshold: number;
  readonly resetTimeoutMs: number;
  /** Injected so tests can advance time without sleeping. */
  readonly now?: () => number;
  readonly onStateChange?: (state: CircuitState) => void;
}

/**
 * CLOSED --failures >= threshold--> OPEN --timeout--> HALF_OPEN --ok--> CLOSED
 *
 * Without this, every request during a Redis outage pays a full command
 * timeout before falling back. At 5000 req/s a 100 ms timeout parks 500
 * requests doing nothing; the breaker turns that into an instant local throw.
 */
export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAt = 0;
  /** Keeps a burst in HALF_OPEN down to one probe rather than thousands. */
  private probeInFlight = false;

  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  getState(): CircuitState {
    return this.state;
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.tryAcquire()) {
      throw new CircuitOpenError(this.options.name);
    }

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  private tryAcquire(): boolean {
    switch (this.state) {
      case 'CLOSED':
        return true;

      case 'OPEN':
        if (this.now() - this.openedAt < this.options.resetTimeoutMs) {
          return false;
        }
        this.transitionTo('HALF_OPEN');
        this.probeInFlight = true;
        return true;

      case 'HALF_OPEN':
        if (this.probeInFlight) {
          return false;
        }
        this.probeInFlight = true;
        return true;
    }
  }

  private onSuccess(): void {
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    if (this.state !== 'CLOSED') {
      this.transitionTo('CLOSED');
    }
  }

  private onFailure(): void {
    this.probeInFlight = false;

    // A failed probe re-opens at once: the dependency is still sick, so there
    // is no reason to spend another threshold rediscovering that.
    if (this.state === 'HALF_OPEN') {
      this.trip();
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.trip();
    }
  }

  private trip(): void {
    this.consecutiveFailures = 0;
    this.openedAt = this.now();
    this.transitionTo('OPEN');
  }

  private transitionTo(state: CircuitState): void {
    this.state = state;
    this.options.onStateChange?.(state);
  }
}
