import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { agentDisplayColor, agentPalette, assignAgentColors } from '../src/agents/agent-palette.mjs';

const { outputFiles: [module] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/agents/agent-presence.jsx', import.meta.url))],
  bundle: true, format: 'esm', write: false,
});
const { readPresence, cursorWorldPoint, boardWork } = await import('data:text/javascript;base64,' +
  Buffer.from(module.contents).toString('base64'));

test('Presence 快照解析与场景内的画板/世界坐标换算', () => {
  const scene = { id: 'page-flow' };
  const board = { id: 'page-one', x: 100, y: -200, w: 300, h: 600 };
  const agent = { agentId: 'alpha', boardId: board.id };
  assert.deepEqual(readPresence(JSON.stringify({ agents: [agent] })), [agent]);
  for (const invalid of ['{', '{}', 'null', '{"agents":42}']) assert.deepEqual(readPresence(invalid), []);
  assert.deepEqual(cursorWorldPoint(agent, scene, board), [250, 100]);
  assert.deepEqual(cursorWorldPoint({ ...agent, x: 0, y: 1 }, scene, board), [100, 400]);
  assert.equal(cursorWorldPoint({ ...agent, sceneId: 'elsewhere' }, scene, board), undefined);
  assert.equal(cursorWorldPoint(agent, scene), undefined);
  assert.deepEqual(cursorWorldPoint({ x: 15, y: -400 }, scene), [15, -400]);
  assert.equal(cursorWorldPoint({ x: 15 }, scene), undefined);
});

test('画板工作态支持多个 Agent、构建占位和完成态', () => {
  const board = { id: 'page-one', 'x-agent-status': 'building' };
  const agent = { boardId: board.id, name: 'Codex', action: 'editing', color: '#123456' };
  assert.deepEqual(boardWork(board, []), { text: '构建中' });
  const reviewer = { ...agent, name: 'Gemini', action: 'reviewing' };
  assert.deepEqual(boardWork(board, [agent, reviewer]), {
    color: agentDisplayColor(reviewer), text: 'Gemini · 评审中', title: 'Codex、Gemini',
  });
  assert.equal(boardWork({ ...board, 'x-agent-status': 'ready' }, [{ ...agent, action: 'idle' }]), undefined);
});

test('自定义协作者色只接受项目色板，身份回退稳定', () => {
  const agent = { agentId: 'alpha', color: '#9533EC' };
  assert.equal(agentPalette.length, 6);
  assert.ok(agentPalette.includes(agentDisplayColor(agent)));
  assert.equal(agentDisplayColor(agent), agentDisplayColor({ ...agent, color: '#009BFF' }));
  assert.equal(agentDisplayColor({ ...agent, color: agentPalette[4].toLowerCase() }), agentPalette[4]);
});

test('同色偏好会让位，心跳与新增成员不会改动已分配的颜色', () => {
  const a = { agentId: 'a', color: agentPalette[2] };
  const b = { agentId: 'b', color: agentPalette[2] };
  const previous = assignAgentColors([a, b], []);
  assert.equal(previous[0].displayColor, a.color);
  assert.notEqual(previous[0].displayColor, previous[1].displayColor);
  const next = assignAgentColors([{ ...a, x: 0.25 }, b, { agentId: 'c' }], previous);
  assert.deepEqual(next.map(agent => agent.agentId), ['a', 'b', 'c']);
  assert.deepEqual(next.slice(0, 2).map(agent => agent.displayColor), previous.map(agent => agent.displayColor));
  assert.equal(new Set(next.map(agent => agent.displayColor)).size, 3);
  assert.equal(assignAgentColors([{ ...a, color: agentPalette[4] }, b], previous)[0].displayColor, agentPalette[4]);
});

function relativeLuminance(hex) {
  const rgb = hex.slice(1).match(/../g).map(part => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

test('S5: 协作者色板使用 #D96B5C 替换低对比度 #F1A99E，白色对比度 >= 3.0', () => {
  assert.ok(agentPalette.includes('#D96B5C'));
  assert.equal(agentPalette.includes('#F1A99E'), false);
  const contrastAgainstWhite = 1.05 / (relativeLuminance('#D96B5C') + 0.05);
  assert.ok(contrastAgainstWhite >= 3.0, `contrast=${contrastAgainstWhite}`);
});
