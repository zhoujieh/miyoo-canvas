import assert from 'node:assert/strict';
import http from 'node:http';

export async function fetchPageToken(origin, slug) {
  const url = new URL(`${origin}/${slug}/`);
  const { status, html } = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(url.port),
      path: url.pathname,
      method: 'GET',
      agent: false,
      headers: {
        Host: url.host,
        Connection: 'close',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, html: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 200);
  const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(html);
  assert.ok(match, '主画布 HTML 应注入 64 hex 页面令牌');
  return match[1];
}
