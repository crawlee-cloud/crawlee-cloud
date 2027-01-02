// Unit tests for the comparison logic: node --test tests/upgrade/lib/
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareExact, compareMigration } from './db.mjs';
import {
  classify,
  diffJson,
  idMatches,
  pathMatches,
  stableStringify,
  stripPaths,
} from './diff.mjs';

test('stableStringify ignores key order', () => {
  assert.equal(
    stableStringify({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } }),
    stableStringify({ a: { c: [3, { e: 0, f: 1 }], d: 2 }, b: 1 })
  );
});

test('diffJson reports added, removed and changed leaves with paths', () => {
  const d = diffJson(
    { data: { items: [{ id: 'a', x: 1 }], gone: true } },
    { data: { items: [{ id: 'a', x: 2 }, { id: 'b' }], desc: true } }
  );
  assert.deepEqual(d, [
    { path: 'data.desc', kind: 'added', new: true },
    { path: 'data.gone', kind: 'removed', old: true },
    { path: 'data.items.0.x', kind: 'changed', old: 1, new: 2 },
    { path: 'data.items.1', kind: 'added', new: { id: 'b' } },
  ]);
  assert.deepEqual(diffJson({ a: 1 }, { a: 1 }), []);
  assert.deepEqual(diffJson(null, {}), [{ path: '$', kind: 'changed', old: null, new: {} }]);
  assert.deepEqual(diffJson([], {}), [{ path: '$', kind: 'changed', old: [], new: {} }]);
});

test('pathMatches: * is one segment, ** any number', () => {
  assert.ok(pathMatches('body.data.items.*.id', 'body.data.items.3.id'));
  assert.ok(!pathMatches('body.data.items.*.id', 'body.data.items.id'));
  assert.ok(!pathMatches('body.data.items.*.id', 'body.data.items.3.meta.id'));
  assert.ok(pathMatches('body.data.**.consoleUrl', 'body.data.consoleUrl'));
  assert.ok(pathMatches('body.data.**.consoleUrl', 'body.data.items.0.consoleUrl'));
  assert.ok(!pathMatches('body.data.**.consoleUrl', 'body.data.items.0.consoleUrlX'));
  assert.ok(pathMatches('**', 'status'));
});

test('idMatches: * is any run of characters, the rest literal', () => {
  assert.ok(idMatches('run-get-*', 'run-get-timed-out'));
  assert.ok(idMatches('*', 'x'));
  assert.ok(!idMatches('run-get-*', 'runs-list'));
  assert.ok(!idMatches('a.b', 'aXb'));
});

test('stripPaths drops volatile leaves only', () => {
  const v = { body: { data: { accessedAt: 1, id: 'x', items: [{ accessedAt: 2, n: 1 }] } } };
  assert.deepEqual(stripPaths(v, ['body.**.accessedAt']), {
    body: { data: { id: 'x', items: [{ n: 1 }] } },
  });
});

test('classify explains, rejects and reports stale entries', () => {
  const diffs = [
    { request: 'run-get-ready', path: 'body.data.meta', kind: 'added' },
    { request: 'run-get-ready', path: 'body.data.status', kind: 'changed' },
  ];
  const intended = [
    { request: ['runs-list', 'run-get-*'], path: 'body.data.**.meta', kind: 'added', reason: 'r' },
    { request: '*', path: 'body.data.meta', kind: 'removed', reason: 'wrong kind' },
    { request: 'nothing', path: '**', reason: 'stale' },
  ];
  const c = classify(diffs, intended);
  assert.deepEqual(
    c.explained.map((d) => d.path),
    ['body.data.meta']
  );
  assert.deepEqual(
    c.unexplained.map((d) => d.path),
    ['body.data.status']
  );
  assert.deepEqual(
    c.stale.map((e) => e.reason),
    ['wrong kind', 'stale']
  );
});

const table = (columns, rows, pk = ['id']) => ({
  pk,
  columns,
  rowCount: rows.length,
  hash: stableStringify(rows),
  rows: Object.fromEntries(rows.map((r) => [pk.map((k) => r[k]).join('|'), r])),
});

test('compareMigration: losses are never explainable', () => {
  const before = {
    tables: {
      t: table(
        ['id', 'a'],
        [
          { id: '1', a: 1 },
          { id: '2', a: 2 },
        ]
      ),
      gone: table(['id'], []),
    },
    sequences: { s: { lastValue: '5', isCalled: true } },
  };
  const after = {
    tables: { t: table(['id'], [{ id: '1' }]) },
    sequences: {},
  };
  const { problems } = compareMigration(before, after, [
    { table: 't', column: 'a', kind: 'values-changed' },
  ]);
  assert.deepEqual(problems.sort(), [
    'column t.a was dropped',
    'row t[2] was lost',
    'sequence s was dropped',
    'table gone was dropped (0 rows lost)',
  ]);
});

test('compareMigration: additions and changes need an entry, entries must match', () => {
  const before = {
    tables: { t: table(['id', 'a'], [{ id: '1', a: 1 }]) },
    sequences: {},
  };
  const after = {
    tables: {
      t: table(
        ['id', 'a', 'b'],
        [
          { id: '1', a: 2, b: null },
          { id: '2', a: 0, b: 'x' },
        ]
      ),
      n: table(['id'], [{ id: 'z' }]),
    },
    sequences: {},
  };
  assert.deepEqual(compareMigration(before, after, []).problems, [
    'column t.b was added (not in intended-changes.json)',
    't[1].a changed: 1 -> 2',
    '1 row(s) added to t: 2',
    'table n was added (not in intended-changes.json)',
  ]);
  const intended = [
    { table: 't', column: 'b', kind: 'column-added', existingRows: null },
    { table: 't', column: 'a', kind: 'values-changed' },
    { table: 't', kind: 'rows-added' },
    { table: 'n', kind: 'table-added' },
    { table: 'other', kind: 'table-added' },
  ];
  const r = compareMigration(before, after, intended);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.stale, [{ table: 'other', kind: 'table-added' }]);

  const wrongDefault = compareMigration(before, after, [
    { ...intended[0], existingRows: 'x' },
    ...intended.slice(1),
  ]);
  assert.deepEqual(wrongDefault.problems, [
    't[1].b is null on an existing row, intended-changes.json says "x"',
  ]);
});

test('compareExact: any change at all is reported', () => {
  const a = { tables: { t: table(['id'], [{ id: '1' }]) }, sequences: { s: { lastValue: '1' } } };
  assert.deepEqual(compareExact(a, a), []);
  const b = { tables: { t: table(['id'], [{ id: '2' }]) }, sequences: { s: { lastValue: '2' } } };
  assert.deepEqual(compareExact(a, b), ['table t changed (rows: 1, 2)', 'sequence state changed']);
});
