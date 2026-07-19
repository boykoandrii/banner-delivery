import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { HttpError } from '../errors';

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export const registerErrorHandler = (app: FastifyInstance): void => {
  app.setErrorHandler(
    (error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
      if (error.validation !== undefined) {
        request.log.info(
          { validation: error.validation, url: request.url },
          'request rejected by schema validation',
        );

        const body: ErrorBody = {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request validation failed',
            details: error.validation.map((issue) => ({
              field:
                issue.instancePath === '' ? issue.params : issue.instancePath,
              message: issue.message ?? 'invalid value',
            })),
          },
        };
        return reply.status(400).send(body);
      }

      if (error instanceof HttpError) {
        request.log.info(
          { code: error.code, statusCode: error.statusCode },
          error.message,
        );

        const body: ErrorBody = {
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        };
        return reply.status(error.statusCode).send(body);
      }

      // Fastify's own 4xx errors already carry a safe message.
      const statusCode = error.statusCode ?? 500;
      if (statusCode < 500) {
        const body: ErrorBody = {
          error: { code: error.code ?? 'BAD_REQUEST', message: error.message },
        };
        return reply.status(statusCode).send(body);
      }

      // Generic body for anything unexpected: echoing the message back is how
      // connection strings and SQL fragments end up in a client log.
      request.log.error(
        { err: error, url: request.url },
        'unhandled error while serving request',
      );

      const body: ErrorBody = {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      };
      return reply.status(500).send(body);
    },
  );

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    const body: ErrorBody = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${request.method} ${request.url} not found`,
      },
    };
    return reply.status(404).send(body);
  });
};
