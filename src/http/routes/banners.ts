import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { Env } from '../../config/env';
import type { BannerService } from '../../services/banner-service';

interface BannersQuery {
  readonly limit?: number;
}

/**
 * `additionalProperties: false` plus Fastify's default `removeAdditional`
 * means an unknown parameter is stripped, not rejected — this URL will carry
 * `utm_source`, `fbclid` and friends. An invalid `limit` still returns 400.
 */
const querySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
} as const;

export const bannersRoutes =
  (deps: { bannerService: BannerService; env: Env }): FastifyPluginAsync =>
  (app: FastifyInstance): Promise<void> => {
    const { bannerService, env } = deps;

    const cacheControl = [
      'public',
      `max-age=${String(env.CDN_MAX_AGE_SECONDS)}`,
      `stale-while-revalidate=${String(env.CDN_STALE_WHILE_REVALIDATE_SECONDS)}`,
    ].join(', ');

    app.get<{ Querystring: BannersQuery }>(
      '/api/banners',
      { schema: { querystring: querySchema } },
      async (request, reply) => {
        const banners = await bannerService.getActiveBanners();

        // Applied after the cache, never as part of the cache key: the
        // underlying list is identical for every caller.
        const { limit } = request.query;
        const data = limit === undefined ? banners : banners.slice(0, limit);

        void reply.header('Cache-Control', cacheControl);

        return { data, meta: { count: data.length } };
      },
    );

    return Promise.resolve();
  };
