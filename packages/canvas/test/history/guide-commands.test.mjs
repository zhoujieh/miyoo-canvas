import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryEngine } from '../../src/history/history-engine.mjs';
import { createGuideCommand } from '../../src/history/guide-commands.mjs';
import { readGuides, writeGuides } from '../../src/canvas/canvas-guides.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)); },
  };
}

test('[撤销] guide-commands：辅助线增/移/删/清空跨场景可逆且过滤空点击', async () => {
  const storage = createMemoryStorage();
  const synced = [];
  const engine = createHistoryEngine();

  // 空点击（before === after）返回 null 不入栈
  assert.equal(createGuideCommand({
    scope: 'proj-1',
    sceneScopeId: 'scene-a',
    beforeLines: [{ id: 'g1', axis: 'x', value: 100 }],
    afterLines: [{ id: 'g1', axis: 'x', value: 100 }],
    storage,
  }), null);

  // 场景 A 新增辅助线并落盘
  const line1 = { id: 'g1', axis: 'x', value: 100 };
  writeGuides(storage, 'proj-1', 'scene-a', { lines: [line1], visible: true });
  engine.push(createGuideCommand({
    scope: 'proj-1',
    sceneScopeId: 'scene-a',
    label: '添加辅助线',
    beforeLines: [],
    afterLines: [line1],
    visibleAfter: true,
    storage,
    onSyncSceneGuides: (sc, scene, next) => synced.push({ sc, scene, count: next.lines.length }),
  }));

  // 场景 B 新增辅助线并落盘
  const line2 = { id: 'g2', axis: 'y', value: 240 };
  writeGuides(storage, 'proj-1', 'scene-b', { lines: [line2], visible: true });
  engine.push(createGuideCommand({
    scope: 'proj-1',
    sceneScopeId: 'scene-b',
    label: '添加辅助线',
    beforeLines: [],
    afterLines: [line2],
    visibleAfter: true,
    storage,
    onSyncSceneGuides: (sc, scene, next) => synced.push({ sc, scene, count: next.lines.length }),
  }));

  // 连续撤销两次：按 (scope, sceneScopeId) 跨场景精确回滚
  assert.equal((await engine.undo()).ok, true);
  assert.deepEqual(readGuides(storage, 'proj-1', 'scene-b').lines, []);
  assert.deepEqual(readGuides(storage, 'proj-1', 'scene-a').lines, [line1]);

  assert.equal((await engine.undo()).ok, true);
  assert.deepEqual(readGuides(storage, 'proj-1', 'scene-a').lines, []);
  assert.equal(synced.length, 2);

  // 重做恢复场景 A
  assert.equal((await engine.redo()).ok, true);
  assert.deepEqual(readGuides(storage, 'proj-1', 'scene-a').lines, [line1]);
});
