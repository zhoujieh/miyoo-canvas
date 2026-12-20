import assert from 'node:assert/strict';

export async function fetchPageToken(origin, slug) {
  const res = await fetch(`${origin}/${slug}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(html);
  assert.ok(match, '主画布 HTML 应注入 64 hex 页面令牌');
  return match[1];
}
