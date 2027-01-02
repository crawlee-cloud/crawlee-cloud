/**
 * Every route must be covered by the input robustness suite
 * (test/robustness/, `npm run test:robustness`), which needs the API running
 * against real infrastructure. This check needs neither, so it runs with the
 * unit tests: a new body route without a seed, or a path parameter without a
 * fixture, fails here and not only in the robustness job.
 *
 * The routes are collected from the same registration functions src/index.ts
 * calls. The robustness suite repeats this check on the routes of the real
 * process, which also has the few routes src/index.ts adds itself (/health,
 * /metrics).
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { API_BODY_LIMIT, configureHttp } from '../src/http-setup.js';
import { authRoutes } from '../src/routes/auth.js';
import { registerV2Routes } from '../src/routes/index.js';
import { registerHealthRoutes } from '../src/health.js';
import { checkInventory, type RouteEntry } from './robustness/inventory.js';

async function collectRoutes(): Promise<RouteEntry[]> {
  const app = Fastify({ bodyLimit: API_BODY_LIMIT });
  const routes: RouteEntry[] = [];
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) routes.push({ method, url: route.url });
  });
  await configureHttp(app);
  await authRoutes(app);
  await registerV2Routes(app);
  registerHealthRoutes(app);
  await app.ready();
  await app.close();
  return routes;
}

describe('input robustness route inventory', () => {
  it('covers every route the app registers', async () => {
    const routes = await collectRoutes();
    expect(routes.length).toBeGreaterThan(50);
    const problems = checkInventory(routes);
    // Tables in test/robustness/inventory.ts. A stale seed is not a failure
    // here: the real process has routes this in-process app lacks.
    expect({
      missingSeeds: problems.missingSeeds,
      unknownParams: problems.unknownParams,
      unsupportedMethods: problems.unsupportedMethods,
    }).toEqual({ missingSeeds: [], unknownParams: [], unsupportedMethods: [] });
  });

  it('flags a body route without a seed and a parameter without a fixture', () => {
    const problems = checkInventory([
      { method: 'POST', url: '/v2/new-thing' },
      { method: 'GET', url: '/v2/things/:thingId' },
      { method: 'TRACE', url: '/v2/x' },
    ]);
    expect(problems.missingSeeds).toEqual(['POST /v2/new-thing']);
    expect(problems.unknownParams).toEqual(['GET /v2/things/:thingId (:thingId)']);
    expect(problems.unsupportedMethods).toEqual(['TRACE /v2/x']);
    expect(problems.staleSeeds.length).toBeGreaterThan(0);
  });
});
