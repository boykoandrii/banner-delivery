import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { IBannerRepository } from '../../ports/banner-repository';
import type { BannerInvalidator } from '../../services/banner-invalidator';
import { createAuthGuard } from '../middleware/auth';
import { notFound } from '../errors';

interface TouchParams {
  readonly id: string;
}

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const paramsSchema = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: UUID_PATTERN },
  },
} as const;

/** Minimal stand-in for the CMS write path; exercises commit → DEL → publish. */
export const adminRoutes =
  (deps: {
    repository: IBannerRepository;
    invalidator: BannerInvalidator;
    jwtSecret: string;
  }): FastifyPluginAsync =>
  (app: FastifyInstance): Promise<void> => {
    const { repository, invalidator, jwtSecret } = deps;
    const guard = createAuthGuard(jwtSecret, 'marketing_manager');

    app.post<{ Params: TouchParams }>(
      '/admin/banners/:id/touch',
      { schema: { params: paramsSchema }, preHandler: guard },
      async (request, reply) => {
        const { id } = request.params;

        const updated = await repository.touch(id);
        if (!updated) {
          throw notFound(`Banner ${id} not found`);
        }

        // Only after the write has committed.
        await invalidator.invalidate(`admin:touch:${id}`);

        void reply.header('Cache-Control', 'no-store');
        return { data: { id, invalidated: true } };
      },
    );

    return Promise.resolve();
  };
