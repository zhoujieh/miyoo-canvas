import assert from 'node:assert/strict';
import test from 'node:test';
import * as barrel from '../../src/inspector/change-sheet-model.mjs';
import * as stateMod from '../../src/inspector/change-sheet-state.mjs';
import * as mutationsMod from '../../src/inspector/change-sheet-mutations.mjs';
import * as deliveryMod from '../../src/inspector/change-sheet-delivery.mjs';
import * as projectionMod from '../../src/inspector/change-sheet-projection.mjs';

test('[业务] change-sheet-model：保留完整兼容重导出，与四个职责子模块引用一致', () => {
  const internalOnly = new Set(['itemRoute', 'pickEffectiveLatestBatch']);
  for (const mod of [stateMod, mutationsMod, deliveryMod, projectionMod]) {
    for (const [key, value] of Object.entries(mod)) {
      if (internalOnly.has(key)) continue;
      assert.ok(Object.hasOwn(barrel, key), `barrel 缺少导出：${key}`);
      assert.equal(barrel[key], value, `barrel 导出引用不一致：${key}`);
    }
  }
  assert.equal(Object.keys(barrel).length, 35);
});
