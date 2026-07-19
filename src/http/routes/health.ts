import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { PrometheusMetrics } from '../../observability/metrics';

export interface ReadinessReport {
  readonly database: boolean;
  readonly cache: boolean;
}

export const healthRoutes =
  (deps: {
    metrics: PrometheusMetrics;
    checkReadiness: () => Promise<ReadinessReport>;
  }): FastifyPluginAsync =>
  (app: FastifyInstance): Promise<void> => {
    const { metrics, checkReadiness } = deps;

    // Depends on nothing external: a Redis outage must not get a healthy pod
    // restarted.
    app.get('/health', () => ({ status: 'ok' }));

    // Postgres is required; Redis is reported but not fatal, because the
    // service is designed to serve without it.
    app.get('/ready', async (_request, reply) => {
      const report = await checkReadiness();
      const status = report.database ? 200 : 503;
      return await reply.status(status).send({
        status: report.database ? 'ready' : 'degraded',
        checks: report,
      });
    });

    app.get('/metrics', async (_request, reply) => {
      void reply.header('Content-Type', metrics.registry.contentType);
      return await metrics.render();
    });

    return Promise.resolve();
  };
