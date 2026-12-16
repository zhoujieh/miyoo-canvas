import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEVICE_PRESETS, COL_GAP, ROW_GAP, MAX_ROW_WIDTH, HEADING_HEIGHT } from '../packages/mcp/src/layout-helper.mjs';
import { MAX_STDIN_LINE_BYTES } from '../packages/mcp/src/server.mjs';
import { iconNames } from '../packages/canvas/src/ui/icon-names.mjs';

const guide = new URL('../packages/mcp/guide.md', import.meta.url);
const code = value => '`' + value + '`';

// 只请求元数据和说明书，不初始化项目或启动服务。
export function readContract(entry) {
  const input = [
    { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'miyoo_guide', arguments: {} } },
  ].map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request }) + '\n').join('');
  const replies = execFileSync(process.execPath, [fileURLToPath(entry)], {
    input, encoding: 'utf8', timeout: 10000,
  }).trim().split('\n').map(line => JSON.parse(line));
  const result = id => replies.find(reply => reply.id === id).result;
  if (result(1).isError) throw new Error(result(1).content[0].text);
  return { tools: result(0).tools, text: result(1).content[0].text };
}

function limits(tools) {
  const lengths = new Map();
  const containers = new Set();
  function visit(key, schema) {
    if (schema.maxLength) {
      if (!lengths.has(schema.maxLength)) lengths.set(schema.maxLength, new Set());
      lengths.get(schema.maxLength).add(key);
    }
    if (schema.maxBytes) {
      const fields = [['深度', schema.maxDepth], ['属性数', schema.maxProperties],
        ['项数', schema.maxItems], ['字符串长度', schema.maxStringLength], ['字节数', schema.maxBytes]];
      containers.add('  - ' + code(key) + ' ' + fields.filter(([, v]) => v != null)
        .map(([label, v]) => label + ' ≤ ' + v).join('、') + '。');
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) visit(key ? key + '.' + name : name, child);
    for (const child of schema.anyOf ?? []) visit(key, child);
    if (schema.items) visit(key + '[]', schema.items);
  }
  for (const tool of tools) visit('', tool.inputSchema);
  const id = tools.find(tool => tool.name === 'miyoo_upsert_board').inputSchema.properties.boardId;
  return [
    '- 分组、页面、画板与连线 ID 须符合 ' + code(id.pattern) + '，优先用简短小写 ' + code('kebab-case') + '。',
    '- 字符串上限（Unicode 码点）',
    ...[...lengths].sort(([a], [b]) => a - b).map(([n, names]) => '  - ' + [...names].map(code).join('、') + ' ≤ ' + n + '。'),
    '- 容器上限', ...containers,
    '- stdio 单行 JSON-RPC 请求 ≤ ' + MAX_STDIN_LINE_BYTES + ' 字节。超限丢弃该行并返回错误，不影响后续请求。',
  ].join('\n');
}

export function renderGuide(text, tools) {
  const devices = Object.entries(DEVICE_PRESETS).map(([id, d]) =>
    '- ' + code(id) + '（' + code(d.w + '×' + d.h) + '，' + d.category + '，' + d.label + '）');
  const sections = {
    limits: limits(tools),
    devices: devices.join('\n'),
    icons: iconNames.map(code).join(', '),
    layout: [
      '- 避开同一父节点下已有画板和上方 ' + HEADING_HEIGHT + 'px 标题带。',
      '- 从左向右排列，水平间距 ' + COL_GAP + 'px，行宽超过 ' + MAX_ROW_WIDTH + 'px 自动换行，垂直间距 ' + ROW_GAP + 'px（含标题带）。',
      '- 有连线指向新板且源板有位置时优先放在源板右侧（源板右缘加 ' + COL_GAP + 'px）。',
    ].join('\n'),
  };
  for (const [key, value] of Object.entries(sections)) {
    const start = '<!-- ' + key + ' -->', end = '<!-- /' + key + ' -->';
    if (text.split(start).length !== 2 || text.split(end).length !== 2 || text.indexOf(start) >= text.indexOf(end)) {
      throw new Error('说明书生成区缺失或重复 ' + key);
    }
    const separator = key === 'icons' ? '' : '\n';
    text = text.slice(0, text.indexOf(start) + start.length) + separator + value + separator + text.slice(text.indexOf(end));
  }
  return text;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { tools } = readContract(new URL('../packages/mcp/src/server.mjs', import.meta.url));
  const text = readFileSync(guide, 'utf8');
  const generated = renderGuide(text, tools);
  if (process.argv.includes('--write')) writeFileSync(guide, generated);
  else if (generated !== text) throw new Error('说明书与工具定义不一致，请运行 npm run generate:guide 后重新构建');
}
