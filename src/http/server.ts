import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
} from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type { Env } from '../config/env';
import type { IBannerRepository } from '../ports/banner-repository';
import type { BannerService } from '../services/banner-service';
import type { BannerInvalidator } from '../services/banner-invalidator';
import type { PrometheusMetrics } from '../observability/metrics';
import { registerErrorHandler } from './middleware/error-handler';
import { bannersRoutes } from './routes/banners';
import { adminRoutes } from './routes/admin';
import { healthRoutes, type ReadinessReport } from './routes/health';

export interface AppDependencies {
  readonly env: Env;
  readonly logger: FastifyBaseLogger;
  readonly metrics: PrometheusMetrics;
  readonly bannerService: BannerService;
  readonly invalidator: BannerInvalidator;
  readonly repository: IBannerRepository;
  readonly checkReadiness: () => Promise<ReadinessReport>;
}

export const buildServer = async (
  deps: AppDependencies,
): Promise<FastifyInstance> => {
  const { env, metrics } = deps;
  const isProduction = env.NODE_ENV === 'production';

  const logController = new LogController({
    disableRequestLogging: (request) =>
      isProduction || request.url === '/health' || request.url === '/ready',
  });

  const app = Fastify({
    loggerInstance: deps.logger,
    // So rate limiting sees the real client IP rather than the edge node.
    trustProxy: true,
    logController,
    genReqId: (req) =>
      (req.headers['x-request-id'] as string | undefined) ??
      `req-${Math.random().toString(36).slice(2, 12)}`,
  });

  registerErrorHandler(app);

  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    // Operational endpoints must never be limited: a Prometheus scrape that
    // gets a 429 during a spike blinds you exactly when it matters, and a
    // throttled readiness probe pulls a healthy pod out of rotation.
    allowList: (request) =>
      request.url === '/health' ||
      request.url === '/ready' ||
      request.url === '/metrics',
  });

  app.addHook('onResponse', (request, reply, done) => {
    metrics.httpDuration.observe(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unknown',
        status: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
    done();
  });

  await app.register(bannersRoutes({ bannerService: deps.bannerService, env }));
  await app.register(
    adminRoutes({
      repository: deps.repository,
      invalidator: deps.invalidator,
      jwtSecret: env.JWT_SECRET,
    }),
  );
  await app.register(
    healthRoutes({ metrics, checkReadiness: deps.checkReadiness }),
  );

  return app;
};
