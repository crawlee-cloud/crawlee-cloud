import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import {
  builtFixtureActor,
  cleanupIfCreated,
  createFixtureActor,
  deleteSharedActors,
  expectOk,
  expectRefused,
} from './helpers.js';

defineContractSuite(
  'tasks',
  [
    {
      id: 'crud',
      title: 'create, get, update, input get/update, list, delete an Actor task',
      async run(ctx) {
        const actor = await createFixtureActor(ctx, 'task-actor');
        const name = ctx.name('task-crud');
        const task = await ctx.client.tasks().create({
          actId: actor.id,
          name,
          input: { echo: 'from-task' },
          options: { memoryMbytes: 256, timeoutSecs: 120, build: 'latest' },
        });
        ctx.cleanup(() => ctx.client.task(task.id).delete());
        ctx.observe('created', task);
        expect(task.name).toBe(name);
        expect(task.actId).toBe(actor.id);

        ctx.observe('get', await ctx.client.task(task.id).get());

        const updated = await ctx.capture('update', () =>
          ctx.client
            .task(task.id)
            .update({ title: 'Contract task', options: { memoryMbytes: 512 } })
        );
        expectOk(updated);

        const input = await ctx.capture('getInput', () => ctx.client.task(task.id).getInput());
        expect(input.ok && input.value).toEqual({ echo: 'from-task' });

        const newInput = await ctx.capture('updateInput', () =>
          ctx.client.task(task.id).updateInput({ echo: 'changed' })
        );
        expectOk(newInput);
        expect(await ctx.client.task(task.id).getInput()).toEqual({ echo: 'changed' });

        const list = await ctx.client.tasks().list({ desc: true, limit: 100 });
        expect(list.items.some((t) => t.id === task.id)).toBe(true);
        ctx.observe(
          'listItemShape',
          list.items.find((t) => t.id === task.id)
        );

        await ctx.client.task(task.id).delete();
        const gone = await ctx.client.task(task.id).get();
        ctx.observe('getAfterDelete', gone ?? null);
        expect(gone).toBeUndefined();

        const bad = await ctx.capture('createForMissingActor', () =>
          ctx.client.tasks().create({ actId: 'nonexistent-actor-id', name: ctx.name('task-bad') })
        );
        cleanupIfCreated(ctx, bad, (id) => ctx.client.task(id).delete());
        expectRefused(bad);
      },
    },
    {
      id: 'run',
      title: 'run a task: its input reaches the Actor, the run lists under the task',
      requires: ['actors'],
      async run(ctx) {
        const actor = await builtFixtureActor(ctx, 'sdk-basic');
        const task = await ctx.client.tasks().create({
          actId: actor.id,
          name: ctx.name('task-run'),
          input: { echo: 'task-input' },
        });
        ctx.cleanup(() => ctx.client.task(task.id).delete());

        const run = await ctx.client.task(task.id).call(undefined, { waitSecs: 300 });
        ctx.observe('run', run);
        expect(run.status).toBe('SUCCEEDED');
        expect(run.actorTaskId).toBe(task.id);
        const output = await ctx.client
          .keyValueStore(run.defaultKeyValueStoreId)
          .getRecord('OUTPUT');
        expect(output?.value).toEqual({ ok: true, echo: 'task-input' });

        const runs = await ctx.client.task(task.id).runs().list();
        expect(runs.items.map((r) => r.id)).toContain(run.id);
        const last = await ctx.client.task(task.id).lastRun().get();
        expect(last?.id).toBe(run.id);

        const override = await ctx.client
          .task(task.id)
          .call({ echo: 'override' }, { waitSecs: 300 });
        const out2 = await ctx.client
          .keyValueStore(override.defaultKeyValueStoreId)
          .getRecord('OUTPUT');
        expect(out2?.value).toEqual({ ok: true, echo: 'override' });
      },
    },
  ],
  { afterAll: deleteSharedActors }
);
