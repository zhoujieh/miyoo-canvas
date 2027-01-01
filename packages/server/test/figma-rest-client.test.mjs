// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFigmaRestClient, parseRetryAfterSeconds } from '../src/domains/surfaces/figma/figma-rest-client.mjs';

describe('figma-rest-client', () => {
  it('fetches depth=2 file summary and counts frames (including inside sections) and sections', async () => {
    /** @type {string[]} */
    const seenUrls = [];
    const fetchImpl = async (/** @type {any} */ url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify({
        name: 'Shop Design System',
        lastModified: '2026-12-30T00:00:00Z',
        document: {
          children: [
            {
              id: '0:1',
              name: 'Home Flow',
              type: 'CANVAS',
              children: [
                { id: '1:1', name: 'Landing', type: 'FRAME' },
                {
                  id: '1:2',
                  name: 'Checkout Section',
                  type: 'SECTION',
                  children: [
                    { id: '1:3', name: 'Cart', type: 'FRAME' },
                    { id: '1:4', name: 'Pay', type: 'FRAME' },
                  ],
                },
              ],
            },
          ],
        },
      }), { status: 200 });
    };

    const client = createFigmaRestClient({ token: 'figd_test_token_1234', fetchImpl: /** @type {any} */ (fetchImpl) });
    const summary = await client.getFileSummary('ShopKey123456');

    assert.equal(seenUrls[0], 'https://api.figma.com/v1/files/ShopKey123456?depth=2');
    assert.equal(summary.fileName, 'Shop Design System');
    assert.equal(summary.pages.length, 1);
    assert.equal(summary.pages[0].frameCount, 3);
    assert.equal(summary.pages[0].sectionCount, 1);
  });

  it('chunks getNodes by 20 IDs and getImageUrls by 80 IDs with svg_outline_text=false', async () => {
    /** @type {URL[]} */
    const requested = [];
    const fetchImpl = async (/** @type {any} */ rawUrl) => {
      const u = new URL(String(rawUrl));
      requested.push(u);
      if (u.pathname.endsWith('/nodes')) {
        const ids = (u.searchParams.get('ids') || '').split(',');
        const nodes = Object.fromEntries(ids.map(id => [id, { document: { id, type: 'FRAME', name: id } }]));
        return new Response(JSON.stringify({ name: 'BigFile', nodes }), { status: 200 });
      }
      if (u.pathname.includes('/images/')) {
        const ids = (u.searchParams.get('ids') || '').split(',');
        const images = Object.fromEntries(ids.map(id => [id, `https://figma-alpha-api.s3.amazonaws.com/${id}.svg`]));
        return new Response(JSON.stringify({ images }), { status: 200 });
      }
      return new Response(JSON.stringify({ meta: { images: { refA: 'https://s3.amazonaws.com/a.png' } } }), { status: 200 });
    };

    const client = createFigmaRestClient({ token: 'figd_test_token_1234', fetchImpl: /** @type {any} */ (fetchImpl) });

    const nodeIds = Array.from({ length: 25 }, (_, i) => `1:${i + 1}`);
    const nodesRes = await client.getNodes('BigFileKey1234', nodeIds);
    assert.equal(Object.keys(nodesRes.nodes).length, 25);
    assert.equal(requested.filter(u => u.pathname.endsWith('/nodes')).length, 2);

    const svgIds = Array.from({ length: 85 }, (_, i) => `2:${i + 1}`);
    const svgUrls = await client.getImageUrls('BigFileKey1234', svgIds, { format: 'svg' });
    assert.equal(Object.keys(svgUrls).length, 85);
    const imgReqs = requested.filter(u => u.pathname.startsWith('/v1/images/'));
    assert.equal(imgReqs.length, 2);
    assert.equal(imgReqs[0].searchParams.get('svg_outline_text'), 'false');

    const fills = await client.getImageFills('BigFileKey1234');
    assert.equal(fills.refA, 'https://s3.amazonaws.com/a.png');
  });

  it('retries 429 using Retry-After header and fails fast when Retry-After exceeds 60s', async () => {
    assert.equal(parseRetryAfterSeconds('3'), 3);
    assert.equal(parseRetryAfterSeconds('invalid'), null);

    let count = 0;
    /** @type {number[]} */
    const delays = [];
    const fetchRecover = async () => {
      count += 1;
      if (count <= 2) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '2' } });
      }
      return new Response(JSON.stringify({ name: 'Recovered', document: { children: [] } }), { status: 200 });
    };

    const client = createFigmaRestClient({
      token: 'figd_test_token_1234',
      fetchImpl: /** @type {any} */ (fetchRecover),
      sleepImpl: async ms => { delays.push(ms); },
    });
    const summary = await client.getFileSummary('RetryKey12345');
    assert.equal(summary.fileName, 'Recovered');
    assert.deepEqual(delays, [2000, 2000]);

    const fetchLongBlock = async () => new Response('quota exhausted', { status: 429, headers: { 'Retry-After': '180' } });
    const fastFailClient = createFigmaRestClient({
      token: 'figd_test_token_1234',
      fetchImpl: /** @type {any} */ (fetchLongBlock),
      sleepImpl: async () => { assert.fail('should not sleep when Retry-After > 60s'); },
    });
    await assert.rejects(
      () => fastFailClient.getFileSummary('RetryKey12345'),
      (/** @type {any} */ err) => err.status === 429 && err.code === 'FIGMA_RATE_LIMITED_LONG' && err.retryAfterSeconds === 180,
    );
  });

  it('blocks non-HTTPS/private SSRF asset URLs and enforces binary download byte limits', async () => {
    const oversizedFetch = async () => new Response(Buffer.alloc(2048, 0x7a), {
      status: 200,
      headers: { 'Content-Type': 'image/png' },
    });
    const client = createFigmaRestClient({
      token: 'figd_test_token_1234',
      fetchImpl: /** @type {any} */ (oversizedFetch),
    });

    await assert.rejects(
      () => client.downloadBinary('http://example.com/a.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_PROTOCOL',
    );
    await assert.rejects(
      () => client.downloadBinary('https://127.0.0.1/secret.png'),
      (/** @type {any} */ err) => err.code === 'FIGMA_UNSAFE_ASSET_HOST',
    );
    await assert.rejects(
      () => client.downloadBinary('https://cdn.figma.com/big.png', { maxBytes: 1024 }),
      (/** @type {any} */ err) => err.code === 'FIGMA_ASSET_TOO_LARGE',
    );
  });
});
