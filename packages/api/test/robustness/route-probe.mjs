/**
 * Preloaded (`node --import`) into the API process the robustness suite
 * starts, so the route inventory comes from the real app (`dist/index.js`),
 * not from a copy of its registration code.
 *
 * Fastify publishes every new instance on the `fastify.initialization`
 * diagnostics channel before any route is added. This adds an `onRoute` hook
 * to it and, once the server is ready, writes every `METHOD url` pair to
 * $ROBUSTNESS_ROUTES_FILE as a JSON array.
 */
import { subscribe } from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';

const file = process.env.ROBUSTNESS_ROUTES_FILE;

if (file) {
  subscribe('fastify.initialization', ({ fastify }) => {
    const routes = [];
    fastify.addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) routes.push({ method, url: route.url });
    });
    fastify.addHook('onReady', (done) => {
      writeFileSync(file, JSON.stringify(routes));
      done();
    });
  });
}
