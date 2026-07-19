import type { Banner } from '../../src/domain/banner';
import type { IBannerRepository } from '../../src/ports/banner-repository';
import type { ICacheClient, IPubSub } from '../../src/ports/cache-client';
import type { ILogger } from '../../src/ports/logger';

export const makeBanner = (overrides: Partial<Banner> = {}): Banner => ({
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Welcome Bonus',
  imageUrl: 'https://cdn.example.com/welcome.png',
  targetUrl: 'https://example.com/promo/welcome',
  priority: 100,
  startDate: null,
  endDate: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

export class FakeLogger implements ILogger {
  readonly debug = jest.fn();
  readonly info = jest.fn();
  readonly warn = jest.fn();
  readonly error = jest.fn();
  child(): ILogger {
    return this;
  }
}

export class FakeRepository implements IBannerRepository {
  readonly findActive = jest.fn<Promise<Banner[]>, []>();
  readonly touch = jest.fn<Promise<boolean>, [string]>();

  constructor(banners: Banner[] = [makeBanner()], delayMs = 0) {
    this.findActive.mockImplementation(
      () =>
        new Promise<Banner[]>((resolve) => {
          if (delayMs === 0) {
            resolve(banners);
          } else {
            setTimeout(() => {
              resolve(banners);
            }, delayMs);
          }
        }),
    );
    this.touch.mockResolvedValue(true);
  }
}

export class BrokenCache implements ICacheClient {
  readonly get = jest.fn<Promise<string | null>, [string]>();
  readonly set = jest.fn<Promise<void>, [string, string, number]>();
  readonly del = jest.fn<Promise<void>, [string]>();

  constructor(message = 'ECONNREFUSED') {
    this.get.mockRejectedValue(new Error(message));
    this.set.mockRejectedValue(new Error(message));
    this.del.mockRejectedValue(new Error(message));
  }
}

export class FakePubSub implements IPubSub {
  readonly published: Array<{ channel: string; message: string }> = [];
  private readonly handlers = new Map<string, (message: string) => void>();

  publish(channel: string, message: string): Promise<void> {
    this.published.push({ channel, message });
    return Promise.resolve();
  }

  subscribe(
    channel: string,
    handler: (message: string) => void,
  ): Promise<void> {
    this.handlers.set(channel, handler);
    return Promise.resolve();
  }

  emit(channel: string, message: string): void {
    this.handlers.get(channel)?.(message);
  }
}

export class FakeClock {
  private current = 1_700_000_000_000;
  readonly now = (): number => this.current;
  advance(ms: number): void {
    this.current += ms;
  }
}
