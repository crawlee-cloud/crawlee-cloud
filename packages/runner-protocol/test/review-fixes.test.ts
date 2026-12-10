// Regression tests for the PR #177 review findings.
import { describe, expect, it } from 'vitest';
import { Sim } from './sim.js';

describe('a stop sent while the runner is disconnected', () => {
  for (const kind of ['abort', 'timeout'] as const) {
    it(`${kind}: is sent again on hello, and the run ends`, () => {
      const s = new Sim();
      s.enroll('r1');
      const e = s.startRun('x', 'r1', kind === 'timeout' ? { timeoutMs: 60_000 } : {});
      s.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: s.conn('r1') });
      if (kind === 'abort') s.send({ type: 'api.abort', runId: 'x' });
      else s.advance(61_000);
      expect(s.run('x').status).toBe(kind === 'abort' ? 'ABORTING' : 'TIMING_OUT');
      const m = s.mark();
      s.hello('r1', { conn: 'c2', leases: [{ runId: 'x', epoch: e }] });
      expect(s.sent('r1', 'abort', m)).toEqual([
        { type: 'abort', runId: 'x', epoch: e, reason: kind === 'abort' ? 'user' : 'timeout' },
      ]);
      // Metrics on the live socket don't repeat it.
      const m2 = s.mark();
      s.metrics('r1', [{ runId: 'x', epoch: e }]);
      expect(s.sent('r1', 'abort', m2)).toHaveLength(0);
      s.report('x', 'r1', e, 2, 'FAILED');
      expect(s.run('x').status).toBe(kind === 'abort' ? 'ABORTED' : 'TIMED_OUT');
    });
  }
});
