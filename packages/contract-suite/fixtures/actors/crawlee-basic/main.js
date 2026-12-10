// Contract-suite fixture Actor (Crawlee). Crawls one page with
// CheerioCrawler through the platform's default request queue and dataset.
import { Actor } from 'apify';
import { CheerioCrawler } from 'crawlee';

await Actor.init();
const input = (await Actor.getInput()) ?? {};
const startUrl = input.startUrl ?? 'https://example.com/';

const crawler = new CheerioCrawler({
  maxRequestsPerCrawl: 1,
  async requestHandler({ request, $ }) {
    await Actor.pushData({ url: request.url, title: $('title').text().trim() });
  },
});
await crawler.run([startUrl]);
await Actor.setValue('OUTPUT', { ok: true });
await Actor.exit();
