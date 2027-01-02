/**
 * Logs Routes Tests
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';

const TEST_USER = { id: 'test-user-id', email: 'test@example.com', role: 'user' };

// Mock authenticate middleware
vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: { user?: { id: string; email: string; role: string } }) => {
    request.user = { ...TEST_USER };
  },
}));

import { logsRoutes } from '../src/routes/logs.js';

const mockQuery = vi.fn();
vi.mock('../src/db/index.js', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

vi.mock('../src/storage/redis.js', () => ({
  redis: {
    rpush: vi.fn(),
    ltrim: vi.fn(),
    expire: vi.fn(),
    publish: vi.fn(),
    lrange: vi.fn(),
    llen: vi.fn(),
  },
}));

// Import the mocked redis after vi.mock to get access to the mock functions
import { redis } from '../src/storage/redis.js';

describe('Logs Routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await logsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockQuery.mockReset();
    vi.mocked(redis.rpush).mockReset();
    vi.mocked(redis.ltrim).mockReset();
    vi.mocked(redis.expire).mockReset();
    vi.mocked(redis.publish).mockReset();
    vi.mocked(redis.lrange).mockReset();
    vi.mocked(redis.llen).mockReset();
  });

  describe('POST /actor-runs/:runId/logs', () => {
    it('should append log entry for owned run', async () => {
      // Run exists and belongs to user
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      vi.mocked(redis.rpush).mockResolvedValue(1);
      vi.mocked(redis.ltrim).mockResolvedValue('OK');
      vi.mocked(redis.publish).mockResolvedValue(1);

      const response = await app.inject({
        method: 'POST',
        url: '/actor-runs/run-1/logs',
        payload: {
          message: 'Test log message',
          level: 'INFO',
        },
      });

      expect(response.statusCode).toBe(201);

      // Verify ownership check
      expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('user_id = $2'), [
        'run-1',
        TEST_USER.id,
      ]);

      // Verify log was stored
      expect(redis.rpush).toHaveBeenCalledWith(
        'logs:run-1',
        expect.stringContaining('Test log message')
      );

      // Every write must refresh the 24h TTL: for a never-claimed run this
      // POST can be the key's FIRST write, and without the expire the key
      // is immortal (runner-side writers uphold the same invariant).
      expect(redis.expire).toHaveBeenCalledWith('logs:run-1', 86400);
    });

    it('should return 404 for run owned by another user', async () => {
      // Run not found (doesn't belong to current user)
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/actor-runs/other-users-run/logs',
        payload: {
          message: 'Trying to write logs',
        },
      });

      expect(response.statusCode).toBe(404);
      expect(redis.rpush).not.toHaveBeenCalled();
    });

    it('should use default values for optional fields', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      vi.mocked(redis.rpush).mockResolvedValue(1);
      vi.mocked(redis.ltrim).mockResolvedValue('OK');
      vi.mocked(redis.publish).mockResolvedValue(1);

      const response = await app.inject({
        method: 'POST',
        url: '/actor-runs/run-1/logs',
        payload: {
          message: 'Log without level',
        },
      });

      expect(response.statusCode).toBe(201);

      // Verify default level is INFO
      const logCall = vi.mocked(redis.rpush).mock.calls[0];
      const logEntry = JSON.parse(logCall[1] as string);
      expect(logEntry.level).toBe('INFO');
      expect(logEntry.message).toBe('Log without level');
      expect(logEntry.timestamp).toBeDefined();
    });
  });

  describe('POST /actor-runs/:runId/logs with a body that is not an object', () => {
    // With the production error handler, so a ZodError answers 400.
    let strictApp: FastifyInstance;

    beforeAll(async () => {
      const { configureHttp } = await import('../src/http-setup.js');
      strictApp = Fastify();
      await configureHttp(strictApp);
      await strictApp.register(logsRoutes);
      await strictApp.ready();
    });

    afterAll(async () => {
      await strictApp.close();
    });

    // Found by the input robustness suite (#217): these reached the
    // destructuring of request.body and answered 500.
    it.each([
      ['no body', undefined],
      ['null', 'null'],
      ['an array', '[]'],
      ['a number', '42'],
    ])('answers %s with a 400 and stores nothing', async (_name, payload) => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      const response = await strictApp.inject({
        method: 'POST',
        url: '/actor-runs/run-1/logs',
        ...(payload !== undefined
          ? { payload, headers: { 'content-type': 'application/json' } }
          : {}),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { type: 'validation_error' } });
      expect(redis.rpush).not.toHaveBeenCalled();
    });
  });

  describe('GET /actor-runs/:runId/logs', () => {
    it('should get logs for owned run', async () => {
      // Run exists and belongs to user
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      // total of 2 lines stored — both fit in the default page
      vi.mocked(redis.llen).mockResolvedValue(2);
      vi.mocked(redis.lrange).mockResolvedValue([
        JSON.stringify({ timestamp: '2024-01-01T00:00:00Z', level: 'INFO', message: 'Log 1' }),
        JSON.stringify({ timestamp: '2024-01-01T00:00:01Z', level: 'INFO', message: 'Log 2' }),
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/actor-runs/run-1/logs',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(2);
      expect(body.data.items[0].message).toBe('Log 1');
      expect(body.data.total).toBe(2);
    });

    it('should return 404 for run owned by another user', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/actor-runs/other-users-run/logs',
      });

      expect(response.statusCode).toBe(404);
      expect(redis.lrange).not.toHaveBeenCalled();
      expect(redis.llen).not.toHaveBeenCalled();
    });

    it('should support pagination parameters', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      // 100 stored lines so the requested offset=10,limit=50 page (rows 10-59)
      // fits inside `stop = min(total - 1, offset + limit - 1)` clamp.
      vi.mocked(redis.llen).mockResolvedValue(100);
      vi.mocked(redis.lrange).mockResolvedValue([
        JSON.stringify({ timestamp: '2024-01-01T00:00:00Z', level: 'INFO', message: 'Log' }),
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/actor-runs/run-1/logs?offset=10&limit=50',
      });

      expect(response.statusCode).toBe(200);
      expect(redis.lrange).toHaveBeenCalledWith('logs:run-1', 10, 59);

      const body = JSON.parse(response.body);
      expect(body.data.offset).toBe(10);
      expect(body.data.limit).toBe(50);
      expect(body.data.total).toBe(100);
    });

    it('should default to limit=500 from offset 0', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      // 600 stored — page slice is rows 0..499
      vi.mocked(redis.llen).mockResolvedValue(600);
      vi.mocked(redis.lrange).mockResolvedValue([]);

      const response = await app.inject({
        method: 'GET',
        url: '/actor-runs/run-1/logs',
      });

      expect(response.statusCode).toBe(200);
      // Default: limit=500, offset=0 → stop = min(599, 499) = 499
      expect(redis.lrange).toHaveBeenCalledWith('logs:run-1', 0, 499);

      const body = JSON.parse(response.body);
      expect(body.data.offset).toBe(0);
      expect(body.data.limit).toBe(500);
    });

    // apify-client serializes booleans as 1/0, so tail=1 must behave like tail=true.
    it.each(['true', '1'])('tail=%s returns the LAST `limit` lines', async (tail) => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-1' }] });
      // 23,481 lines stored — tail with limit=500 should fetch rows 22981..23480
      vi.mocked(redis.llen).mockResolvedValue(23_481);
      vi.mocked(redis.lrange).mockResolvedValue([]);

      const response = await app.inject({
        method: 'GET',
        url: `/actor-runs/run-1/logs?tail=${tail}&limit=500`,
      });

      expect(response.statusCode).toBe(200);
      expect(redis.lrange).toHaveBeenCalledWith('logs:run-1', 22_981, 23_480);
      const body = JSON.parse(response.body);
      expect(body.data.offset).toBe(22_981);
      expect(body.data.total).toBe(23_481);
    });
  });

  describe('GET /actor-runs/:runId/log (Apify-compat alias)', () => {
    // Apify's documented public endpoint is `/log` (singular), returning plain
    // text. We expose `/logs/raw` as the canonical name and `/log` as the alias
    // so apify-client and tooling targeting api.apify.com work unchanged when
    // pointed at a self-hosted instance.

    it('returns plain text and matches /logs/raw output line-for-line', async () => {
      mockQuery.mockResolvedValue({ rows: [{ id: 'run-1' }] });
      vi.mocked(redis.llen).mockResolvedValue(2);
      vi.mocked(redis.lrange).mockResolvedValue([
        JSON.stringify({ timestamp: '2026-05-02T10:00:00Z', level: 'INF', message: 'hello' }),
        JSON.stringify({ timestamp: '2026-05-02T10:00:01Z', level: 'INF', message: 'world' }),
      ]);

      const aliasResponse = await app.inject({ method: 'GET', url: '/actor-runs/run-1/log' });
      vi.mocked(redis.lrange).mockResolvedValue([
        JSON.stringify({ timestamp: '2026-05-02T10:00:00Z', level: 'INF', message: 'hello' }),
        JSON.stringify({ timestamp: '2026-05-02T10:00:01Z', level: 'INF', message: 'world' }),
      ]);
      const canonicalResponse = await app.inject({
        method: 'GET',
        url: '/actor-runs/run-1/logs/raw',
      });

      expect(aliasResponse.statusCode).toBe(200);
      expect(canonicalResponse.statusCode).toBe(200);
      expect(aliasResponse.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(aliasResponse.body).toBe(canonicalResponse.body);
      expect(aliasResponse.body).toContain('2026-05-02T10:00:00Z INF hello');
    });

    it('404s on a run the user does not own — same gate as the canonical route', async () => {
      mockQuery.mockResolvedValue({ rows: [] }); // ownership check fails

      const response = await app.inject({ method: 'GET', url: '/actor-runs/foreign/log' });

      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body)).toMatchObject({
        error: { type: 'record-not-found' },
      });
    });
  });
});
