import { expect } from 'vitest';
import type { DownloadItemsFormat } from 'apify-client';
import { defineContractSuite } from '../src/harness.js';
import { createDataset, datasetWithItems } from './helpers.js';

const ten = Array.from({ length: 10 }, (_, i) => ({ n: i + 1, label: `item-${String(i + 1)}` }));

/** Every list-items format, with the content-type media type Apify documents for it. */
const FORMATS: { format: `${DownloadItemsFormat}`; check: (body: unknown) => void }[] = [
  {
    format: 'json',
    check: (b) => expect(Array.isArray(b)).toBe(true),
  },
  {
    format: 'jsonl',
    check: (b) => {
      const lines = String(b).trim().split('\n');
      expect(lines).toHaveLength(3);
      expect(JSON.parse(lines[0]!)).toMatchObject({ n: 1 });
    },
  },
  {
    format: 'csv',
    check: (b) => {
      const lines = String(b).trim().split(/\r?\n/);
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain('n');
      expect(lines[0]).toContain('label');
    },
  },
  { format: 'html', check: (b) => expect(String(b)).toMatch(/<table/i) },
  {
    format: 'xml',
    check: (b) => {
      expect(String(b)).toContain('<items>');
      expect(String(b)).toContain('<item>');
    },
  },
  { format: 'rss', check: (b) => expect(String(b)).toMatch(/<rss/i) },
  {
    format: 'xlsx',
    // An xlsx file is a zip archive: it starts with "PK\x03\x04".
    check: (b) => expect(b).toMatchObject({ binary: true, magic: '504b0304' }),
  },
];

