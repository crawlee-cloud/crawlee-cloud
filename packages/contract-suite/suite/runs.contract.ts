/**
 * Runs. Everything past listing needs a target that builds and runs Actors
 * (capability `actors`): the fixture Actors in fixtures/actors are created
 * from source files, built once per suite run and run with small inputs.
 */
import { expect } from 'vitest';
import { defineContractSuite, type ScenarioContext } from '../src/harness.js';
import {
  builtFixtureActor,
  deleteSharedActors,
  RUN_FIELDS,
  sleep,
  expectOk,
  keySet,
  settledQueue,
} from './helpers.js';

const TERMINAL = ['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'];

// An abort may answer ABORTING or ABORTED (apify-client allows both), so the
// golden records only whether the abort was accepted, not which of the two.
function abortOutcome(run: { status?: string } | undefined): { abortAccepted: boolean } {
  return { abortAccepted: run?.status === 'ABORTING' || run?.status === 'ABORTED' };
}

async function waitForStatus(
  ctx: ScenarioContext,
  runId: string,
  statuses: string[],
  timeoutMs = 120_000
) {
  return ctx.eventually(
    () => ctx.client.run(runId).get(),
    (r) => !!r && statuses.includes(r.status),
    timeoutMs
  );
}

defineContractSuite(
  'runs',
  [
    {
      id: 'list-and-missing',
      title: 'user run list answers with a paginated list; a missing run is not found',
      async run(ctx) {
        const list = await ctx.client.runs().list({ limit: 5, desc: true });
        ctx.observe('listShape', {
          keys: keySet(list),
          limit: list.limit,
          desc: list.desc,
        });
        expect(Array.isArray(list.items)).toBe(true);
        const missing = await ctx.client.run('nonexistent-run-id').get();
        ctx.observe('missing', missing ?? null);
        expect(missing).toBeUndefined();
        const raw = await ctx.http('GET', '/actor-runs/nonexistent-run-id');
        ctx.observe('rawMissing', { status: raw.status, body: raw.body });
        expect(raw.status).toBe(404);
      },
    },
    {
      id: 'sdk-actor-run',
      title: 'Apify SDK Actor: full run shape, default storages, OUTPUT, log, run lists',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');
        const started = await ctx.client.actor(actor.id).start({ echo: 'hello' }, { memory: 512 });
        // READY and RUNNING are both fine here, so the status stays out of the golden.
        ctx.observe('started', { actId: started.actId });
        expect(['READY', 'RUNNING']).toContain(started.status);

        const run = await ctx.client.run(started.id).waitForFinish({ waitSecs: 300 });
        ctx.observe('finished', run);
        expect(run.status).toBe('SUCCEEDED');
        for (const f of RUN_FIELDS) expect.soft(run, `run.${f}`).toHaveProperty(f);

        const items = await ctx.client.run(run.id).dataset().listItems();
        ctx.observe('datasetItems', items.items);
        expect(items.items).toEqual([
          { n: 1, source: 'sdk' },
          { n: 2, source: 'sdk' },
        ]);

        const output = await ctx.client.run(run.id).keyValueStore().getRecord('OUTPUT');
        ctx.observe('output', output);
        expect(output?.value).toEqual({ ok: true, echo: 'hello' });

        // The fixture handles exactly one request and the run succeeded.
        const queue = await settledQueue(
          ctx,
          () => ctx.client.run(run.id).requestQueue().get(),
          (q) => (q.handledRequestCount ?? 0) >= 1 && q.pendingRequestCount === 0
        );
        ctx.observe('requestQueue', queue);

        const log = await ctx.client.run(run.id).log().get();
        expect(log).toContain('contract-fixture: done');
        const rawLog = await ctx.http('GET', `/logs/${run.id}`);
        ctx.observe('rawLog', { status: rawLog.status, contentType: rawLog.contentType });
        expect(rawLog.status).toBe(200);
        expect(String(rawLog.body)).toContain('contract-fixture: done');

        const actorRuns = await ctx.client.actor(actor.id).runs().list({ desc: true });
        expect(actorRuns.items.map((r) => r.id)).toContain(run.id);
        const last = await ctx.client
          .actor(actor.id)
          .lastRun({ status: 'SUCCEEDED' as never })
          .get();
        expect(last?.id).toBeDefined();
        const userRuns = await ctx.client.runs().list({ desc: true, limit: 50 });
        expect(userRuns.items.map((r) => r.id)).toContain(run.id);
        ctx.observe(
          'runListItemShape',
          userRuns.items.find((r) => r.id === run.id)
        );
      },
    },
    {
      id: 'crawlee-actor-run',
      title: 'Crawlee Actor: CheerioCrawler through the platform queue and dataset',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'crawlee-basic');
        const run = await ctx.client
          .actor(actor.id)
          .call({ startUrl: 'https://example.com/' }, { waitSecs: 300 });
        ctx.observe('finished', run);
        expect(run.status).toBe('SUCCEEDED');
        const items = await ctx.client.run(run.id).dataset().listItems();
        ctx.observe('datasetItems', items.items);
        expect(items.items).toHaveLength(1);
        expect(items.items[0]).toMatchObject({ url: 'https://example.com/' });
        // The fixture handles exactly one request and the run succeeded.
        const queue = await settledQueue(
          ctx,
          () => ctx.client.run(run.id).requestQueue().get(),
          (q) => (q.handledRequestCount ?? 0) >= 1 && q.pendingRequestCount === 0
        );
        ctx.observe('requestQueue', queue);
      },
    },
    {
      id: 'run-sync',
      title: 'run-sync returns OUTPUT; run-sync-get-dataset-items returns the items',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');
        const sync = await ctx.http('POST', `/acts/${actor.id}/run-sync`, {
          body: { echo: 'sync' },
        });
        ctx.observe('runSync', {
          status: sync.status,
          contentType: sync.contentType,
          body: sync.body,
        });
        expect(sync.status).toBe(201);
        expect(sync.body).toEqual({ ok: true, echo: 'sync' });

        const items = await ctx.http('POST', `/acts/${actor.id}/run-sync-get-dataset-items`, {
          body: {},
          query: { format: 'json', clean: 1 },
        });
        ctx.observe('runSyncItems', {
          status: items.status,
          contentType: items.contentType,
          body: items.body,
        });
        expect(items.status).toBe(201);
        expect(items.body).toEqual([
          { n: 1, source: 'sdk' },
          { n: 2, source: 'sdk' },
        ]);

        const getSync = await ctx.http('GET', `/acts/${actor.id}/run-sync-get-dataset-items`, {
          query: { format: 'csv' },
        });
        ctx.observe('runSyncItemsGetCsv', {
          status: getSync.status,
          contentType: getSync.contentType,
          body: getSync.body,
        });

        const failing = await ctx.http('POST', `/acts/${actor.id}/run-sync`, {
          body: { fail: true },
        });
        ctx.observe('runSyncFailed', { status: failing.status, body: failing.body });
        expect(failing.status).toBeGreaterThanOrEqual(400);
      },
    },
    {
      id: 'state-transitions',
      title: 'abort, reboot, resurrect, metamorph and update obey the run state',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');

        // Finished run: abort and reboot are refused, resurrect is allowed.
        const done = await ctx.client.actor(actor.id).call({}, { waitSecs: 300 });
        expect(done.status).toBe('SUCCEEDED');
        await ctx.capture('abortFinished', () => ctx.client.run(done.id).abort());
        await ctx.capture('rebootFinished', () => ctx.client.run(done.id).reboot());
        await ctx.capture('metamorphFinished', () =>
          ctx.client.run(done.id).metamorph(actor.id, {})
        );
        const resurrected = await ctx.capture(
          'resurrectFinished',
          () => ctx.client.run(done.id).resurrect(),
          (r) => ({ status: r.status })
        );
        // A resurrected run is running again: stop it even if a check below fails.
        ctx.cleanup(() => ctx.client.run(done.id).abort());
        expectOk(resurrected);
        await waitForStatus(ctx, done.id, TERMINAL, 300_000);

        const updated = await ctx.capture(
          'updateStatusMessage',
          () => ctx.client.run(done.id).update({ statusMessage: 'contract says hi' }),
          (r) => ({ statusMessage: r.statusMessage })
        );
        expectOk(updated);

        // Running run: reboot and metamorph are allowed, then abort.
        const slow = await ctx.client.actor(actor.id).start({ sleepSecs: 120 });
        ctx.cleanup(() => ctx.client.run(slow.id).abort());
        await waitForStatus(ctx, slow.id, ['RUNNING'], 180_000);
        const reboot = await ctx.capture(
          'rebootRunning',
          () => ctx.client.run(slow.id).reboot(),
          (r) => ({ status: r.status })
        );
        expectOk(reboot);
        await sleep(2000);
        await waitForStatus(ctx, slow.id, ['RUNNING'], 180_000);
        const metamorph = await ctx.capture(
          'metamorphRunning',
          () => ctx.client.run(slow.id).metamorph(actor.id, { sleepSecs: 120 }),
          (r) => ({ status: r.status })
        );
        expectOk(metamorph);
        const aborted = await ctx.capture(
          'abortRunning',
          () => ctx.client.run(slow.id).abort(),
          abortOutcome
        );
        expectOk(aborted);
        expect(aborted.ok && abortOutcome(aborted.value).abortAccepted, 'abort answer status').toBe(
          true
        );
        const final = await waitForStatus(ctx, slow.id, TERMINAL);
        ctx.observe('finalAfterAbort', { status: final?.status });
        expect(final?.status).toBe('ABORTED');

        const gracefully = await ctx.client.actor(actor.id).start({ sleepSecs: 120 });
        ctx.cleanup(() => ctx.client.run(gracefully.id).abort());
        await waitForStatus(ctx, gracefully.id, ['RUNNING'], 180_000);
        const abortedGracefully = await ctx.capture(
          'abortGracefully',
          () => ctx.client.run(gracefully.id).abort({ gracefully: true }),
          abortOutcome
        );
        expectOk(abortedGracefully);
        expect(
          abortedGracefully.ok && abortOutcome(abortedGracefully.value).abortAccepted,
          'abort answer status'
        ).toBe(true);
        const finalGraceful = await waitForStatus(ctx, gracefully.id, TERMINAL);
        ctx.observe('finalAfterGracefulAbort', { status: finalGraceful?.status });
        expect(finalGraceful?.status).toBe('ABORTED');
      },
    },
    {
      id: 'charge',
      title: 'charging an event on a run of an Actor without pay-per-event pricing',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');
        const run = await ctx.client.actor(actor.id).start({ sleepSecs: 60 });
        ctx.cleanup(() => ctx.client.run(run.id).abort());
        await waitForStatus(ctx, run.id, ['RUNNING'], 180_000);
        await ctx.capture(
          'charge',
          () => ctx.client.run(run.id).charge({ eventName: 'contract-event', count: 1 }),
          () => ({})
        );
        await ctx.client.run(run.id).abort();
        await waitForStatus(ctx, run.id, TERMINAL);
      },
    },
    {
      id: 'ad-hoc-webhook-dispatch',
      title: 'an ad-hoc webhook on a run is dispatched when the run succeeds',
      requires: ['actors', 'webhook-delivery'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');
        const webhooks = [
          { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: ctx.config.webhookUrl },
        ];
        const run = await ctx.client.actor(actor.id).call({}, { waitSecs: 300, webhooks } as never);
        expect(run.status).toBe('SUCCEEDED');
        const dispatches = await ctx.eventually(
          () => ctx.client.webhookDispatches().list({ desc: true, limit: 20 }),
          (l) =>
            l.items.some(
              (d) => (d.eventData as { actorRunId?: string } | undefined)?.actorRunId === run.id
            ),
          60_000
        );
        const mine = dispatches.items.find(
          (d) => (d.eventData as { actorRunId?: string } | undefined)?.actorRunId === run.id
        );
        ctx.observe('dispatch', mine ?? null);
        expect(mine).toBeDefined();
      },
    },
  ],
  { afterAll: deleteSharedActors }
);
