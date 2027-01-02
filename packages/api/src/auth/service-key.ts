/**
 * Name of the runner's service API key (created by setupRunnerApiKey in
 * src/setup.ts; the raw key reaches the runner through Redis). Requests
 * made with it are platform traffic: the authenticate middleware marks
 * them `serviceKey` and the rate limiter exempts them (src/rate-limit.ts).
 */
export const RUNNER_API_KEY_NAME = '__runner_service_key';
