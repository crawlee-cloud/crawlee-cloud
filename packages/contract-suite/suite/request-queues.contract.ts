import { expect } from 'vitest';
import { defineContractSuite } from '../src/harness.js';
import {
  createQueue,
  expectCursorPage,
  expectOk,
  expectRefused,
  rawRequestsPage,
  settledQueue,
} from './helpers.js';

const url = (n: number | string) => `https://example.com/contract/${String(n)}`;

defineContractSuite('request-queues', [
  {
    id: 'crud',
    title: 'create, get, update, list, delete a named queue',
    async run(ctx) {
      const name = ctx.name('rq-crud');
      const created = await ctx.client.requestQueues().getOrCreate(name);
      ctx.cleanup(() => ctx.client.requestQueue(created.id).delete());
      ctx.observe('created', created);
      expect(created.name).toBe(name);

      const again = await ctx.client.requestQueues().getOrCreate(name);
      expect(again.id).toBe(created.id);
      ctx.observe('get', await ctx.client.requestQueue(created.id).get());

      const renamed = ctx.name('rq-crud-renamed');
      const updated = await ctx.capture('update', () =>
        ctx.client.requestQueue(created.id).update({ name: renamed })
      );
      expect(updated.ok && updated.value.name).toBe(renamed);

      const list = await ctx.client.requestQueues().list({ desc: true, limit: 50 });
      expect(list.items.some((q) => q.id === created.id)).toBe(true);

      await ctx.client.requestQueue(created.id).delete();
      const gone = await ctx.client.requestQueue(created.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
  {
    id: 'requests',
    title: 'add (dedup), get with headers/userData/noRetry, update to handled, forefront, delete',
    async run(ctx) {
      const q = await createQueue(ctx, 'rq-requests');
      const c = ctx.client.requestQueue(q.id);

      const first = await c.addRequest({
        url: url(1),
        uniqueKey: 'one',
        method: 'POST',
        payload: '{"x":1}',
        headers: { 'X-Contract': 'yes' },
        userData: { label: 'first' },
        noRetry: true,
      } as never);
      ctx.observe('addFirst', first);
      expect(first.wasAlreadyPresent).toBe(false);
      expect(first.wasAlreadyHandled).toBe(false);

      const dup = await c.addRequest({ url: url(1), uniqueKey: 'one' });
      ctx.observe('addDuplicate', dup);
      expect(dup.requestId).toBe(first.requestId);
      expect(dup.wasAlreadyPresent).toBe(true);

      const got = await c.getRequest(first.requestId);
      ctx.observe('get', got);
      expect(got).toMatchObject({
        url: url(1),
        uniqueKey: 'one',
        method: 'POST',
        headers: { 'X-Contract': 'yes' },
        userData: { label: 'first' },
        noRetry: true,
      });

      const second = await c.addRequest({ url: url(2), uniqueKey: 'two' });
      const front = await c.addRequest({ url: url(0), uniqueKey: 'zero' }, { forefront: true });
      const head = await c.listHead({ limit: 10 });
      ctx.observe('head', head);
      expect(head.items[0]?.id).toBe(front.requestId);
      expect(head.items.map((i) => i.id)).toEqual([
        front.requestId,
        first.requestId,
        second.requestId,
      ]);

      const handled = await c.updateRequest({
        ...got!,
        handledAt: new Date().toISOString(),
      });
      ctx.observe('updateHandled', handled);
      const headAfter = await c.listHead({ limit: 10 });
      expect(headAfter.items.map((i) => i.id)).not.toContain(first.requestId);

      const readd = await c.addRequest({ url: url(1), uniqueKey: 'one' });
      ctx.observe('addHandled', readd);
      expect(readd.wasAlreadyHandled).toBe(true);

      await c.deleteRequest(second.requestId);
      const deleted = await c.getRequest(second.requestId);
      ctx.observe('getDeleted', deleted ?? null);
      expect(deleted).toBeUndefined();

      // At least the handled update must have reached the counters.
      ctx.observe(
        'queue',
        await settledQueue(
          ctx,
          () => c.get(),
          (s) => (s.handledRequestCount ?? 0) >= 1
        )
      );
    },
  },
  {
    id: 'batch',
    title:
      'batch add keeps headers and noRetry, reports duplicates; batch delete by id and uniqueKey',
    async run(ctx) {
      const q = await createQueue(ctx, 'rq-batch');
      const c = ctx.client.requestQueue(q.id);
      const reqs = [1, 2, 3].map((n) => ({
        url: url(n),
        uniqueKey: `b${String(n)}`,
        headers: { 'X-N': String(n) },
        noRetry: n === 2,
        userData: { n },
      }));
      const added = await c.batchAddRequests(reqs);
      ctx.observe('batchAdd', added);
      expect(added.processedRequests).toHaveLength(3);
      expect(added.unprocessedRequests).toHaveLength(0);

      for (const p of added.processedRequests) {
        const r = (await c.getRequest(p.requestId)) as
          | { uniqueKey?: string; headers?: unknown; noRetry?: boolean }
          | undefined;
        const n = Number(String(r?.uniqueKey).slice(1));
        expect.soft(r?.headers, `headers of ${String(r?.uniqueKey)}`).toEqual({ 'X-N': String(n) });
        expect.soft(Boolean(r?.noRetry), `noRetry of ${String(r?.uniqueKey)}`).toBe(n === 2);
      }

      const again = await c.batchAddRequests([reqs[0]!, { url: url(4), uniqueKey: 'b4' }] as never);
      ctx.observe('batchAddWithDuplicate', again);
      const dupe = again.processedRequests.find((p) => p.uniqueKey === 'b1');
      expect(dupe?.wasAlreadyPresent).toBe(true);

      const byId = added.processedRequests.find((p) => p.uniqueKey === 'b1')!.requestId;
      const del = await c.batchDeleteRequests([{ id: byId }, { uniqueKey: 'b2' }] as never);
      ctx.observe('batchDelete', del);
      expect(del.processedRequests).toHaveLength(2);
      expect(await c.getRequest(byId)).toBeUndefined();

      // apify-client splits large batches into chunks of 25, sends them
      // concurrently, and merges the results in completion order: sort them.
      const byKey = (a: { uniqueKey: string }, b: { uniqueKey: string }) =>
        a.uniqueKey.localeCompare(b.uniqueKey);
      const tooMany = await ctx.capture(
        'batchAddOver25',
        () =>
          c.batchAddRequests(
            Array.from({ length: 26 }, (_, i) => ({
              url: url(`x${String(i)}`),
              uniqueKey: `x${String(i)}`,
            }))
          ),
        (r) => ({
          processedRequests: [...r.processedRequests].sort(byKey),
          unprocessedRequests: [...r.unprocessedRequests].sort(byKey),
        })
      );
      expectOk(tooMany);
      // A refused chunk lands in unprocessedRequests, not in a rejection.
      if (tooMany.ok) {
        expect(tooMany.value.processedRequests).toHaveLength(26);
        expect(tooMany.value.unprocessedRequests).toHaveLength(0);
      }

      const rawOver = await ctx.http('POST', `/request-queues/${q.id}/requests/batch`, {
        body: Array.from({ length: 26 }, (_, i) => ({
          url: url(`y${String(i)}`),
          uniqueKey: `y${String(i)}`,
        })),
      });
      ctx.observe('rawBatchOver25', { status: rawOver.status, body: rawOver.body });
    },
  },
  {
    id: 'list-requests',
    title: 'list requests with limit and exclusiveStartId',
    async run(ctx) {
      const q = await createQueue(ctx, 'rq-list');
      const c = ctx.client.requestQueue(q.id);
      const ids: string[] = [];
      for (const n of [1, 2, 3, 4, 5]) {
        ids.push((await c.addRequest({ url: url(n), uniqueKey: `l${String(n)}` })).requestId);
      }

      // The list order is the server's (Apify orders by request id, which
      // it derives from uniqueKey), not insertion order, and no contract
      // fixes it: observe the items sorted by uniqueKey, and for the pages
      // only their sizes. The echoed exclusiveStartId is a server id that
      // the normaliser keeps as-is, so it is not observed either.
      const byUniqueKey = (a: { uniqueKey: string }, b: { uniqueKey: string }) =>
        a.uniqueKey.localeCompare(b.uniqueKey);
      const all = await c.listRequests({ limit: 100 });
      ctx.observe('all', { ...all, items: [...all.items].sort(byUniqueKey) });
      expect(all.items).toHaveLength(5);
      expect([...all.items.map((i) => i.id)].sort()).toEqual([...ids].sort());

      const page1 = await c.listRequests({ limit: 2 });
      ctx.observe('page1', { count: page1.items.length, limit: page1.limit });
      expect(page1.items).toHaveLength(2);

      // exclusiveStartId is the Apify wire form; apify-client 3.x dropped it, so
      // it goes over raw HTTP and stays covered on every client version.
      const raw2 = await ctx.http('GET', `/request-queues/${q.id}/requests`, {
        query: { limit: 2, exclusiveStartId: page1.items[1]!.id },
      });
      const page2 = rawRequestsPage(raw2);
      ctx.observe('page2', { count: page2.items.length, limit: page2.limit });
      expect(page2.items).toHaveLength(2);
      expect(page2.items.map((i) => i.id)).not.toContain(page1.items[0]!.id);
      expect(page2.items.map((i) => i.id)).not.toContain(page1.items[1]!.id);

      // The cursor form through the client, from page 1's nextCursor. Only the
      // size is observed: the cursor's contents are the server's.
      expect(page1.nextCursor, 'page 1 returned no nextCursor').toBeTruthy();
      const pageCursor = await c.listRequests({ limit: 2, cursor: page1.nextCursor });
      expectCursorPage(page1, pageCursor, page2);
      ctx.observe('pageCursor', { count: pageCursor.items.length, limit: pageCursor.limit });
    },
  },
  {
    id: 'locks',
    title: 'list-and-lock head, prolong, delete lock, unlock; lock ops check the owner clientKey',
    async run(ctx) {
      const q = await createQueue(ctx, 'rq-locks');
      const a = ctx.client.requestQueue(q.id, { clientKey: 'contract-client-a' });
      const b = ctx.client.requestQueue(q.id, { clientKey: 'contract-client-b' });
      for (const n of [1, 2, 3]) await a.addRequest({ url: url(n), uniqueKey: `k${String(n)}` });

      const locked = await a.listAndLockHead({ limit: 2, lockSecs: 60 });
      ctx.observe('listAndLock', locked);
      expect(locked.items).toHaveLength(2);
      expect(locked.lockSecs).toBe(60);
      const [r1, r2] = locked.items.map((i) => i.id) as [string, string];

      const headB = await b.listHead({ limit: 10 });
      ctx.observe('headSeenByOtherClient', headB);

      const lockedB = await b.listAndLockHead({ limit: 10, lockSecs: 60 });
      ctx.observe('otherClientLocks', lockedB);
      expect(lockedB.items.map((i) => i.id)).not.toContain(r1);
      expect(lockedB.items.map((i) => i.id)).not.toContain(r2);

      const prolonged = await ctx.capture('prolongByOwner', () =>
        a.prolongRequestLock(r1, { lockSecs: 120 })
      );
      expectOk(prolonged);

      const prolongOther = await ctx.capture('prolongByOtherClient', () =>
        b.prolongRequestLock(r1, { lockSecs: 120 })
      );
      expectRefused(prolongOther);

      const deleteOther = await ctx.capture('deleteLockByOtherClient', () =>
        b.deleteRequestLock(r1)
      );
      expectRefused(deleteOther);

      const deleteOwn = await ctx.capture('deleteLockByOwner', () => a.deleteRequestLock(r1));
      expectOk(deleteOwn);

      const unlocked = await ctx.capture('unlockRequests', () => a.unlockRequests());
      expectOk(unlocked);

      const headAfter = await b.listHead({ limit: 10 });
      ctx.observe('headAfterUnlock', headAfter);
      expect(headAfter.items.map((i) => i.id)).toContain(r2);

      const raw = await ctx.http('POST', `/request-queues/${q.id}/head/lock`, {
        query: { limit: 1 },
      });
      ctx.observe('lockWithoutLockSecs', { status: raw.status, body: raw.body });
    },
  },
]);
