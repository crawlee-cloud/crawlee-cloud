/**
 * Negative table for validateMessage. The table is generated from every key of
 * SHAPES, so a message type added later is covered without editing this file.
 */
import { describe, expect, it } from 'vitest';
import { MAX_TIMER_MS } from '../src/constants.js';
import {
  MAX_ID_LENGTH,
  MAX_LIST_LENGTH,
  MAX_STATUS_MESSAGE_LENGTH,
  SHAPES,
  validateMessage,
} from '../src/validate.js';

type Shape = Record<string, (v: unknown) => boolean>;
const shapes = SHAPES as Record<string, Shape>;
const types = Object.keys(shapes);

// Known-good values, tried in order to build a valid message from each field's own check.
const GOOD: unknown[] = [
  'id-1',
  1,
  'RUNNING',
  true,
  [],
  { slots: 1, memoryMb: 1 },
  [{ runId: 'r', epoch: 1 }],
  { kind: 'lease', runId: 'r' },
];
const WRONG: Array<[string, unknown]> = [
  ['number', 1],
  ['string', 'x'],
  ['array', []],
  ['object', {}],
  ['null', null],
  ['boolean', false],
];

function goodValue(type: string, field: string): unknown {
  const check = shapes[type][field];
  for (const v of GOOD) if (check(v)) return v;
  throw new Error(`no known-good value for ${type}.${field}; extend GOOD`);
}

function validMessage(type: string): Record<string, unknown> {
  const msg: Record<string, unknown> = { type };
  for (const field of Object.keys(shapes[type])) {
    if (!shapes[type][field](undefined)) msg[field] = goodValue(type, field);
  }
  return msg;
}

const required = (type: string): string[] =>
  Object.keys(shapes[type]).filter((f) => !shapes[type][f](undefined));
const idFields = (type: string): string[] =>
  Object.keys(shapes[type]).filter((f) => {
    const c = shapes[type][f];
    return c('a') && !c('') && !c('__proto__');
  });

const CONN = ['runnerId', 'connectionId'];
// Declared independently of SHAPES, so a shape that loses a required or id check fails here.
// A new message type fails the key-equality test until it is declared.
const EXPECTED_REQUIRED: Record<string, string[]> = {
  'api.create_run': ['runId'],
  'api.abort': ['runId'],
  'api.metamorph': ['runId'],
  'api.reboot': ['runId'],
  'api.set_status': ['runId', 'status'],
  'api.drain': ['runnerId'],
  'api.resume': ['runnerId'],
  'api.release_queue': ['queueName'],
  'host.runner_enrolled': ['runnerId'],
  'host.mark_unrecoverable': ['runId', 'reason'],
  'host.prune_runs': ['finishedBefore'],
  'host.runner_removed': ['runnerId'],
  'api.resurrect_run': ['runId'],
  'runner.hello': [...CONN, 'instanceId', 'capacity', 'labels', 'leases'],
  'runner.ping': CONN,
  'runner.metrics': [...CONN, 'leases'],
  'runner.accept': [...CONN, 'runId', 'epoch'],
  'runner.metamorphed': [...CONN, 'runId', 'epoch', 'n'],
  'runner.rebooted': [...CONN, 'runId', 'epoch', 'n'],
  'runner.decline': [...CONN, 'runId', 'epoch'],
  'runner.run_status': [...CONN, 'runId', 'epoch', 'seq', 'status'],
  'runner.drained': CONN,
  'runner.queue_open': [...CONN, 'runId', 'epoch', 'queueName'],
  'runner.disconnected': CONN,
  'timer.fired': ['timer'],
};
const EXPECTED_ID_FIELDS: Record<string, string[]> = {
  'api.create_run': ['runId', 'retryOf', 'lineageId'],
  'api.abort': ['runId'],
  'api.metamorph': ['runId'],
  'api.reboot': ['runId'],
  'api.set_status': ['runId', 'status'],
  'api.drain': ['runnerId'],
  'api.resume': ['runnerId'],
  'api.release_queue': ['queueName'],
  'host.runner_enrolled': ['runnerId'],
  'host.mark_unrecoverable': ['runId'],
  'host.prune_runs': [],
  'host.runner_removed': ['runnerId'],
  'api.resurrect_run': ['runId', 'retryOf', 'lineageId'],
  'runner.hello': [...CONN, 'instanceId'],
  'runner.ping': CONN,
  'runner.metrics': CONN,
  'runner.accept': [...CONN, 'runId'],
  'runner.metamorphed': [...CONN, 'runId'],
  'runner.rebooted': [...CONN, 'runId'],
  'runner.decline': [...CONN, 'runId'],
  'runner.run_status': [...CONN, 'runId'],
  'runner.drained': CONN,
  'runner.queue_open': [...CONN, 'runId', 'queueName'],
  'runner.disconnected': CONN,
  'timer.fired': [],
};
const sorted = (a: string[]): string[] => [...a].sort();

