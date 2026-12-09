import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles: [module] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/agent-presence.jsx', import.meta.url))],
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
  assert.deepEqual(boardWork(board, [agent, { ...agent, name: 'Gemini', action: 'reviewing' }]), {
    color: agent.color, text: 'Gemini · 评审中', title: 'Codex、Gemini',
  });
  assert.equal(boardWork({ ...board, 'x-agent-status': 'ready' }, [{ ...agent, action: 'idle' }]), undefined);
});
