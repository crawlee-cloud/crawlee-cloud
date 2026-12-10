import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import {
  cleanupIfCreated,
  createFixtureActor,
  fixtureVersion,
  expectOk,
  expectRefused,
} from './helpers.js';

defineContractSuite('actors', [
  {
    id: 'crud',
    title: 'create, get (by id and username~name), update, list, delete an Actor',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'act-crud');
      ctx.observe('created', actor);
      expect(actor.name).toBe(ctx.name('act-crud'));
      expect(actor.isPublic).toBe(false);

      const got = await ctx.client.actor(actor.id).get();
      ctx.observe('get', got);
      expect(got?.id).toBe(actor.id);

      const me = await ctx.client.user('me').get();
      const byName = await ctx.capture('getByUsernameName', () =>
        ctx.client.actor(`${me.username}~${actor.name}`).get()
      );
      expect(byName.ok && byName.value?.id).toBe(actor.id);

      const updated = await ctx.capture('update', () =>
        ctx.client
          .actor(actor.id)
          .update({ title: 'Contract fixture', description: 'Contract suite fixture' })
      );
      expect(updated.ok && updated.value.title).toBe('Contract fixture');

      const mine = await ctx.client.actors().list({ my: true, desc: true, limit: 100 });
      expect(mine.items.some((a) => a.id === actor.id)).toBe(true);
      ctx.observe(
        'listItemShape',
        mine.items.find((a) => a.id === actor.id)
      );

      await ctx.client.actor(actor.id).delete();
      const gone = await ctx.client.actor(actor.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();

      const dupName = await ctx.capture('createInvalidName', () =>
        ctx.client.actors().create({ name: 'Not A Valid Name!' })
      );
      cleanupIfCreated(ctx, dupName, (id) => ctx.client.actor(id).delete());
      expectRefused(dupName);
    },
  },
  {
    id: 'versions-and-env-vars',
    title: 'list, get, create, update, delete versions and their environment variables',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'act-versions');
      const a = ctx.client.actor(actor.id);

      const list = await a.versions().list();
      ctx.observe('list', list);
      expect(list.items.map((v) => v.versionNumber)).toEqual(['0.0']);

      ctx.observe('get', await a.version('0.0').get());

      const created = await ctx.capture('create', () =>
        a.versions().create({ ...fixtureVersion('sdk-basic', '0.1'), buildTag: 'beta' } as never)
      );
      expect(created.ok && created.value.versionNumber).toBe('0.1');

      const updated = await ctx.capture('update', () =>
        a.version('0.1').update({ buildTag: 'next' } as never)
      );
      expect(updated.ok && updated.value.buildTag).toBe('next');

      const env = a.version('0.1').envVars();
      await ctx.capture('envCreate', () =>
        env.create({ name: 'CONTRACT_PLAIN', value: 'plain', isSecret: false })
      );
      await ctx.capture('envList', () => env.list());
      const envGet = await ctx.capture('envGet', () =>
        a.version('0.1').envVar('CONTRACT_PLAIN').get()
      );
      expect(envGet.ok && envGet.value?.value).toBe('plain');
      await ctx.capture('envUpdate', () =>
        a
          .version('0.1')
          .envVar('CONTRACT_PLAIN')
          .update({ name: 'CONTRACT_PLAIN', value: 'changed' })
      );
      await ctx.capture('envDelete', () => a.version('0.1').envVar('CONTRACT_PLAIN').delete());

      await ctx.capture('delete', () => a.version('0.1').delete());
      const gone = await a.version('0.1').get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
  {
    id: 'builds-list-empty',
    title: 'a new Actor has no builds; the user build list answers',
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'act-nobuilds');
      const builds = await ctx.client.actor(actor.id).builds().list();
      ctx.observe('actorBuilds', builds);
      expect(builds.items).toEqual([]);
      const userBuilds = await ctx.capture(
        'userBuildsShape',
        () => ctx.client.builds().list({ limit: 1 }),
        (l) => ({ keys: Object.keys(l).sort() })
      );
      expectOk(userBuilds);
      const missing = await ctx.client.build('nonexistent-build-id').get();
      ctx.observe('missingBuild', missing ?? null);
      expect(missing).toBeUndefined();
    },
  },
  {
    id: 'build',
    title: 'build a SOURCE_FILES version, wait for it, read the build and its log',
    requires: ['actors'],
    async run(ctx) {
      const actor = await createFixtureActor(ctx, 'act-build');
      const started = await ctx.client.actor(actor.id).build('0.0', { tag: 'latest' });
      ctx.observe('started', { status: started.status, actId: started.actId });
      const done = await ctx.client.build(started.id).waitForFinish({ waitSecs: 600 });
      ctx.observe('finished', done);
      expect(done.status).toBe('SUCCEEDED');
      const log = await ctx.client.build(done.id).log().get();
      expect(typeof log).toBe('string');
      const list = await ctx.client.actor(actor.id).builds().list();
      expect(list.items.map((b) => b.id)).toContain(done.id);
      const def = await ctx.capture('defaultBuild', async () =>
        (await ctx.client.actor(actor.id).defaultBuild()).get()
      );
      expectOk(def);
    },
  },
]);
