/**
 * Image repository claims (Crawlee Cloud extension, not in the Apify API).
 *
 * `crc push` calls POST /v2/image-claims before it uploads an image, so a
 * push to a repository another user owns stops before anything leaves the
 * machine. It applies the same rule as setting an actor's image
 * (authorizeImageForUser: owner, public, namespace, first claim) and
 * records a first claim, but changes no actor.
 */
import type { FastifyPluginAsync } from 'fastify';
import { authenticate } from '../auth/middleware.js';
import { authorizeImageForUser } from '../lib/image-ownership.js';
import { parseImageRef } from '../lib/image-policy.js';
import { CreateImageClaimSchema } from '../schemas/images.js';

export const imagesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);

  fastify.post('/image-claims', async (request, reply) => {
    const { image } = CreateImageClaimSchema.parse(request.body);
    const result = await authorizeImageForUser(request.user!.id, image);
    if (!result.ok) {
      reply.status(result.statusCode);
      return result.body;
    }
    return {
      data: {
        // authorizeImageForUser parsed it already; a valid ref is non-null.
        repository: parseImageRef(image)!.repository,
        // public: anyone may use it, nobody owns it; otherwise the caller owns it.
        reason: result.reason,
      },
    };
  });
};
