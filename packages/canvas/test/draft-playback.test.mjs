import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeDraftPage, nextPlayback } from '../src/inspector/draft-playback.mjs';
import { replaceDraft, stylePageKey } from '../src/inspector/style-handoff-model.mjs';

test('同文档切换路由和被回收后重建允许回放，显式刷新和其它层不自动回放', () => {
  const id = 'board-1';
  const owners = new Map();
  let drafts = new Map();
  for (const route of ['/entry', '/entry#detail']) {
    const page = { sceneId: id, route };
    owners.set(stylePageKey(page), 'layer1');
    drafts = replaceDraft(drafts, page, { selector: '#title' }, [{ prop: 'fontSize', before: '16px', after: '22px' }]);
  }
  const frame = { ready: true, pageOwner: 'layer1', documentKey: {}, state: { route: '/entry' } };
  let last;
  const show = () => {
    const result = nextPlayback(last, id, frame, drafts, owners);
    if (result) last = result.current;
    return result?.replay;
  };
  assert.equal(show(), false);
  frame.state.route += '#detail';
  assert.equal(show(), true);
  assert.equal(show(), undefined);
  assert.equal(activeDraftPage(drafts, id, frame).route, '/entry#detail');
  assert.equal(activeDraftPage(drafts, 'other', frame), undefined);
  frame.state.route = '/entry';
  assert.equal(show(), true);
  frame.documentKey = {};
  assert.equal(show(), false);
  frame.recoveredDocument = frame.documentKey = {};
  assert.equal(show(), true);
  frame.pageOwner = 'layer2';
  frame.recoveredDocument = frame.documentKey = {};
  assert.equal(show(), false);
});
