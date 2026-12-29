import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_ENVELOPE_FIELDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_INSPECTION_EVENTS,
  BRIDGE_MESSAGE_CATALOG,
  BRIDGE_PAGE_TYPES,
  isKnownBridgeCommand,
  isKnownBridgeHostType,
  isKnownBridgeInspectionEvent,
  isKnownBridgePageType,
} from '../src/index.mjs';
import * as subpathCatalog from '../src/bridge-messages.mjs';

test('[业务] bridge-messages 目录与 @miyoo/schema 导出一致且不可变', () => {
  assert.equal(BRIDGE_CHANNEL, 'miyoo-bridge/1');
  assert.equal(BRIDGE_MESSAGE_CATALOG.channel, BRIDGE_CHANNEL);
  assert.deepEqual(BRIDGE_MESSAGE_CATALOG.envelopeFields, BRIDGE_ENVELOPE_FIELDS);
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.commands));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.hostMessages));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.pageMessages));
  assert.ok(Object.isFrozen(BRIDGE_MESSAGE_CATALOG.inspectionEvents));
  assert.equal(subpathCatalog.BRIDGE_CHANNEL, BRIDGE_CHANNEL);
  assert.deepEqual(subpathCatalog.BRIDGE_COMMANDS, BRIDGE_COMMANDS);

  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.hostMessages).sort(),
    Object.values(BRIDGE_HOST_TYPES).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.pageMessages).sort(),
    Object.values(BRIDGE_PAGE_TYPES).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.commands).sort(),
    Object.values(BRIDGE_COMMANDS).sort(),
  );
  assert.deepEqual(
    Object.keys(BRIDGE_MESSAGE_CATALOG.inspectionEvents).sort(),
    Object.values(BRIDGE_INSPECTION_EVENTS).sort(),
  );

  for (const type of Object.values(BRIDGE_HOST_TYPES)) assert.equal(isKnownBridgeHostType(type), true);
  for (const type of Object.values(BRIDGE_PAGE_TYPES)) assert.equal(isKnownBridgePageType(type), true);
  for (const cmd of Object.values(BRIDGE_COMMANDS)) assert.equal(isKnownBridgeCommand(cmd), true);
  for (const ev of Object.values(BRIDGE_INSPECTION_EVENTS)) assert.equal(isKnownBridgeInspectionEvent(ev), true);
  assert.equal(isKnownBridgeCommand('nonexistent'), false);
  assert.equal(isKnownBridgePageType('nonexistent'), false);
  assert.equal(isKnownBridgeHostType('nonexistent'), false);
  assert.equal(isKnownBridgeInspectionEvent('nonexistent'), false);
});

test('[业务] safeAreaUpdate 宿主机消息登记了完整运行态同步字段', () => {
  const safeAreaFields = BRIDGE_MESSAGE_CATALOG.hostMessages[BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE].fields;
  for (const field of ['safeArea', 'isPc', 'theme', 'stackEnabled', 'hasStackParent', 'themeParam', 'deviceSafeArea', 'clientType', 'version']) {
    assert.ok(safeAreaFields.includes(field), `目录缺少 safeAreaUpdate 字段：${field}`);
  }
});

test('[业务] 首层返回边界事件登记为页面桥发出的无字段消息', () => {
  assert.equal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY, 'back-boundary');
  assert.equal(isKnownBridgePageType('back-boundary'), true);
  assert.deepEqual(BRIDGE_MESSAGE_CATALOG.pageMessages[BRIDGE_PAGE_TYPES.BACK_BOUNDARY], {
    direction: 'page->host',
    sender: 'bridge',
    envelopeAuth: true,
    fields: [],
    nestedForwarding: false,
  });
});