defineContractSuite('datasets', [
  {
    id: 'crud',
    title: 'create, get, update (PUT), list, delete a named dataset',
    async run(ctx) {
      const name = ctx.name('ds-crud');
      const created = await ctx.client.datasets().getOrCreate(name);
      ctx.cleanup(() => ctx.client.dataset(created.id).delete());
      ctx.observe('created', created);
      expect(created.name).toBe(name);
      expect(created.itemCount).toBe(0);

      const again = await ctx.client.datasets().getOrCreate(name);
      expect(again.id).toBe(created.id);

      const got = await ctx.client.dataset(created.id).get();
      ctx.observe('get', got);
      expect(got?.id).toBe(created.id);

      await ctx.capture('getByName', () => ctx.client.dataset(name).get());
      // Observed only: the golden decides (not certain enough to assert without one).

      const renamed = ctx.name('ds-crud-renamed');
      const updated = await ctx.capture('update', () =>
        ctx.client.dataset(created.id).update({ name: renamed })
      );
      expect(updated.ok && updated.value.name).toBe(renamed);

      const list = await ctx.client.datasets().list({ desc: true, limit: 50 });
      expect(list.items.some((d) => d.id === created.id)).toBe(true);
      ctx.observe('listShape', {
        keys: Object.keys(list).sort(),
        desc: list.desc,
        limit: list.limit,
        offset: list.offset,
      });

      await ctx.client.dataset(created.id).delete();
      const gone = await ctx.client.dataset(created.id).get();
      ctx.observe('getAfterDelete', gone ?? null);
      expect(gone).toBeUndefined();
    },
  },
  {
    id: 'push-and-statistics',
    title: 'push one item, many items and a JSON string; itemCount and statistics',
    async run(ctx) {
      const ds = await createDataset(ctx, 'ds-push');
      const client = ctx.client.dataset(ds.id);
      await client.pushItems({ n: 1 });
      await client.pushItems([{ n: 2 }, { n: 3 }]);
      await client.pushItems(JSON.stringify([{ n: 4 }, { n: 5, extra: true }]));
      const after = await ctx.eventually(
        () => client.get(),
        (d) => d?.itemCount === 5
      );
      ctx.observe('dataset', after);
      expect(after?.itemCount).toBe(5);

      const { items } = await client.listItems();
      expect(items.map((i) => i.n)).toEqual([1, 2, 3, 4, 5]);

      await ctx.capture('statistics', () => client.getStatistics());
      const pushEmpty = await ctx.capture('pushEmptyArray', () => client.pushItems([]));
      ctx.observe('pushEmptyArrayOk', pushEmpty.ok);
      const invalid = await ctx.http('POST', `/datasets/${ds.id}/items`, {
        rawBody: '{not json',
        contentType: 'application/json',
      });
      ctx.observe('pushInvalidJson', { status: invalid.status, body: invalid.body });
      expect(invalid.status).toBe(400);
    },
  },
  {
    id: 'list-items-pagination',
    title: 'offset, limit, desc and the pagination headers',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-page', ten);
      const c = ctx.client.dataset(ds.id);

      const all = await c.listItems();
      ctx.observe('all', {
        total: all.total,
        count: all.count,
        offset: all.offset,
        limit: all.limit,
        desc: all.desc,
      });
      expect(all.total).toBe(10);
      expect(all.count).toBe(10);
      expect(all.offset).toBe(0);

      const page = await c.listItems({ offset: 2, limit: 3 });
      ctx.observe('offset2limit3', page);
      expect(page.items.map((i) => i.n)).toEqual([3, 4, 5]);
      expect(page.total).toBe(10);
      expect(page.count).toBe(3);
      expect(page.offset).toBe(2);
      expect(page.limit).toBe(3);

      const desc = await c.listItems({ desc: true, limit: 2 });
      ctx.observe('descLimit2', desc);
      expect(desc.items.map((i) => i.n)).toEqual([10, 9]);

      const descOffset = await c.listItems({ desc: true, offset: 8 });
      expect(descOffset.items.map((i) => i.n)).toEqual([2, 1]);

      const past = await c.listItems({ offset: 50 });
      ctx.observe('pastEnd', past);
      expect(past.items).toEqual([]);
      expect(past.total).toBe(10);

      const raw = await ctx.http('GET', `/datasets/${ds.id}/items`, {
        query: { offset: 1, limit: 2 },
      });
      ctx.observe('rawHeaders', {
        status: raw.status,
        contentType: raw.contentType,
        headers: raw.headers,
      });
      expect(raw.headers['x-apify-pagination-total']).toBe('10');
      expect(raw.headers['x-apify-pagination-offset']).toBe('1');
      expect(raw.headers['x-apify-pagination-limit']).toBe('2');
    },
  },
  {
    id: 'list-items-fields-omit',
    title: 'fields projects and orders, omit drops',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-fields', [
        { a: 1, b: 2, c: 3, nested: { x: 1 } },
        { a: 4, b: 5, c: 6, nested: { x: 2 } },
      ]);
      const c = ctx.client.dataset(ds.id);

      const fields = await c.listItems({ fields: ['c', 'a'] });
      ctx.observe('fieldsCA', fields.items);
      expect(fields.items).toEqual([
        { c: 3, a: 1 },
        { c: 6, a: 4 },
      ]);

      const omit = await c.listItems({ omit: ['b', 'nested'] });
      ctx.observe('omitBNested', omit.items);
      expect(omit.items).toEqual([
        { a: 1, c: 3 },
        { a: 4, c: 6 },
      ]);

      const both = await c.listItems({ fields: ['a', 'b'], omit: ['b'] });
      ctx.observe('fieldsAndOmit', both.items);

      const missing = await c.listItems({ fields: ['zzz'] });
      ctx.observe('fieldsMissing', missing.items);
    },
  },
  {
    id: 'list-items-clean',
    title: 'skipHidden, skipEmpty and clean',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-clean', [{ a: 1, '#debug': 'x' }, {}, { a: 2 }]);
      const c = ctx.client.dataset(ds.id);
      ctx.observe('dataset', await c.get());

      const hidden = await c.listItems({ skipHidden: true });
      ctx.observe('skipHidden', hidden.items);
      expect(hidden.items).toEqual([{ a: 1 }, {}, { a: 2 }]);

      const empty = await c.listItems({ skipEmpty: true });
      ctx.observe('skipEmpty', empty.items);
      expect(empty.items).toEqual([{ a: 1, '#debug': 'x' }, { a: 2 }]);

      const clean = await c.listItems({ clean: true });
      ctx.observe('clean', { items: clean.items, total: clean.total, count: clean.count });
      expect(clean.items).toEqual([{ a: 1 }, { a: 2 }]);
    },
  },
  {
    id: 'list-items-unwind-flatten',
    title: 'unwind (array and object fields) and flatten',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-unwind', [
        { name: 'a', parts: [{ p: 1 }, { p: 2 }], meta: { x: 1, deep: { z: 2 } } },
        { name: 'b', parts: { p: 3 }, meta: { x: 3 } },
        { name: 'c', meta: { x: 4 } },
      ]);
      const c = ctx.client.dataset(ds.id);

      const unwound = await c.listItems({ unwind: 'parts' });
      ctx.observe('unwindParts', unwound.items);
      expect(unwound.items).toContainEqual(expect.objectContaining({ name: 'a', p: 1 }));
      expect(unwound.items).toContainEqual(expect.objectContaining({ name: 'a', p: 2 }));
      expect(unwound.items).toContainEqual(expect.objectContaining({ name: 'b', p: 3 }));

      const flat = await c.listItems({ flatten: ['meta'] });
      ctx.observe('flattenMeta', flat.items);
      expect(flat.items[0]).toHaveProperty(['meta.x'], 1);

      const both = await c.listItems({ unwind: 'parts', fields: ['name', 'p'] });
      ctx.observe('unwindWithFields', both.items);

      // Parameters observed only (their exact semantics come from the golden).
      for (const [label, query] of [
        ['simplified', { simplified: 1 }],
        ['skipFailedPages', { skipFailedPages: 1 }],
        ['unwindMultiple', { unwind: 'parts,meta' }],
        ['viewUnknown', { view: 'no-such-view' }],
      ] as const) {
        const r = await ctx.http('GET', `/datasets/${ds.id}/items`, { query });
        ctx.observe(label, { status: r.status, body: r.body });
      }
    },
  },
  {
    id: 'download-formats',
    title: 'all 7 list-items formats: status, content type, body',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-formats', [
        { n: 1, label: 'one' },
        { n: 2, label: 'two' },
        { n: 3, label: 'three' },
      ]);
      const failures: string[] = [];
      for (const { format, check } of FORMATS) {
        const r = await ctx.http('GET', `/datasets/${ds.id}/items`, { query: { format } });
        ctx.observe(format, {
          status: r.status,
          contentType: r.contentType,
          contentDisposition: r.contentDisposition,
          body: r.body,
        });
        if (r.status !== 200) failures.push(`${format}: status ${String(r.status)}`);
        try {
          check(r.body);
        } catch (e) {
          failures.push(`${format}: ${(e as Error).message.split('\n')[0]}`);
        }
        try {
          const buf = await ctx.client.dataset(ds.id).downloadItems(format as DownloadItemsFormat);
          if (!buf.length) failures.push(`${format}: apify-client downloadItems returned no bytes`);
        } catch (e) {
          failures.push(`${format}: apify-client downloadItems threw ${(e as Error).message}`);
        }
      }
      expect.soft(failures).toEqual([]);
      const unknown = await ctx.http('GET', `/datasets/${ds.id}/items`, {
        query: { format: 'yaml' },
      });
      ctx.observe('unknownFormat', { status: unknown.status, body: unknown.body });
    },
  },
  {
    id: 'download-options',
    title: 'delimiter, bom, skipHeaderRow, xmlRoot, xmlRow, attachment',
    async run(ctx) {
      const ds = await datasetWithItems(ctx, 'ds-dlopts', [
        { n: 1, label: 'one' },
        { n: 2, label: 'two' },
      ]);
      const get = async (label: string, query: Record<string, string | number | boolean>) => {
        const r = await ctx.http('GET', `/datasets/${ds.id}/items`, { query });
        ctx.observe(label, {
          status: r.status,
          contentType: r.contentType,
          contentDisposition: r.contentDisposition,
          body: r.body,
        });
        expect.soft(r.status, label).toBe(200);
        return String(r.body);
      };

      const semi = await get('csvDelimiter', { format: 'csv', delimiter: ';' });
      expect.soft(semi.split(/\r?\n/)[0]).toContain(';');

      const bom = await get('csvBom', { format: 'csv', bom: 1 });
      expect.soft(bom.charCodeAt(0)).toBe(0xfeff);

      const noBom = await get('jsonNoBom', { format: 'json', bom: 0 });
      expect.soft(noBom.charCodeAt(0)).not.toBe(0xfeff);

      const noHeader = await get('csvSkipHeaderRow', { format: 'csv', skipHeaderRow: 1 });
      expect.soft(noHeader.trim().split(/\r?\n/)).toHaveLength(2);

      const xml = await get('xmlRootRow', { format: 'xml', xmlRoot: 'rows', xmlRow: 'row' });
      expect.soft(xml).toContain('<rows>');
      expect.soft(xml).toContain('<row>');

      const att = await ctx.http('GET', `/datasets/${ds.id}/items`, {
        query: { format: 'csv', attachment: 1 },
      });
      ctx.observe('attachment', { status: att.status, contentDisposition: att.contentDisposition });
      expect.soft(att.contentDisposition ?? '').toMatch(/^attachment/);

      await get('csvFieldsDesc', { format: 'csv', fields: 'label', desc: 1 });
      await get('jsonlOmitOffset', { format: 'jsonl', omit: 'label', offset: 1 });
    },
  },
]);
