import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEVICE_PRESETS, COL_GAP, ROW_GAP, HEADING_HEIGHT } from '../packages/mcp/src/layout-helper.mjs';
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
      '- 避开同一父节点（Section / 页面）下已有画板和上方 ' + HEADING_HEIGHT + 'px 标题带，水平间距 ' + COL_GAP + 'px，垂直间距 ' + ROW_GAP + 'px（含标题带）。',
      '- 落位优先顺序：语义相对定位 `after` 指定画板右侧 → 连线来源画板右侧 → 最近新增兄弟右侧 → 容器现有内容下方。',
      '- 换行宽度按所属容器（Section）的实际宽度计算，且换行左缘与容器左缘对齐（无固定行宽硬截断，不硬回 `x = 0`）。',
      '- 不推荐主动传绝对坐标 `x` / `y`；需要紧跟某块画板时传 `after: "<boardId>"`（省略 `parent` 时自动继承参考画板所属容器）。',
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

const BANNED_INTRUSION_PATTERNS = [
  { re: /微调业务(?:项目|代码|文件)/, label: '允许微调业务项目/代码/文件' },
  { re: /微调工程/, label: '允许微调工程配置' },
  { re: /(?:严禁|绝不)静默(?:修改|改动)(?:我的)?业务/, label: '仅禁“静默”修改业务代码（暗示询问后可为画布改业务代码）' },
  { re: /开发态前端弹窗走轻量\s*URL\s*Query\s*直达/, label: '无前置条件诱导新增 URL Query 弹窗后门' },
];

export function verifyZeroBusinessIntrusionContract() {
  const targets = [
    ['packages/mcp/guide.md', new URL('../packages/mcp/guide.md', import.meta.url)],
    ['packages/mcp/src/tool-registry.mjs', new URL('../packages/mcp/src/tool-registry.mjs', import.meta.url)],
    ['packages/mcp/src/init-project.mjs', new URL('../packages/mcp/src/init-project.mjs', import.meta.url)],
    ['packages/plugin/panels/panel-render.mjs', new URL('../packages/plugin/panels/panel-render.mjs', import.meta.url)],
    ['packages/server/src/domains/surfaces/surface-doctor.mjs', new URL('../packages/server/src/domains/surfaces/surface-doctor.mjs', import.meta.url)],
    ['packages/server/src/domains/surfaces/surface-doctor-plans.mjs', new URL('../packages/server/src/domains/surfaces/surface-doctor-plans.mjs', import.meta.url)],
    ['packages/server/src/domains/surfaces/surface-capture.mjs', new URL('../packages/server/src/domains/surfaces/surface-capture.mjs', import.meta.url)],
  ];
  const contents = new Map();
  for (const [rel, url] of targets) {
    const src = readFileSync(url, 'utf8');
    contents.set(rel, src);
    for (const { re, label } of BANNED_INTRUSION_PATTERNS) {
      if (re.test(src)) {
        throw new Error(`[zero-business-intrusion] ${rel} 检测到业务改码豁免口子（${label}），画布展示与采集必须 100% 严禁改动业务代码`);
      }
    }
  }
  if (!/严禁为画布展示修改真实业务代码/.test(contents.get('packages/mcp/guide.md'))) {
    throw new Error('[zero-business-intrusion] packages/mcp/guide.md 缺少置顶「严禁为画布展示修改真实业务代码」铁律');
  }
  if (!/严禁为画布展示修改业务代码/.test(contents.get('packages/mcp/src/tool-registry.mjs'))) {
    throw new Error('[zero-business-intrusion] packages/mcp/src/tool-registry.mjs SERVER_INSTRUCTIONS 缺少「严禁为画布展示修改业务代码」铁律');
  }
  const panelSrc = contents.get('packages/plugin/panels/panel-render.mjs');
  if (!/CONNECT_AI_PROMPT[\s\S]*?严禁为画布展示修改任何业务代码/.test(panelSrc) || !/PREPARE_SURFACES_PROMPT[\s\S]*?严禁为画布展示或运行模拟器修改我的任何业务代码/.test(panelSrc)) {
    throw new Error('[zero-business-intrusion] packages/plugin/panels/panel-render.mjs 协作提示词缺少严禁修改业务代码护栏');
  }
  if (!/neverModifyBusinessCodeForCanvas:\s*true/.test(contents.get('packages/server/src/domains/surfaces/surface-doctor-plans.mjs'))) {
    throw new Error('[zero-business-intrusion] surface-doctor-plans.mjs RED_LINE_POLICY 缺少 neverModifyBusinessCodeForCanvas: true');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { tools } = readContract(new URL('../packages/mcp/src/server.mjs', import.meta.url));
  const text = readFileSync(guide, 'utf8');
  const generated = renderGuide(text, tools);
  if (process.argv.includes('--write')) writeFileSync(guide, generated);
  else if (generated !== text) throw new Error('说明书与工具定义不一致，请运行 npm run generate:guide 后重新构建');
  verifyZeroBusinessIntrusionContract();
}
