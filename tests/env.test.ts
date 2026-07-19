import { loadEnv } from '../src/config/env';

const VALID = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/banners',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'a-secret-of-sufficient-length',
} as unknown as NodeJS.ProcessEnv;

describe('loadEnv', () => {
  it('applies defaults for everything optional', () => {
    const env = loadEnv(VALID);

    expect(env.PORT).toBe(3000);
    expect(env.L2_TTL_SECONDS).toBe(60);
    expect(env.NODE_ENV).toBe('development');
  });

  it('coerces numeric strings, because env vars are always strings', () => {
    const env = loadEnv({ ...VALID, PORT: '8080', L1_TTL_MS: '2500' });

    expect(env.PORT).toBe(8080);
    expect(env.L1_TTL_MS).toBe(2500);
  });

  it('fails fast on a missing required variable', () => {
    const { DATABASE_URL: _omitted, ...withoutDb } = VALID;

    expect(() => loadEnv(withoutDb)).toThrow(/DATABASE_URL/);
  });

  it('rejects a JWT secret short enough to brute force', () => {
    expect(() => loadEnv({ ...VALID, JWT_SECRET: 'short' })).toThrow(
      /JWT_SECRET/,
    );
  });

  it('rejects a nonsensical numeric value', () => {
    expect(() => loadEnv({ ...VALID, PORT: 'not-a-port' })).toThrow(/PORT/);
  });
});
