// Contract-suite fixture Actor (Apify SDK). Kept small and deterministic:
// every run pushes the same items, writes the same OUTPUT and handles one
// request, so the answers recorded from Apify are reproducible elsewhere.
import { Actor } from 'apify';

await Actor.init();
const input = (await Actor.getInput()) ?? {};
console.log('contract-fixture: started');

if (input.sleepSecs) {
  await new Promise((resolve) => setTimeout(resolve, input.sleepSecs * 1000));
}

await Actor.pushData([
  { n: 1, source: 'sdk' },
  { n: 2, source: 'sdk' },
]);
await Actor.setValue('OUTPUT', { ok: true, echo: input.echo ?? null });

const queue = await Actor.openRequestQueue();
await queue.addRequest({
  url: 'https://example.com/contract-fixture',
  userData: { label: 'fixture' },
});
const request = await queue.fetchNextRequest();
if (request) await queue.markRequestHandled(request);

if (input.fail) {
  console.log('contract-fixture: failing on purpose');
  await Actor.fail('fixture asked to fail');
}

console.log('contract-fixture: done');
await Actor.exit();
