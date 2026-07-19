import { InMemoryCache } from '../src/adapters/in-memory-cache';
import { FakeClock } from './helpers/fakes';

describe('InMemoryCache', () => {
  it('returns null for an unknown key', async () => {
    const cache = new InMemoryCache({ maxEntries: 10 });

    await expect(cache.get('missing')).resolves.toBeNull();
  });

  it('expires an entry once its TTL has passed', async () => {
    const clock = new FakeClock();
    const cache = new InMemoryCache({ maxEntries: 10, now: clock.now });

    await cache.set('k', 'v', 5);
    clock.advance(4999);
    await expect(cache.get('k')).resolves.toBe('v');

    clock.advance(1);
    await expect(cache.get('k')).resolves.toBeNull();
  });

  it('evicts the least recently used entry when full', async () => {
    const cache = new InMemoryCache({ maxEntries: 2 });

    await cache.set('a', '1', 60);
    await cache.set('b', '2', 60);
    expect(cache.peek('a')).toBe('1');
    await cache.set('c', '3', 60);

    expect(cache.peek('b')).toBeNull();
    expect(cache.peek('a')).toBe('1');
    expect(cache.peek('c')).toBe('3');
    expect(cache.size).toBe(2);
  });

  it('never grows past its bound', async () => {
    const cache = new InMemoryCache({ maxEntries: 5 });

    for (let i = 0; i < 1000; i += 1) {
      await cache.set(`key-${String(i)}`, 'v', 60);
    }

    expect(cache.size).toBe(5);
  });

  it('drops an expired entry rather than leaking it', async () => {
    const clock = new FakeClock();
    const cache = new InMemoryCache({ maxEntries: 10, now: clock.now });

    await cache.set('k', 'v', 1);
    clock.advance(2000);
    cache.peek('k');

    expect(cache.size).toBe(0);
  });

  it('clears everything on invalidation', async () => {
    const cache = new InMemoryCache({ maxEntries: 10 });
    await cache.set('a', '1', 60);
    await cache.set('b', '2', 60);

    cache.clear();

    expect(cache.size).toBe(0);
  });
});
