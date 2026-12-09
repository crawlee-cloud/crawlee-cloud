import { z } from 'zod';

/** POST /v2/image-claims: claim an image repository before pushing to it. */
export const CreateImageClaimSchema = z.object({
  image: z.string().min(1).max(512),
});
