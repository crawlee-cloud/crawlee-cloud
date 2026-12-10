import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import {
  cleanupIfCreated,
  createFixtureActor,
  expectOk,
  expectRefused,
  keySet,
} from './helpers.js';

const PAYLOAD_TEMPLATE = '{"eventType":{{eventType}},"resource":{{resource}},"marker":"contract"}';
const HEADERS_TEMPLATE = '{"X-Contract-Header":"yes"}';

defineContractSuite('webhooks', [
  {
    id: 'crud',
    title:
      'create with condition, ACTOR.RUN.CREATED, payload and headers templates; get, update, list, delete',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'wh-actor');
      const created = await ctx.client.webhooks().create({
        eventTypes: ['ACTOR.RUN.CREATED', 'ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED'],
        condition: { actorId: actor.id },
        requestUrl: ctx.config.webhookUrl,
        payloadTemplate: PAYLOAD_TEMPLATE,
        headersTemplate: HEADERS_TEMPLATE,
        description: 'Contract suite webhook',
        shouldInterpolateStrings: false,
        idempotencyKey: ctx.name('wh-idem'),
      } as never);
      ctx.cleanup(() => ctx.client.webhook(created.id).delete());
      ctx.observe('created', created);
      expect(created.eventTypes).toEqual([
        'ACTOR.RUN.CREATED',
        'ACTOR.RUN.SUCCEEDED',
        'ACTOR.RUN.FAILED',
      ]);
      expect(created.condition).toMatchObject({ actorId: actor.id });
      expect(created.payloadTemplate).toBe(PAYLOAD_TEMPLATE);
      expect((created as unknown as { headersTemplate?: string }).headersTemplate).toBe(
        HEADERS_TEMPLATE
      );

      const idem = await ctx.capture('createSameIdempotency', () =>
        ctx.client.webhooks().create({
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          condition: { actorId: actor.id },
          requestUrl: ctx.config.webhookUrl,
          idempotencyKey: ctx.name('wh-idem'),
        } as never)
      );
      cleanupIfCreated(ctx, idem, (id) => ctx.client.webhook(id).delete());
      if (idem.ok) expect(idem.value.id).toBe(created.id);

      ctx.observe('get', await ctx.client.webhook(created.id).get());

      const updated = await ctx.capture('update', () =>
        ctx.client.webhook(created.id).update({
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          description: 'changed',
        } as never)
      );
      expect(updated.ok && updated.value.eventTypes).toEqual(['ACTOR.RUN.SUCCEEDED']);

      const list = await ctx.client.webhooks().list({ desc: true, limit: 100 });
      expect(list.items.some((w) => w.id === created.id)).toBe(true);
      ctx.observe(
        'listItemShape',
        list.items.find((w) => w.id === created.id)
      );

      const forActor = await ctx.capture('listForActor', () =>
        ctx.client.actor(actor.id).webhooks().list()
      );
      expect(forActor.ok && forActor.value.items.map((w) => w.id)).toContain(created.id);

      const dispatches = await ctx.capture('dispatchesEmpty', () =>
        ctx.client.webhook(created.id).dispatches().list()
      );
      expect(dispatches.ok && dispatches.value.items).toEqual([]);

      const bad = await ctx.capture('createUnknownEventType', () =>
        ctx.client.webhooks().create({
          eventTypes: ['NOT.AN.EVENT'],
          condition: { actorId: actor.id },
          requestUrl: ctx.config.webhookUrl,
        } as never)
      );
      cleanupIfCreated(ctx, bad, (id) => ctx.client.webhook(id).delete());
      expectRefused(bad);

      await ctx.client.webhook(created.id).delete();
      const gone = await ctx.client.webhook(created.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
  {
    id: 'test-dispatch',
    title: 'test dispatch creates a dispatch readable through the dispatch endpoints',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'wh-test');
      const webhook = await ctx.client.webhooks().create({
        eventTypes: ['ACTOR.RUN.SUCCEEDED'],
        condition: { actorId: actor.id },
        requestUrl: ctx.config.webhookUrl,
      } as never);
      ctx.cleanup(() => ctx.client.webhook(webhook.id).delete());

      const dispatch = await ctx.capture('test', () => ctx.client.webhook(webhook.id).test());
      // The route must exist: a 404 (apify-client turns record-not-found into
      // `undefined`) fails. Any other refusal is a receiver failure, which is
      // observed and left to the golden.
      expect(dispatch.ok && dispatch.value === undefined, 'test dispatch answered 404').toBe(false);
      if (!dispatch.ok) {
        expect(dispatch.error.statusCode, 'test dispatch route').not.toBe(404);
        // The dispatch reads below can't be checked: never a clean pass, so
        // the recorder will not write a golden that holds only the refusal.
        expect
          .soft(dispatch.ok, `test dispatch refused (${String(dispatch.error.statusCode)})`)
          .toBe(true);
        return;
      }
      if (!dispatch.value) return;
      expect(dispatch.value.webhookId).toBe(webhook.id);

      const got = await ctx.capture('dispatchGet', () =>
        ctx.client.webhookDispatch(dispatch.value!.id).get()
      );
      expect(got.ok && got.value?.id).toBe(dispatch.value.id);

      const forWebhook = await ctx.eventually(
        () => ctx.client.webhook(webhook.id).dispatches().list(),
        (l) => l.items.length > 0
      );
      ctx.observe('dispatchesForWebhook', { count: forWebhook.items.length });
      expect(forWebhook.items.map((d) => d.id)).toContain(dispatch.value.id);

      const all = await ctx.capture(
        'dispatchesForUser',
        () => ctx.client.webhookDispatches().list({ desc: true, limit: 10 }),
        (l) => ({ keys: keySet(l) })
      );
      expectOk(all);
    },
  },
]);
