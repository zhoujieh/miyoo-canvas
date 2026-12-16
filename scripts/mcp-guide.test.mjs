import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { readContract, renderGuide } from './mcp-guide.mjs';

test('源码和打包服务的 tools/list 与 miyoo_guide 同源，拒绝过期说明', () => {
  const source = readContract(new URL('../packages/mcp/src/server.mjs', import.meta.url));
  const dist = readContract(new URL('../packages/mcp/dist/mcp-stdio.mjs', import.meta.url));
  assert.deepEqual(dist, source);
  const { text, tools } = source;
  for (const file of ['guide.md', 'dist/guide.md']) {
    assert.equal(readFileSync(new URL('../packages/mcp/' + file, import.meta.url), 'utf8'), text);
  }
  assert.equal(renderGuide(text, tools), text);
  for (const value of ['390×844', '160px', '`Activity`', '1048576']) {
    const stale = text.replace(value, '错误值');
    assert.notEqual(text, stale);
    assert.equal(renderGuide(stale, tools), text);
  }
  assert.throws(() => renderGuide(text.replace('<!-- devices -->', ''), tools), /devices/);
  tools.find(t => t.name === 'miyoo_upsert_board').inputSchema.properties.title.maxLength = 111;
  assert.match(renderGuide(text, tools), /`title` ≤ 111/);
});
