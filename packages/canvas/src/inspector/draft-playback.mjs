import { pageDraft, stylePageKey } from './style-handoff-model.mjs';

// 每块画板只有当前真实文档可以接收写入。未展示路由的历史只更新模型，
// 等同一所有者切回该路由时才把最新草稿发给页面。
export function activeDraftPage(drafts, id, frame) {
  return frame?.ready ? pageDraft(drafts, id, frame.state.route) : undefined;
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
