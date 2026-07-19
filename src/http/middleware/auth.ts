import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../errors';

export type Role = 'marketing_manager' | 'admin';

export interface AuthenticatedUser {
  readonly sub: string;
  readonly roles: readonly Role[];
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthenticatedUser;
  }
}

const isRoleArray = (value: unknown): value is Role[] =>
  Array.isArray(value) &&
  value.every((item) => item === 'marketing_manager' || item === 'admin');

/**
 * Signature and claims only, no session lookup — an admin request must not add
 * a database round-trip. Revocation is therefore bounded by token lifetime;
 * see the authentication section of the README.
 */
export const createAuthGuard =
  (secret: string, requiredRole: Role) =>
  async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization;
    if (header === undefined || !header.startsWith('Bearer ')) {
      throw unauthorized('Missing Bearer token');
    }

    const token = header.slice('Bearer '.length).trim();

    let payload: jwt.JwtPayload;
    try {
      // Pinning the algorithm is not optional: leaving it open allows `none`
      // and the RS256→HS256 key-confusion attack.
      const verified = jwt.verify(token, secret, { algorithms: ['HS256'] });
      if (typeof verified === 'string') {
        throw new Error('token payload is not an object');
      }
      payload = verified;
    } catch {
      // The reason is logged, never returned — "expired" vs "bad signature"
      // is free reconnaissance.
      request.log.info({ url: request.url }, 'rejected admin token');
      throw unauthorized('Invalid or expired token');
    }

    if (typeof payload.sub !== 'string' || !isRoleArray(payload.roles)) {
      throw unauthorized('Token is missing required claims');
    }

    const user: AuthenticatedUser = { sub: payload.sub, roles: payload.roles };
    request.user = user;

    if (!user.roles.includes(requiredRole) && !user.roles.includes('admin')) {
      throw forbidden(`Role "${requiredRole}" is required`);
    }
  };
