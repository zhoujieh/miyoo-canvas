import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeLinkEmphasis, linkEmphasisState } from '../src/flow/flow-links-model.mjs';
import { executeDeleteLinks, executePropertyCommit, planPropertyRestore } from '../src/canvas/property-history.mjs';

const edges = [
  { id: 'e1', from: 'a', to: 'b', label: '去结算' },
  { id: 'e2', from: 'b', to: 'c', label: '去支付' },
  { id: 'e3', from: 'd', to: 'e', label: '看物流' },
];

test('computeLinkEmphasis 遵循优先级：单线焦点（含入口悬停）> 选中连线 > 悬停画板 > 选中画板 > 常态', () => {
  const idle = computeLinkEmphasis({ edges });
  assert.equal(idle.active, false);
  assert.equal(linkEmphasisState(idle, 'e1'), 'normal');

  // 选中画板 b：高亮 e1、e2，弱化无关的 e3
  const boardSel = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['b']) });
  assert.equal(boardSel.active, true);
  assert.equal(linkEmphasisState(boardSel, 'e1'), 'highlighted');
  assert.equal(linkEmphasisState(boardSel, 'e2'), 'highlighted');
  assert.equal(linkEmphasisState(boardSel, 'e3'), 'dimmed');

  // 悬停画板 d 优先于选中画板 b
  const boardHover = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['b']), hoveredBoardId: 'd' });
  assert.equal(linkEmphasisState(boardHover, 'e3'), 'highlighted');
  assert.equal(linkEmphasisState(boardHover, 'e1'), 'dimmed');

  // 选中连线 e2 优先于悬停画板
  const linkSel = computeLinkEmphasis({ edges, hoveredBoardId: 'd', selectedLinkId: 'e2' });
  assert.equal(linkEmphasisState(linkSel, 'e2'), 'highlighted');
  assert.equal(linkEmphasisState(linkSel, 'e3'), 'dimmed');

  // Hover 画板内已连线入口元素（hoveredAnchorLinkId）仅高亮对应连线
  const anchorHover = computeLinkEmphasis({ edges, selectedBoardIds: new Set(['a']), hoveredBoardId: 'a', hoveredAnchorLinkId: 'e1' });
  assert.equal(linkEmphasisState(anchorHover, 'e1'), 'highlighted');
  assert.equal(linkEmphasisState(anchorHover, 'e2'), 'dimmed');
  assert.equal(linkEmphasisState(anchorHover, 'e3'), 'dimmed');

  // 拖动或编辑标签时锁定单线焦点
  const dragging = computeLinkEmphasis({ edges, hoveredLinkId: 'e1', draggingLinkId: 'e3' });
  assert.equal(linkEmphasisState(dragging, 'e3'), 'highlighted');
  assert.equal(linkEmphasisState(dragging, 'e1'), 'dimmed');
});

test('连线文字、沿线位置持久化与删除支持撤销和重做', async () => {
  let current = {
    canvas: {
      schema: 'miyoo/0',
      scenes: [{ id: 'a' }, { id: 'b' }],
      links: [
        { id: 'e1', kind: 'navigate', from: 'a', to: 'b', label: '旧文案' },
        { id: 'e2', kind: 'navigate', from: 'b', to: 'a', label: '返回' },
      ],
    },
    layout: { schema: 'miyoo/0', nodes: {} },
    etags: { canvas: 'c1', layout: 'l1' },
  };
  const calls = [];
  const patchDocument = async (name, body) => {
    calls.push({ name, body });
    if (name === 'canvas') {
      if (body.link) {
        const target = current.canvas.links.find(item => item.id === body.link);
        for (const [k, v] of Object.entries(body.changes)) {
          if (v === null) delete target[k];
          else target[k] = v;
        }
      } else if (body.op === 'deleteLinks') {
        const set = new Set(body.ids);
        current.canvas.links = current.canvas.links.filter(item => !set.has(item.id));
      } else if (body.op === 'restoreLinks') {
        for (const { index, item } of body.links) {
          current.canvas.links.splice(index, 0, structuredClone(item));
        }
      }
    }
    return { ok: true, data: structuredClone(current.canvas) };
  };

  // 1. 更新文字与 labelPosition 并生成可撤销历史
  const edited = await executePropertyCommit({
    data: current,
    patchDocument,
    target: { link: 'e1' },
    changes: { label: '新文案', labelPosition: 0.32 },
    order: 1,
  });
  assert.equal(edited.ok, true);
  assert.equal(current.canvas.links[0].label, '新文案');
  assert.equal(current.canvas.links[0].labelPosition, 0.32);

  const undoEdit = planPropertyRestore(edited.entry, current, false);
  assert.equal(undoEdit.ok, true);
  assert.deepEqual(undoEdit.canvasBody, { link: 'e1', changes: { label: '旧文案', labelPosition: null } });

  // 2. 删除连线并验证 Undo（restoreLinks）与 Redo（deleteLinks）
  const deleted = await executeDeleteLinks({
    data: current,
    patchDocument,
    ids: ['e1'],
    order: 2,
  });
  assert.equal(deleted.ok, true);
  assert.deepEqual(current.canvas.links.map(l => l.id), ['e2']);

  const undoDelete = planPropertyRestore(deleted.entry, current, false);
  assert.equal(undoDelete.ok, true);
  assert.equal(undoDelete.canvasBody.op, 'restoreLinks');
  assert.equal(undoDelete.canvasBody.links[0].index, 0);
  assert.equal(undoDelete.canvasBody.links[0].item.id, 'e1');

  await patchDocument('canvas', undoDelete.canvasBody);
  assert.deepEqual(current.canvas.links.map(l => l.id), ['e1', 'e2']);

  const redoDelete = planPropertyRestore(deleted.entry, current, true);
  assert.equal(redoDelete.ok, true);
  assert.deepEqual(redoDelete.canvasBody, { op: 'deleteLinks', ids: ['e1'] });
});

