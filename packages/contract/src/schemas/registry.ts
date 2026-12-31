import { z } from 'zod';
import { zBoundedArray, zStringRecord } from './common.js';

// Version env vars: Apify's shape is an array of `{ name, value }` (what
// apify-client 3 sends and what GET returns); the `{ NAME: value }` map is
// the older Crawlee Cloud form and is still accepted. Both are stored as the
// map. Secret version env vars aren't supported (GET returns every value), so
// `isSecret: true` is rejected rather than stored and echoed back.
const VersionEnvVarsSchema = z.union([
  zStringRecord,
  zBoundedArray(
    z.object({
      name: z.string().min(1).max(256),
      value: z.string(),
      isSecret: z.boolean().nullish(),
    }),
    { max: 1000 }
  )
    .refine((vars) => new Set(vars.map((v) => v.name)).size === vars.length, {
      message: 'envVars names must be unique',
    })
    .refine((vars) => !vars.some((v) => v.isSecret), {
      message: 'secret version envVars are not supported',
    })
    .transform((vars) => Object.fromEntries(vars.map((v) => [v.name, v.value]))),
]);

export const CreateVersionSchema = z.object({
  versionNumber: z.string().min(1).max(100),
  sourceType: z.string().max(50).nullish(),
  sourceUrl: z.string().max(2048).nullish(),
  dockerfile: z.string().max(1_000_000).nullish(),
  buildTag: z.string().max(100).nullish(),
  envVars: VersionEnvVarsSchema.nullish(),
});

export const CreateBuildSchema = z.object({
  versionId: z.string().min(1).max(256).nullish(),
  gitBranch: z.string().max(255).nullish(),
  gitCommit: z.string().max(255).nullish(),
});
