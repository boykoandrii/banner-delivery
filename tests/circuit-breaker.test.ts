import {
  CircuitBreaker,
  CircuitOpenError,
} from '../src/services/circuit-breaker';
import { ResilientCache } from '../src/adapters/resilient-cache';
import { NoopMetrics } from '../src/observability/metrics';
import { BrokenCache, FakeClock, FakeLogger } from './helpers/fakes';

const buildBreaker = (
  clock: FakeClock,
  overrides: Partial<{ failureThreshold: number; resetTimeoutMs: number }> = {},
): CircuitBreaker =>
  new CircuitBreaker({
    name: 'test',
    failureThreshold: overrides.failureThreshold ?? 3,
    resetTimeoutMs: overrides.resetTimeoutMs ?? 1000,
    now: clock.now,
  });

const fail = (): Promise<never> => Promise.reject(new Error('boom'));
const succeed = (): Promise<string> => Promise.resolve('ok');

describe('CircuitBreaker', () => {
  it('starts CLOSED and passes calls through', async () => {
    const breaker = buildBreaker(new FakeClock());

    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('trips to OPEN once the failure threshold is reached', async () => {
    const breaker = buildBreaker(new FakeClock(), { failureThreshold: 3 });

    for (let i = 0; i < 3; i += 1) {
      await expect(breaker.execute(fail)).rejects.toThrow('boom');
    }

    expect(breaker.getState()).toBe('OPEN');
  });

  it('rejects immediately while OPEN, without invoking the operation', async () => {
    const breaker = buildBreaker(new FakeClock(), { failureThreshold: 1 });
    await expect(breaker.execute(fail)).rejects.toThrow('boom');

    const operation = jest.fn(succeed);
    await expect(breaker.execute(operation)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );

    expect(operation).not.toHaveBeenCalled();
  });

  it('moves to HALF_OPEN after the reset timeout and closes on a good probe', async () => {
    const clock = new FakeClock();
    const breaker = buildBreaker(clock, {
      failureThreshold: 1,
      resetTimeoutMs: 1000,
    });
    await expect(breaker.execute(fail)).rejects.toThrow('boom');

    clock.advance(999);
    await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );

    clock.advance(1);
    await expect(breaker.execute(succeed)).resolves.toBe('ok');
    expect(breaker.getState()).toBe('CLOSED');
  });

  it('re-opens immediately when the HALF_OPEN probe fails', async () => {
    const clock = new FakeClock();
    const breaker = buildBreaker(clock, {
      failureThreshold: 1,
      resetTimeoutMs: 1000,
    });
    await expect(breaker.execute(fail)).rejects.toThrow('boom');

    clock.advance(1000);
    await expect(breaker.execute(fail)).rejects.toThrow('boom');

    expect(breaker.getState()).toBe('OPEN');
    await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(
      CircuitOpenError,
    );
  });

  it('admits exactly one probe in HALF_OPEN even under concurrent load', async () => {
    const clock = new FakeClock();
    const breaker = buildBreaker(clock, {
      failureThreshold: 1,
      resetTimeoutMs: 1000,
    });
    await expect(breaker.execute(fail)).rejects.toThrow('boom');
    clock.advance(1000);

    const probe = jest.fn(
      () =>
        new Promise<string>((resolve) => setTimeout(() => resolve('ok'), 5)),
    );
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => breaker.execute(probe)),
    );

    expect(probe).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('reports every state transition', async () => {
    const clock = new FakeClock();
    const states: string[] = [];
    const breaker = new CircuitBreaker({
      name: 'test',
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      now: clock.now,
      onStateChange: (state) => states.push(state),
    });

    await expect(breaker.execute(fail)).rejects.toThrow('boom');
    clock.advance(1000);
    await expect(breaker.execute(succeed)).resolves.toBe('ok');

    expect(states).toEqual(['OPEN', 'HALF_OPEN', 'CLOSED']);
  });
});

describe('ResilientCache', () => {
  it('stops calling Redis once the circuit is open', async () => {
    const clock = new FakeClock();
    const broken = new BrokenCache();
    const cache = new ResilientCache(
      broken,
      new FakeLogger(),
      new NoopMetrics(),
      {
        name: 'redis',
        failureThreshold: 3,
        resetTimeoutMs: 10_000,
        now: clock.now,
      },
    );

    for (let i = 0; i < 3; i += 1) {
      await expect(cache.get('k')).resolves.toBeNull();
    }
    expect(broken.get).toHaveBeenCalledTimes(3);
    expect(cache.getCircuitState()).toBe('OPEN');

    for (let i = 0; i < 50; i += 1) {
      await expect(cache.get('k')).resolves.toBeNull();
    }
    expect(broken.get).toHaveBeenCalledTimes(3);
  });

  it('never propagates a cache error to the caller', async () => {
    const cache = new ResilientCache(
      new BrokenCache(),
      new FakeLogger(),
      new NoopMetrics(),
      { name: 'redis', failureThreshold: 5, resetTimeoutMs: 1000 },
    );

    await expect(cache.get('k')).resolves.toBeNull();
    await expect(cache.set('k', 'v', 60)).resolves.toBeUndefined();
    await expect(cache.del('k')).resolves.toBeUndefined();
  });

  it('logs the failure so an outage is visible rather than silent', async () => {
    const logger = new FakeLogger();
    const cache = new ResilientCache(
      new BrokenCache('ETIMEDOUT'),
      logger,
      new NoopMetrics(),
      { name: 'redis', failureThreshold: 5, resetTimeoutMs: 1000 },
    );

    await cache.get('k');

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'get', err: 'ETIMEDOUT' }),
      expect.stringContaining('cache operation failed'),
    );
  });
});

describe('ResilientCache metrics', () => {
  it('publishes the initial CLOSED state before anything has failed', () => {
    const recordCircuitState = jest.fn();
    // Object.assign, not a spread — NoopMetrics' methods are on the prototype.
    const metrics = Object.assign(new NoopMetrics(), { recordCircuitState });

    new ResilientCache(new BrokenCache(), new FakeLogger(), metrics, {
      name: 'redis',
      failureThreshold: 5,
      resetTimeoutMs: 1000,
    });

    expect(recordCircuitState).toHaveBeenCalledWith('redis', 'CLOSED');
  });
});
