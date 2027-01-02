import { describe, expect, expectTypeOf, it } from 'vitest';
import * as protocol from '@crawlee-cloud/runner-protocol';
import type {
  ApifyRunStatus as ProtocolApifyRunStatus,
  RunStatus as ProtocolStatus,
  TerminalRunStatus as ProtocolTerminalStatus,
} from '@crawlee-cloud/runner-protocol';
import {
  APIFY_REQUIRED_KEYS,
  APIFY_RUN_STATUS,
  PROTOCOL_RUN_STATUSES,
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  TRANSITIONAL_RUN_STATUSES,
  isRunStatus,
  isTerminalRunStatus,
  listPage,
  missingApifyKeys,
  protocolRunStatusesFor,
  toApifyRunStatus,
  type ProtocolRunStatus,
  type RunStatus,
  type TerminalRunStatus,
} from '../src/helpers.js';

describe('listPage', () => {
  it('builds the envelope, count from the items', () => {
    const page = listPage(['a', 'b'], { total: 7, offset: 2, limit: 2, desc: true });
    expect(page).toEqual({
      total: 7,
      count: 2,
      offset: 2,
      limit: 2,
      desc: true,
      items: ['a', 'b'],
    });
    // The order every list answered with before the builder existed.
    expect(Object.keys(page)).toEqual(['total', 'count', 'offset', 'limit', 'desc', 'items']);
  });

  it('counts an empty page as 0 whatever the total', () => {
    expect(listPage([], { total: 3, offset: 10, limit: 5, desc: false })).toMatchObject({
      count: 0,
      total: 3,
    });
  });

  it('has every key apify-client 3 requires of a list', () => {
    expect(
      missingApifyKeys('listPage', listPage([], { total: 0, offset: 0, limit: 1, desc: false }))
    ).toEqual([]);
  });
});

describe('run statuses and the runner protocol', () => {
  it('lists the same internal statuses as the protocol, in its order', () => {
    expect([...PROTOCOL_RUN_STATUSES]).toEqual(protocol.RUN_STATUSES);
    expectTypeOf<ProtocolRunStatus>().toEqualTypeOf<ProtocolStatus>();
  });

  it('maps every internal status as the protocol does', () => {
    expect(APIFY_RUN_STATUS).toEqual(protocol.APIFY_STATUS);
    for (const s of PROTOCOL_RUN_STATUSES) {
      expect(toApifyRunStatus(s), s).toBe(protocol.toApifyStatus(s));
    }
  });

  it("uses the protocol's Apify statuses, and reaches each of them", () => {
    expectTypeOf<RunStatus>().toEqualTypeOf<ProtocolApifyRunStatus>();
    expect(new Set(Object.values(APIFY_RUN_STATUS))).toEqual(new Set(RUN_STATUSES));
  });

  it('maps terminal to terminal and nothing else to terminal', () => {
    for (const s of PROTOCOL_RUN_STATUSES) {
      expect(isTerminalRunStatus(toApifyRunStatus(s)), s).toBe(protocol.isTerminal(s));
    }
    expect(protocol.TERMINAL_STATUSES.map(toApifyRunStatus).sort()).toEqual(
      [...TERMINAL_RUN_STATUSES].sort()
    );
    expectTypeOf<TerminalRunStatus>().toEqualTypeOf<
      (typeof APIFY_RUN_STATUS)[ProtocolTerminalStatus]
    >();
  });

  it('round-trips each Apify status through the statuses that read as it', () => {
    for (const status of RUN_STATUSES) {
      const internal = protocolRunStatusesFor(status);
      expect(internal.length, status).toBeGreaterThan(0);
      for (const s of internal) expect(toApifyRunStatus(s)).toBe(status);
    }
    expect(protocolRunStatusesFor('READY')).toEqual(['QUEUED', 'LEASED', 'STARTING']);
    expect(protocolRunStatusesFor('RUNNING')).toEqual(['RUNNING', 'LOST']);
    expect(protocolRunStatusesFor('TIMED-OUT')).toEqual(['TIMED_OUT']);
  });

  it('agrees with the protocol on which Apify statuses a client may ask for', () => {
    for (const status of RUN_STATUSES) {
      const parsed = protocol.parseRequestedStatus(status);
      expect(parsed, status).not.toBeNull();
      expect(toApifyRunStatus(parsed)).toBe(status);
    }
  });

  it('classifies statuses', () => {
    expect(RUN_STATUSES.filter(isTerminalRunStatus)).toEqual([...TERMINAL_RUN_STATUSES]);
    expect(RUN_STATUSES.filter((s) => !isTerminalRunStatus(s))).toEqual([
      'READY',
      'RUNNING',
      ...TRANSITIONAL_RUN_STATUSES,
    ]);
    expect(isRunStatus('TIMED-OUT')).toBe(true);
    expect(isRunStatus('TIMED_OUT')).toBe(false);
    expect(isTerminalRunStatus('RUNNING')).toBe(false);
    expect(isTerminalRunStatus('nope')).toBe(false);
  });
});

describe('missingApifyKeys', () => {
  it('lists absent and undefined keys, in the spec order', () => {
    expect(missingApifyKeys('requestLock', {})).toEqual(['lockExpiresAt']);
    expect(
      missingApifyKeys('queueRequest', { id: 'a', uniqueKey: undefined, url: 'https://x' })
    ).toEqual(['uniqueKey']);
  });

  it('counts null as present (the key is there)', () => {
    expect(missingApifyKeys('requestLock', { lockExpiresAt: null })).toEqual([]);
  });

  it('reports every key for a non-object', () => {
    expect(missingApifyKeys('userMe', null)).toEqual(['username']);
    expect(missingApifyKeys('requestLock', 'x')).toEqual(['lockExpiresAt']);
  });

  it('has no duplicate keys in any list', () => {
    for (const [shape, keys] of Object.entries(APIFY_REQUIRED_KEYS)) {
      expect(new Set(keys).size, shape).toBe(keys.length);
    }
  });
});