test('连线标签白色文字在深浅主题均达标 WCAG AA (>= 4.5:1)，删除按钮去边框且按变量缩小居中叉号', () => {
  const srgbToLinear = channel => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const contrastWithWhite = hex => {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
    return (1 + 0.05) / (lum + 0.05);
  };

  const tokensCss = readFileSync(new URL('../src/tokens.css', import.meta.url), 'utf8');
  const labelBgs = [...tokensCss.matchAll(/--flow-link-label-bg:\s*(#[0-9a-fA-F]{6})\s*;/g)].map(m => m[1]);
  assert.ok(labelBgs.length >= 2, 'tokens.css 应定义浅色与深色主题 --flow-link-label-bg');
  for (const hex of labelBgs) {
    const ratio = contrastWithWhite(hex);
    assert.ok(ratio >= 4.5, `白色文字在 ${hex} 上对比度必须 >= 4.5，实际 ${ratio.toFixed(2)}`);
  }

  const flowCss = readFileSync(new URL('../src/flow/flow-links.css', import.meta.url), 'utf8');
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*color:\s*var\(--colors-white\)/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*background:\s*var\(--flow-link-label-bg/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*display:\s*inline-flex/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*align-items:\s*center/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*text-align:\s*center/);
  assert.match(flowCss, /\.flow-link-label\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(flowCss, /\.flow-link-label-input\s*\{[^}]*background:\s*transparent/);
  assert.match(flowCss, /\.flow-link-label-input\s*\{[^}]*border:\s*0/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*border:\s*0/);
  assert.match(flowCss, /\.flow-link-delete\s*\{[^}]*display:\s*grid/);
  assert.match(flowCss, /\.flow-link-delete\s+svg\s*\{[^}]*width:\s*var\(--delete-icon-size\)/);
  assert.match(flowCss, /\.flow-link-delete:hover\s*\{[^}]*color:\s*var\(--colors-danger\)/);
  assert.match(flowCss, /\.flow-link-delete:hover\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--colors-danger\)/);

  const flowJsx = readFileSync(new URL('../src/flow/flow-links.jsx', import.meta.url), 'utf8');
  assert.match(flowJsx, /<textarea[\s\S]*data-testid="flow-link-label-input"/);
  assert.match(flowJsx, /className="flow-link-label flow-link-label--editing"/);
});

test('元素锚点引线层高于画板内容层，节点容器不建多余层叠上下文，起点圆点不透明白底清晰可见', () => {
  const flowCss = readFileSync(new URL('../src/flow/flow-links.css', import.meta.url), 'utf8');
  const agentCss = readFileSync(new URL('../src/ui/agent-presence.css', import.meta.url), 'utf8');

  const boardSurfaceZ = Number(agentCss.match(/\.board-surface-wrap\s*>\s*\.board-surface\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
  const leadsZ = Number(flowCss.match(/\.flow-link-leads\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
  assert.ok(leadsZ > boardSurfaceZ, `.flow-link-leads z-index (${leadsZ}) 必须大于 .board-surface (${boardSurfaceZ})，避免引线与起点圆点被画板内容遮挡`);
  assert.match(flowCss, /\.flow-link-leads\s*\{[^}]*pointer-events:\s*none/);
  assert.match(flowCss, /\.flow-link-dot\s*\{[^}]*fill:\s*var\(--colors-white\)[^}]*opacity:\s*1/);

  const nodesBlock = flowCss.match(/\.flow-viewport\s+\.react-flow__nodes\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(nodesBlock, /z-index\s*:/, '.react-flow__nodes 不得声明 z-index，避免建层叠上下文把 Section 抬到连线之上或压住自由元素');
});