describe('validateMessage negative table (generated from SHAPES)', () => {
  it('covers every message type, declared independently', () => {
    expect(sorted(Object.keys(EXPECTED_REQUIRED))).toEqual(sorted(types));
    expect(sorted(Object.keys(EXPECTED_ID_FIELDS))).toEqual(sorted(types));
    expect(types.length).toBe(Object.keys(EXPECTED_REQUIRED).length);
  });

  it.each(types)('%s: required and id fields match the declaration', (type) => {
    expect(sorted(required(type))).toEqual(sorted(EXPECTED_REQUIRED[type] ?? []));
    expect(sorted(idFields(type))).toEqual(sorted(EXPECTED_ID_FIELDS[type] ?? []));
  });

  describe.each(types)('%s', (type) => {
    it('accepts the generated valid message and unknown extra fields', () => {
      const msg = validMessage(type);
      expect(validateMessage(msg)).toBeNull();
      expect(validateMessage({ ...msg, somethingNew: { a: 1 }, extra: [1] })).toBeNull();
    });

    it.each(required(type))('rejects when "%s" is missing, naming the field', (field) => {
      const msg = validMessage(type);
      delete msg[field];
      const err = validateMessage(msg);
      expect(err).not.toBeNull();
      expect(err).toContain(`"${field}"`);
      expect(err).toContain(type);
    });

    it.each(Object.keys(shapes[type]))('rejects wrong types for "%s"', (field) => {
      const check = shapes[type][field];
      let rejected = 0;
      for (const [, bad] of WRONG) {
        if (check(bad)) continue; // a type this field legitimately accepts
        rejected++;
        const err = validateMessage({ ...validMessage(type), [field]: bad });
        expect(err).toContain(`"${field}"`);
      }
      expect(rejected).toBeGreaterThan(0);
    });

    it.each(idFields(type))('id field "%s": length bounds, empty and __proto__', (field) => {
      const base = validMessage(type);
      expect(validateMessage({ ...base, [field]: 'a'.repeat(MAX_ID_LENGTH) })).toBeNull();
      expect(validateMessage({ ...base, [field]: 'a'.repeat(MAX_ID_LENGTH + 1) })).toContain(
        `"${field}"`
      );
      expect(validateMessage({ ...base, [field]: '' })).toContain(`"${field}"`);
      expect(validateMessage({ ...base, [field]: '__proto__' })).toContain(`"${field}"`);
    });
  });
});

