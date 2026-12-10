/**
 * Users, logs and the error envelope shared by every resource.
 */
import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import { cleanupIfCreatedRaw } from './helpers.js';

defineContractSuite('users', [
  {
    id: 'me',
    title: 'users/me answers with the account; limits and monthly usage answer',
    async run(ctx) {
      const me = await ctx.client.user('me').get();
      // Shape only: the account object holds personal data (profile, proxy
      // password, plan) that must never reach a golden.
      ctx.observe('meShape', {
        keys: Object.keys(me).sort(),
        idType: typeof me.id,
        usernameType: typeof me.username,
      });
      expect(typeof me.id).toBe('string');
      expect(typeof me.username).toBe('string');
      await ctx.capture(
        'limits',
        () => ctx.client.user('me').limits(),
        (l) => ({ keys: Object.keys(l ?? {}).sort() })
      );
      await ctx.capture(
        'monthlyUsage',
        () => ctx.client.user('me').monthlyUsage(),
        (u) => ({ keys: Object.keys(u ?? {}).sort() })
      );
    },
  },
]);

defineContractSuite('logs', [
  {
    id: 'missing',
    title: 'the log of a missing run or build is not found',
    async run(ctx) {
      const missing = await ctx.client.log('nonexistent-run-id').get();
      ctx.observe('missing', missing ?? null);
      expect(missing).toBeUndefined();
      const raw = await ctx.http('GET', '/logs/nonexistent-run-id');
      ctx.observe('rawMissing', { status: raw.status, body: raw.body });
      expect(raw.status).toBe(404);
    },
  },
]);

const NOT_FOUND_PATHS = [
  '/datasets/nonexistent-id',
  '/key-value-stores/nonexistent-id',
  '/request-queues/nonexistent-id',
  '/acts/nonexistent-id',
  '/actor-tasks/nonexistent-id',
  '/actor-runs/nonexistent-id',
  '/actor-builds/nonexistent-id',
  '/schedules/nonexistent-id',
  '/webhooks/nonexistent-id',
  '/webhook-dispatches/nonexistent-id',
];

defineContractSuite('errors', [
  {
    id: 'not-found-envelope',
    title: 'every resource answers 404 with error.type record-not-found',
    async run(ctx) {
      for (const path of NOT_FOUND_PATHS) {
        const r = await ctx.http('GET', path);
        ctx.observe(path, { status: r.status, body: r.body });
        expect.soft(r.status, path).toBe(404);
        expect
          .soft((r.body as { error?: { type?: string } })?.error?.type, path)
          .toBe('record-not-found');
      }
    },
  },
  {
    id: 'auth',
    title: 'a missing or invalid token is refused with the Apify error envelope',
    async run(ctx) {
      const bad = ctx.clientWithToken('contract-invalid-token');
      // Observed only: whether an invalid token on users/me is refused or
      // answered anonymously is left to the golden.
      await ctx.capture(
        'meWithInvalidCredentials',
        () => bad.user('me').get(),
        (u) => ({
          keys: Object.keys(u ?? {}).sort(),
        })
      );

      const anon = await ctx.http('GET', '/datasets', { anonymous: true });
      ctx.observe('listDatasetsAnonymous', { status: anon.status, body: anon.body });
      expect(anon.status).toBe(401);

      const invalid = await ctx.http('GET', '/users/me', {
        anonymous: true,
        headers: { Authorization: 'Bearer contract-invalid-token' },
      });
      ctx.observe('meInvalidBearer', { status: invalid.status, body: invalid.body });

      const queryToken = await ctx.http('GET', '/users/me', {
        anonymous: true,
        query: { token: ctx.config.token },
      });
      ctx.observe('meWithQueryCredentials', { status: queryToken.status });
      expect(queryToken.status).toBe(200);
    },
  },
  {
    id: 'invalid-input',
    title: 'malformed JSON is refused with a 4xx error envelope; a bad name and limit are observed',
    async run(ctx) {
      const badJson = await ctx.http('POST', '/datasets', {
        rawBody: '{nope',
        contentType: 'application/json',
        query: { name: ctx.name('bad') },
      });
      cleanupIfCreatedRaw(ctx, badJson, (id) => ctx.client.dataset(id).delete());
      ctx.observe('createDatasetBadJson', { status: badJson.status, body: badJson.body });
      expect.soft(badJson.status, 'malformed JSON status').toBeGreaterThanOrEqual(400);
      expect.soft(badJson.status, 'malformed JSON status').toBeLessThan(500);
      expect
        .soft(typeof (badJson.body as { error?: { type?: unknown } })?.error?.type, 'error.type')
        .toBe('string');

      const badName = await ctx.http('POST', '/datasets', {
        // Tagged so a lenient target's leftover never collides with a later run.
        query: { name: `Bad Name ${ctx.tag}!` },
      });
      cleanupIfCreatedRaw(ctx, badName, (id) => ctx.client.dataset(id).delete());
      ctx.observe('createDatasetBadName', { status: badName.status, body: badName.body });

      // Observed only: whether Apify refuses these is left to the golden.
      const badLimit = await ctx.http('GET', '/datasets', { query: { limit: 'abc' } });
      ctx.observe('listDatasetsBadLimit', { status: badLimit.status, body: badLimit.body });
    },
  },
]);
