// @ts-check
export const ALL_CAPABILITIES = Object.freeze([
  'canvas:view',
  'canvas:edit',
  'annotation:write',
  'annotation:manage',
  'agent:collaborate',
  'changes:manage',
  'scenarios:manage',
  'docs:browser',
]);

export const VIEWER_CAPABILITIES = Object.freeze(['canvas:view']);

export const COMMENTER_CAPABILITIES = Object.freeze(['canvas:view', 'annotation:write']);

/**
 * 基于 `/<slug>/api/canvas` 下发的 `runtime` 创建前端统一能力门控。
 * 当 `runtime?.capabilities` 为 `undefined` 时，按本机全量 7 项能力回退，保证旧环境与存量测试零回归。
 * @param {any} [runtime]
 */
export function createCapabilityGate(runtime = null) {
  const serverMode = runtime?.serverMode === 'public-review' ? 'public-review' : 'local';
  const viewerAuthorId = typeof runtime?.viewerAuthorId === 'string' && runtime.viewerAuthorId.trim()
    ? runtime.viewerAuthorId.trim()
    : null;
  const rawList = runtime?.capabilities === undefined
    ? ALL_CAPABILITIES
    : (Array.isArray(runtime.capabilities) ? runtime.capabilities.filter((/** @type {any} */ cap) => typeof cap === 'string') : []);
  const capabilities = new Set(rawList);
  const list = Object.freeze([...capabilities]);
  const has = (/** @type {string} */ cap) => capabilities.has(cap);

  const canViewCanvas = has('canvas:view');
  const canEditCanvas = has('canvas:edit');
  const canWriteAnnotation = has('annotation:write');
  const canManageAnnotation = has('annotation:manage');
  const canCollaborateAgent = has('agent:collaborate');
  const canManageChanges = has('changes:manage');
  const canManageScenarios = has('scenarios:manage');
  const canUseDocsBrowser = serverMode !== 'public-review' && has('docs:browser');

  const isOwnAnnotation = (/** @type {any} */ entry) => Boolean(
    viewerAuthorId && typeof entry?.['x-reviewer-id'] === 'string' && entry['x-reviewer-id'] === viewerAuthorId,
  );
  const canEditAnnotation = (/** @type {any} */ entry) => canWriteAnnotation && (canManageAnnotation || isOwnAnnotation(entry));
  const canDeleteAnnotation = (/** @type {any} */ entry) => canEditAnnotation(entry);

  /** @param {string} targetMode */
  function canChangeMode(targetMode) {
    if (targetMode === 'preview' || targetMode === 'zoom') return true;
    if (targetMode === 'edit' || targetMode === 'text' || targetMode === 'section') return canEditCanvas;
    if (targetMode === 'comment') return canWriteAnnotation;
    return false;
  }

  /** @param {string} docName */
  function isPatchAllowed(docName) {
    if (docName === 'canvas' || docName === 'layout') return canEditCanvas;
    if (docName === 'annotations') return canWriteAnnotation;
    return true;
  }

  function resolveCommentSubmitAction(hasDirectHandler = false) {
    if (canCollaborateAgent && hasDirectHandler) return 'direct';
    if (canWriteAnnotation) return 'save';
    return 'none';
  }

  return Object.freeze({
    serverMode,
    viewerAuthorId,
    list,
    capabilities,
    has,
    can: has,
    canViewCanvas,
    canEditCanvas,
    canWriteAnnotation,
    canManageAnnotation,
    canCollaborateAgent,
    canManageChanges,
    canManageScenarios,
    canUseDocsBrowser,
    canResolveAnnotation: canManageAnnotation,
    canEditAnnotation,
    canDeleteAnnotation,
    canChangeMode,
    isPatchAllowed,
    resolveCommentSubmitAction,
  });
}

const EDIT_SHORTCUT_LABELS = new Set([
  '元素编辑',
  '文本工具',
  '点选元素',
  '删除选中',
  '成组',
  '解散分组',
  '绘制分组',
  '禁用吸附',
  '排序场景',
]);

const UNDO_SHORTCUT_LABELS = new Set(['撤销', '重做']);

/**
 * 按能力门控过滤快捷键指南条目，避免在无权限模式下展示已禁用的操作。
 * @param {Array<[string, any[]]>} groups
 * @param {any} gate
 */
export function filterShortcutGroups(groups, gate) {
  if (!gate) return groups;
  const canUndoRedo = Boolean(gate.canEditCanvas || gate.canWriteAnnotation || gate.canManageScenarios);
  return groups.map(([group, shortcuts]) => {
    const filtered = shortcuts.filter(item => {
      if (!canUndoRedo && UNDO_SHORTCUT_LABELS.has(item.label)) return false;
      if (!gate.canEditCanvas && EDIT_SHORTCUT_LABELS.has(item.label)) return false;
      if (!gate.canWriteAnnotation && (item.label === '添加标注' || item.label === '评论换行' || item.label === '仅存修改单' || item.label === '交给 AI' || item.label === '交给 Agent')) return false;
      if (!gate.canCollaborateAgent && (item.label === '交给 AI' || item.label === '交给 Agent' || item.label === '仅存修改单')) return false;
      if (!gate.canManageChanges && item.label === '仅存修改单') return false;
      return true;
    });
    return [group, filtered];
  }).filter(([, shortcuts]) => shortcuts.length > 0);
}