describe('validateMessage edge cases', () => {
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'type %s is an unknown type and does not throw',
    (type) => {
      expect(validateMessage({ type })).toBe(`unknown message type: ${type}`);
    }
  );

  it('rejects a non-string type', () => {
    for (const t of [undefined, null, 1, {}, [], { toString: 1 }]) {
      expect(validateMessage({ type: t })).toBe('message type must be a string');
    }
  });

  it('truncates a very long unknown type in the error', () => {
    const err = validateMessage({ type: 'x'.repeat(10_000) });
    expect(err.length).toBeLessThan(MAX_ID_LENGTH + 50);
  });

  it.each([null, undefined, [], [{ type: 'api.abort', runId: 'r' }], 'api.abort', 7, true])(
    'non-object input %j is rejected without throwing',
    (input) => {
      expect(validateMessage(input)).toBe('message must be an object');
    }
  );

  it('accepts statusMessage and reason up to the limit only', () => {
    const status = {
      ...validMessage('runner.run_status'),
    };
    expect(
      validateMessage({ ...status, statusMessage: 'x'.repeat(MAX_STATUS_MESSAGE_LENGTH) })
    ).toBeNull();
    expect(
      validateMessage({ ...status, statusMessage: 'x'.repeat(MAX_STATUS_MESSAGE_LENGTH + 1) })
    ).toContain('"statusMessage"');
    const unrec = validMessage('host.mark_unrecoverable');
    expect(validateMessage({ ...unrec, reason: 'x'.repeat(MAX_STATUS_MESSAGE_LENGTH) })).toBeNull();
    expect(
      validateMessage({ ...unrec, reason: 'x'.repeat(MAX_STATUS_MESSAGE_LENGTH + 1) })
    ).toContain('"reason"');
  });

  it('bounds lists (labels, leases) at MAX_LIST_LENGTH', () => {
    const hello = validMessage('runner.hello');
    const labels = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`);
    const leases = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ runId: `r${i}`, epoch: 1 }));
    expect(MAX_LIST_LENGTH).toBe(1024);
    expect(validateMessage({ ...hello, labels: labels(MAX_LIST_LENGTH) })).toBeNull();
    expect(validateMessage({ ...hello, labels: labels(MAX_LIST_LENGTH + 1) })).toContain(
      '"labels"'
    );
    expect(validateMessage({ ...hello, leases: leases(MAX_LIST_LENGTH) })).toBeNull();
    const metrics = validMessage('runner.metrics');
    expect(validateMessage({ ...metrics, leases: leases(MAX_LIST_LENGTH) })).toBeNull();
    expect(validateMessage({ ...metrics, leases: leases(MAX_LIST_LENGTH + 1) })).toContain(
      '"leases"'
    );
    expect(validateMessage({ ...hello, leases: leases(MAX_LIST_LENGTH + 1) })).toContain(
      '"leases"'
    );
    const create = validMessage('api.create_run');
    expect(validateMessage({ ...create, labels: labels(MAX_LIST_LENGTH + 1) })).toContain(
      '"labels"'
    );
  });

  it('rejects bad entries inside lists and bad nested ids', () => {
    const hello = validMessage('runner.hello');
    expect(validateMessage({ ...hello, labels: ['ok', ''] })).toContain('"labels"');
    expect(validateMessage({ ...hello, labels: ['__proto__'] })).toContain('"labels"');
    expect(validateMessage({ ...hello, leases: [{ runId: '__proto__', epoch: 1 }] })).toContain(
      '"leases"'
    );
    expect(validateMessage({ ...hello, leases: [{ runId: 'r', epoch: -1 }] })).toContain(
      '"leases"'
    );
    expect(validateMessage({ ...hello, leases: [null] })).toContain('"leases"');
    expect(validateMessage({ ...hello, capacity: { slots: 1 } })).toContain('"capacity"');
    expect(validateMessage({ ...hello, capabilities: { proxyGateway: 'yes' } })).toContain(
      '"capabilities"'
    );
    expect(validateMessage({ ...hello, capabilities: { somethingNew: 'ok' } })).toBeNull();
    const timer = { type: 'timer.fired' };
    expect(validateMessage({ ...timer, timer: { kind: 'offline', runnerId: '' } })).toContain(
      '"timer"'
    );
    expect(validateMessage({ ...timer, timer: { kind: 'offline', runnerId: 'x' } })).toBeNull();
    expect(validateMessage({ ...timer, timer: { kind: 'lease', runId: '__proto__' } })).toContain(
      '"timer"'
    );
    expect(validateMessage({ ...timer, timer: { kind: 'bogus', runId: 'r' } })).toContain(
      '"timer"'
    );
  });

  it('rejects seq 0, bad epochs, bad status and oversize timers', () => {
    const status = validMessage('runner.run_status');
    expect(validateMessage({ ...status, seq: 1 })).toBeNull();
    expect(validateMessage({ ...status, seq: 0 })).toContain('"seq"');
    expect(validateMessage({ ...status, seq: 1.5 })).toContain('"seq"');
    expect(validateMessage({ ...status, epoch: 0 })).toBeNull();
    expect(validateMessage({ ...status, epoch: -1 })).toContain('"epoch"');
    expect(validateMessage({ ...status, epoch: 1.5 })).toContain('"epoch"');
    expect(validateMessage({ ...status, epoch: Number.NaN })).toContain('"epoch"');
    expect(validateMessage({ ...status, epoch: Infinity })).toContain('"epoch"');
    expect(validateMessage({ ...status, status: 'PENDING' })).toContain('"status"');
    const create = validMessage('api.create_run');
    expect(validateMessage({ ...create, timeoutMs: MAX_TIMER_MS })).toBeNull();
    expect(validateMessage({ ...create, timeoutMs: null })).toBeNull();
    expect(validateMessage({ ...create, timeoutMs: MAX_TIMER_MS + 1 })).toContain('"timeoutMs"');
    expect(validateMessage({ ...create, timeoutMs: -1 })).toContain('"timeoutMs"');
  });

  it('does not pollute Object.prototype from a JSON-parsed __proto__ key', () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"x":1},"type":"api.abort","runId":"r"}');
    expect(validateMessage(parsed)).toBeNull();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('x');
  });
});
