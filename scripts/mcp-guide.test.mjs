import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { readContract, renderGuide } from './mcp-guide.mjs';

test('[MCP] 源码和打包服务的 tools/list 与 miyoo_guide 同源，拒绝过期说明', () => {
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

  for (const pattern of [
    /分组.*页面.*场景/,
    /已有页面/,
    /占位板/,
    /building/,
    /ready/,
    /禁止一次铺满/,
    /phone-small/,
    /tablet/,
    /desktop-wide/,
    /不要.*手机/,
    /160/,
    /120/,
    /after/,
    /所属容器（Section）的实际宽度/,
    /连线来源画板右侧/,
    /miyoo_get_state/,
    /miyoo_status/,
    /anchor/,
    /data-\*/,
    /selector/,
    /side/,
  ]) {
    assert.match(text, pattern);
  }
});
