import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import { cleanupIfCreated, createFixtureActor, expectRefused } from './helpers.js';

defineContractSuite('schedules', [
  {
    id: 'crud-with-actions',
    title:
      'create a disabled schedule with RUN_ACTOR and RUN_ACTOR_TASK actions; get, update, list, log, delete',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'sched-actor');
      const task = await ctx.client
        .tasks()
        .create({ actId: actor.id, name: ctx.name('sched-task') });
      ctx.cleanup(() => ctx.client.task(task.id).delete());

      const name = ctx.name('sched');
      const created = await ctx.client.schedules().create({
        name,
        // Never fires while the test runs: disabled, and once a year.
        cronExpression: '0 0 1 1 *',
        isEnabled: false,
        isExclusive: true,
        timezone: 'UTC',
        description: 'Contract suite schedule',
        actions: [
          {
            type: 'RUN_ACTOR',
            actorId: actor.id,
            runInput: {
              body: '{"echo":"scheduled"}',
              contentType: 'application/json; charset=utf-8',
            },
            runOptions: { build: 'latest', memoryMbytes: 256, timeoutSecs: 60 },
          },
          { type: 'RUN_ACTOR_TASK', actorTaskId: task.id },
        ],
      } as never);
      ctx.cleanup(() => ctx.client.schedule(created.id).delete());
      ctx.observe('created', created);
      expect(created.name).toBe(name);
      expect(created.isEnabled).toBe(false);
      expect(created.actions).toHaveLength(2);
      for (const a of created.actions) expect.soft(a).toHaveProperty('id');
      expect(created.actions.map((a) => a.type)).toEqual(['RUN_ACTOR', 'RUN_ACTOR_TASK']);

      ctx.observe('get', await ctx.client.schedule(created.id).get());

      const updated = await ctx.capture('update', () =>
        ctx.client
          .schedule(created.id)
          .update({ cronExpression: '0 0 2 1 *', description: 'changed' })
      );
      expect(updated.ok && updated.value.cronExpression).toBe('0 0 2 1 *');
      expect(updated.ok && updated.value.actions).toHaveLength(2);

      const list = await ctx.client.schedules().list({ desc: true, limit: 100 });
      expect(list.items.some((s) => s.id === created.id)).toBe(true);
      ctx.observe(
        'listItemShape',
        list.items.find((s) => s.id === created.id)
      );

      await ctx.capture('log', () => ctx.client.schedule(created.id).getLog());

      const badCron = await ctx.capture('createBadCron', () =>
        ctx.client.schedules().create({
          name: ctx.name('sched-bad'),
          cronExpression: 'not a cron',
          isEnabled: false,
          actions: [{ type: 'RUN_ACTOR', actorId: actor.id }],
        } as never)
      );
      cleanupIfCreated(ctx, badCron, (id) => ctx.client.schedule(id).delete());
      expectRefused(badCron);

      await ctx.client.schedule(created.id).delete();
      const gone = await ctx.client.schedule(created.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
]);
