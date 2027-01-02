/**
 * Observations that are whole API objects, and the contract shape each must
 * have: every key apify-client 3 requires (`APIFY_REQUIRED_KEYS` in
 * `@crawlee-cloud/contract`). The harness checks them after each scenario,
 * against the target and against Apify while recording (so a key the
 * contract calls required that Apify itself lacks fails the recording), and
 * a unit test checks the committed goldens.
 */
import { missingApifyKeys, type ApifyShape } from '@crawlee-cloud/contract/helpers';

/** `<resource>/<scenario>` → observation label → shape. */
export const OBSERVED_SHAPES: Readonly<Record<string, Readonly<Record<string, ApifyShape>>>> = {
  'actors/crud': { created: 'actor', get: 'actor' },
  'actors/versions-and-env-vars': { get: 'actorVersion' },
  'datasets/crud': { created: 'dataset', get: 'dataset' },
  'key-value-stores/crud': { created: 'keyValueStore', get: 'keyValueStore' },
  'request-queues/crud': { created: 'requestQueue', get: 'requestQueue' },
  'request-queues/requests': {
    addFirst: 'requestRegistration',
    addDuplicate: 'requestRegistration',
    get: 'queueRequest',
  },
  'schedules/crud-with-actions': { created: 'schedule', get: 'schedule' },
  'webhooks/crud': { created: 'webhook', get: 'webhook' },
};

/**
 * One line per required key an observation lacks, for the scenario's
 * labels that are API objects. A label the scenario didn't observe is
 * reported too: a renamed label must not switch the check off.
 */
export function shapeMismatches(
  resource: string,
  scenario: string,
  observation: Readonly<Record<string, unknown>>
): string[] {
  const shapes = OBSERVED_SHAPES[`${resource}/${scenario}`] ?? {};
  return Object.entries(shapes).flatMap(([label, shape]) => {
    if (!(label in observation)) return [`${label}: not observed`];
    return missingApifyKeys(shape, observation[label]).map(
      (key) => `${label}: no "${key}" (required of ${shape})`
    );
  });
}
