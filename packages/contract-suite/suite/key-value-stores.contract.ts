import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import { createKvStore } from './helpers.js';

defineContractSuite('key-value-stores', [
  {
    id: 'crud',
    title: 'create, get, update, list, delete a named store',
    async run(ctx) {
      const name = ctx.name('kv-crud');
      const created = await ctx.client.keyValueStores().getOrCreate(name);
      ctx.cleanup(() => ctx.client.keyValueStore(created.id).delete());
      ctx.observe('created', created);
      expect(created.name).toBe(name);

      const again = await ctx.client.keyValueStores().getOrCreate(name);
      expect(again.id).toBe(created.id);

      ctx.observe('get', await ctx.client.keyValueStore(created.id).get());
      await ctx.capture('getByName', () => ctx.client.keyValueStore(name).get());
      // Observed only: the golden decides (not certain enough to assert without one).

      const renamed = ctx.name('kv-crud-renamed');
      const updated = await ctx.capture('update', () =>
        ctx.client.keyValueStore(created.id).update({ name: renamed })
      );
      expect(updated.ok && updated.value.name).toBe(renamed);

      const list = await ctx.client.keyValueStores().list({ desc: true, limit: 50 });
      expect(list.items.some((s) => s.id === created.id)).toBe(true);
      ctx.observe('listShape', {
        keys: Object.keys(list).sort(),
        desc: list.desc,
        limit: list.limit,
      });

      await ctx.client.keyValueStore(created.id).delete();
      const gone = await ctx.client.keyValueStore(created.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
  {
    id: 'records',
    title: 'JSON, text and binary records: set, get, exists, content types, delete',
    async run(ctx) {
      const kv = await createKvStore(ctx, 'kv-records');
      const c = ctx.client.keyValueStore(kv.id);

      await c.setRecord({ key: 'json', value: { a: 1, list: [1, 2] } });
      const json = await c.getRecord('json');
      ctx.observe('json', json);
      expect(json?.value).toEqual({ a: 1, list: [1, 2] });
      expect(json?.contentType).toMatch(/^application\/json/);

      await c.setRecord({
        key: 'text',
        value: 'hello contract',
        contentType: 'text/plain; charset=utf-8',
      });
      const text = await c.getRecord('text');
      ctx.observe('text', text);
      expect(text?.value).toBe('hello contract');
      expect(text?.contentType).toMatch(/^text\/plain/);

      const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
      await c.setRecord({
        key: 'binary',
        value: bytes as never,
        contentType: 'application/octet-stream',
      });
      const bin = await c.getRecord('binary', { buffer: true } as never);
      ctx.observe('binaryContentType', bin?.contentType ?? null);
      expect(Buffer.from(bin?.value as unknown as Buffer).equals(bytes)).toBe(true);

      expect(await c.recordExists('json')).toBe(true);
      expect(await c.recordExists('nope')).toBe(false);
      const missing = await c.getRecord('nope');
      ctx.observe('missing', missing ?? null);
      expect(missing).toBeUndefined();

      const raw = await ctx.http('GET', `/key-value-stores/${kv.id}/records/json`);
      ctx.observe('rawJson', { status: raw.status, contentType: raw.contentType, body: raw.body });
      expect(raw.status).toBe(200);

      const rawMissing = await ctx.http('GET', `/key-value-stores/${kv.id}/records/nope`);
      ctx.observe('rawMissing', { status: rawMissing.status, body: rawMissing.body });
      expect(rawMissing.status).toBe(404);

      const head = await ctx.http('HEAD', `/key-value-stores/${kv.id}/records/text`);
      ctx.observe('headText', { status: head.status, contentType: head.contentType });

      const encodedKey = await ctx.http(
        'PUT',
        `/key-value-stores/${kv.id}/records/${encodeURIComponent('a b')}`,
        {
          rawBody: 'spaced',
          contentType: 'text/plain',
        }
      );
      ctx.observe('putEncodedRecordName', { status: encodedKey.status });

      await c.deleteRecord('json');
      expect(await c.recordExists('json')).toBe(false);
      const delMissing = await ctx.capture('deleteMissingRecord', () =>
        c.deleteRecord('never-existed')
      );
      ctx.observe('deleteMissingRecordOk', delMissing.ok);
    },
  },
  {
    id: 'list-keys',
    title: 'listKeys with limit, exclusiveStartKey, prefix and collection',
    async run(ctx) {
      const kv = await createKvStore(ctx, 'kv-keys');
      const c = ctx.client.keyValueStore(kv.id);
      for (const key of ['b2', 'a1', 'c1', 'a2', 'b1']) {
        await c.setRecord({ key, value: { key } });
      }

      const all = await c.listKeys();
      ctx.observe('all', all);
      expect(all.items.map((i) => i.key)).toEqual(['a1', 'a2', 'b1', 'b2', 'c1']);
      expect(all.isTruncated).toBe(false);

      const first = await c.listKeys({ limit: 2 });
      ctx.observe('limit2', first);
      expect(first.items.map((i) => i.key)).toEqual(['a1', 'a2']);
      expect(first.isTruncated).toBe(true);
      expect(first.nextExclusiveStartKey).toBe('a2');

      const next = await c.listKeys({ limit: 2, exclusiveStartKey: 'a2' });
      ctx.observe('afterA2', next);
      expect(next.items.map((i) => i.key)).toEqual(['b1', 'b2']);

      const prefixed = await c.listKeys({ prefix: 'b' });
      ctx.observe('prefixB', prefixed);
      expect(prefixed.items.map((i) => i.key)).toEqual(['b1', 'b2']);

      const coll = await ctx.http('GET', `/key-value-stores/${kv.id}/keys`, {
        query: { collection: 'none' },
      });
      ctx.observe('collectionUnknown', { status: coll.status, body: coll.body });
    },
  },
]);
