import { projectUrl } from './project-path.mjs';

export const AWAITING_VERIFY_STATUSES = Object.freeze(['awaiting_verify', 'done', 'replied']);

const AWAITING_VERIFY_STATUS_SET = new Set(AWAITING_VERIFY_STATUSES);

function isAwaitingVerifyStatus(value) {
  return typeof value === 'string' && AWAITING_VERIFY_STATUS_SET.has(value);
}

function defaultResolveAssetUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (/^(?:https?:|data:|blob:)/i.test(raw) || raw.startsWith('/')) return raw;
  const parts = raw.replaceAll('\\', '/').split('/').filter(part => part !== '.');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '..')) return null;
  return projectUrl('/' + parts.map(encodeURIComponent).join('/'));
}

function itemTargetsBoard(item, boardId) {
  if (!item || typeof item !== 'object' || !boardId) return false;
  return item.boardId === boardId || item.sceneId === boardId;
}

function batchTargetsBoard(batch, boardId) {
  if (!batch || typeof batch !== 'object' || !boardId) return false;
  if (batch.boardId === boardId || batch.sceneId === boardId) return true;
  if (Array.isArray(batch.sceneIds) && batch.sceneIds.includes(boardId)) return true;
  if (Array.isArray(batch.boardIds) && batch.boardIds.includes(boardId)) return true;
  if (Array.isArray(batch.frozenItems) && batch.frozenItems.some(entry => itemTargetsBoard(entry, boardId))) return true;
  if (Array.isArray(batch.items) && batch.items.some(entry => itemTargetsBoard(entry, boardId))) return true;
  return false;
}

/**
 * 判定指定画板是否存在处于待验收（awaiting_verify / done / replied）状态的修改项或批次。
 */
export function boardHasAwaitingVerifyChanges(boardId, { changeItems = [], changeBatches = [] } = {}) {
  if (!boardId) return false;
  if (Array.isArray(changeItems)) {
    for (const item of changeItems) {
      if (!itemTargetsBoard(item, boardId)) continue;
      if (item.status === 'verified' || item.unifiedState === 'verified') continue;
      if (isAwaitingVerifyStatus(item.unifiedState) || isAwaitingVerifyStatus(item.status)) {
        return true;
      }
    }
  }
  if (Array.isArray(changeBatches)) {
    for (const batch of changeBatches) {
      if (!batchTargetsBoard(batch, boardId)) continue;
      if (batch.status === 'verified' || batch.unifiedState === 'verified') continue;
      if (isAwaitingVerifyStatus(batch.unifiedState) || isAwaitingVerifyStatus(batch.status)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 按优先级解析画板的改前快照地址：`board.source.beforeSnapshotSrc` > `board.beforePoster` > `bridges.getBeforeSnapshot(id)`。
 */
export function resolveBeforeSnapshotSrc(board, {
  boardId = board?.id,
  bridges = null,
  beforeSnapshotSrc = undefined,
  resolveAssetUrl = defaultResolveAssetUrl,
} = {}) {
  const candidates = [
    board?.source?.beforeSnapshotSrc,
    board?.beforePoster,
    beforeSnapshotSrc !== undefined ? beforeSnapshotSrc : (boardId ? bridges?.getBeforeSnapshot?.(boardId) : null),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const resolved = typeof resolveAssetUrl === 'function' ? resolveAssetUrl(trimmed) : trimmed;
    if (resolved) return resolved;
  }
  return null;
}

/**
 * 组装传给 `<DeviceFrame visualDiff={...}>` 的改前/改后对比配置；
 * 仅当画板存在待验收修改项且有可用改前快照源时返回有效对象，否则返回 `null`。
 */
export function resolveBoardVisualDiff({
  board,
  boardId = board?.id,
  changeItems = [],
  changeBatches = [],
  bridges = null,
  beforeSnapshotSrc = undefined,
  mode = 'after',
  opacity = 0.5,
  disabled = false,
  showToggle = true,
  onModeChange = null,
  onOpacityChange = null,
  resolveAssetUrl = defaultResolveAssetUrl,
} = {}) {
  if (!boardId) return null;
  if (!boardHasAwaitingVerifyChanges(boardId, { changeItems, changeBatches })) return null;
  const beforeSrc = resolveBeforeSnapshotSrc(board, { boardId, bridges, beforeSnapshotSrc, resolveAssetUrl });
  if (!beforeSrc) return null;
  return {
    beforeSrc,
    mode,
    opacity,
    showToggle,
    disabled,
    onModeChange,
    onOpacityChange,
  };
}
