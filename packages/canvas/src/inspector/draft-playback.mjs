import { pageDraft, stylePageKey } from './style-handoff-model.mjs';

// 回放只面向当前路由。清理和历史操作还需找到压栈后仍持有内联预览的下层文档。
export function activeDraftPage(drafts, id, frame) {
  return frame?.ready ? pageDraft(drafts, id, frame.state.route) : undefined;
}

function mountedFrames(bridges, id) {
  const frames = new Set([bridges.get(id)]);
  for (const layer of bridges.getStack(id)?.layers ?? []) {
    frames.add(bridges.getLayer(id, layer.id));
  }
  return [...frames].filter(frame => frame?.ready);
}

export function historyFrame(bridges, page, owner, appliedKey) {
  const active = bridges.get(page.sceneId);
  // 下层若已刷新或重建，旧记录只更新模型，不能向新文档补写旧预览。
  return mountedFrames(bridges, page.sceneId).find(frame =>
    frame.pageOwner === owner && frame.state.route === page.route &&
    (frame === active || frame.documentKey === appliedKey));
}

export async function resetBoardStyles(bridges, id) {
  const results = await Promise.allSettled(mountedFrames(bridges, id).map(frame => frame.request('resetAllStyles')));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return id;
}

export function nextPlayback(previous, id, frame, drafts, owners) {
  if (!frame?.ready) return;
  const key = frame.documentKey;
  const route = frame.state.route;
  if (previous?.key === key && previous.route === route) return;
  const current = { key, route, owner: frame.pageOwner };
  const page = activeDraftPage(drafts, id, frame);
  const switched = previous?.owner === frame.pageOwner && previous?.route !== route;
  const rebuilt = frame.recoveredDocument === key || frame.resumedRoute === route;
  const matches = page && owners.get(stylePageKey(page)) === frame.pageOwner;
  return { current, replay: Boolean(matches && (switched || rebuilt)) };
}
