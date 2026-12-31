// @ts-check
import {
  buildExpandedLink,
  collectCanvasItemIds,
  computeExpandedBoardPlacement,
  deriveExpandedBoardTitle,
  inheritExpandedSceneProps,
  makeUniqueCanvasId,
} from './expand-board-model.mjs';
import { isPlaceholderSurface } from '../board/surface-drivers.mjs';
import { persistExpandedSceneAndLink } from './expand-board-ops.mjs';

export const EXPAND_INTENT_KINDS = Object.freeze({
  PLACEHOLDER: 'placeholder',
  BRANCHES: 'branches',
});

export const PLACEHOLDER_BOARD_REASON = 'AI 正在生成新页面…';

let expandIntentSeq = 0;

function cleanText(/** @type {any} */ value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

/**
 * 格式化触发元素快照（优先采用外层 expandTarget）。
 */
export function snapshotExpandElement(/** @type {any} */ element) {
  if (!element || typeof element !== 'object') return null;
  const target = element.expandTarget?.selector ? element.expandTarget : element;
  if (typeof target.selector !== 'string' || !target.selector.trim()) return null;
  const rectSource = target.rect ?? element.rect;
  const rect = rectSource && Number.isFinite(rectSource.x) && Number.isFinite(rectSource.y)
    && Number.isFinite(rectSource.w) && Number.isFinite(rectSource.h)
    ? { x: rectSource.x, y: rectSource.y, w: rectSource.w, h: rectSource.h }
    : undefined;
  return {
    selector: target.selector.trim(),
    text: cleanText(target.text ?? element.text ?? '', 120),
    ...(typeof target.tag === 'string' && target.tag ? { tag: target.tag.trim().toLowerCase().slice(0, 32) } : {}),
    ...(rect ? { rect } : {}),
  };
}

/**
 * 构造输入框上下文抽屉展示的来源标签文案。
 */
export function formatExpandIntentLabel(/** @type {any} */ { kind, sourceBoardTitle, sourceBoardId, element }) {
  const boardLabel = cleanText(sourceBoardTitle, 32) || cleanText(sourceBoardId, 32) || '当前画板';
  const elementLabel = cleanText(element?.text, 32) || cleanText(element?.selector, 48) || '当前元素';
  if (kind === EXPAND_INTENT_KINDS.BRANCHES) {
    return `从「${boardLabel}」的「${elementLabel}」展开全部条件分支`;
  }
  return `从「${boardLabel}」的「${elementLabel}」展开新画板`;
}

/**
 * 生成展开意图对象（不落盘任何画板，仅承载上下文供 AI 输入框展示与发送时编排）。
 */
export function createExpandBoardIntent(/** @type {any} */ {
  kind = EXPAND_INTENT_KINDS.PLACEHOLDER,
  sourceBoard,
  sourceRoute = '/',
  element,
  viewport = null,
  id = null,
}) {
  const elementSnapshot = snapshotExpandElement(element);
  if (!sourceBoard?.id || !elementSnapshot) return null;
  const normalizedKind = kind === EXPAND_INTENT_KINDS.BRANCHES
    ? EXPAND_INTENT_KINDS.BRANCHES
    : EXPAND_INTENT_KINDS.PLACEHOLDER;
  const sourceBoardTitle = cleanText(sourceBoard.title, 48) || sourceBoard.id;
  expandIntentSeq += 1;
  return {
    id: id || `expand-${normalizedKind}-${sourceBoard.id}-${expandIntentSeq}`,
    kind: normalizedKind,
    allowEmptySubmit: normalizedKind === EXPAND_INTENT_KINDS.BRANCHES,
    sourceBoardId: sourceBoard.id,
    sourceBoardTitle,
    sourceRoute: typeof sourceRoute === 'string' && sourceRoute ? sourceRoute : '/',
    element: elementSnapshot,
    viewport: viewport && viewport.w > 0 && viewport.h > 0
      ? { w: viewport.w, h: viewport.h }
      : { w: sourceBoard.w || 390, h: sourceBoard.h || 844 },
    label: formatExpandIntentLabel({
      kind: normalizedKind,
      sourceBoardTitle,
      sourceBoardId: sourceBoard.id,
      element: elementSnapshot,
    }),
    placeholder: normalizedKind === EXPAND_INTENT_KINDS.BRANCHES
      ? '可补充说明，或直接回车展开全部条件分支'
      : '描述要生成的新页面，回车建板',
  };
}

/**
 * 根据触发元素与源画板构造同尺寸占位画板与锚点连线（`source.kind: 'placeholder'` + `x-agent-status: 'building'`）。
 */
export function buildExpandPlaceholderSceneAndLink(/** @type {any} */ {
  rawSourceScene = null,
  viewSourceScene = null,
  sourceBoard,
  element,
  sourceRoute = '/',
  viewport = null,
  existingIds = [],
  userPrompt = '',
  reason = PLACEHOLDER_BOARD_REASON,
}) {
  if (!sourceBoard?.id) return null;
  const ids = new Set(existingIds ?? []);
  const sceneId = makeUniqueCanvasId(`${sourceBoard.id}-next`, ids, 'page');
  ids.add(sceneId);
  const promptTitle = cleanText(String(userPrompt ?? '').split(/\r?\n/, 1)[0], 24);
  const scene = {
    id: sceneId,
    title: deriveExpandedBoardTitle({
      elementText: element?.text,
      targetPath: '',
      fallback: promptTitle || '新页面',
    }),
    source: { kind: 'placeholder', reason: typeof reason === 'string' && reason ? reason : PLACEHOLDER_BOARD_REASON },
    'x-agent-status': 'building',
    ...inheritExpandedSceneProps({ rawSourceScene, viewSourceScene, sourceBoard }),
  };
  const link = buildExpandedLink({
    fromId: sourceBoard.id,
    toId: sceneId,
    element,
    sourceRoute,
    viewport: viewport ?? { w: sourceBoard.w, h: sourceBoard.h },
    existingIds: ids,
  });
  return { scene, link };
}

/**
 * 拼装「无跳转元素展开新画板」发给目标 Agent 的结构化指令。
 */
export function buildPlaceholderExpandPrompt(/** @type {any} */ {
  sourceBoardId,
  sourceBoardTitle,
  sourceRoute = '/',
  element,
  sceneId,
  linkId,
  userPrompt = '',
}) {
  const elLabel = cleanText(element?.text, 80) || '（无文本）';
  const elSelector = cleanText(element?.selector, 240) || '（未知选择器）';
  const description = String(userPrompt ?? '').trim() || '请根据上下文创建对应新页面并接通点击跳转逻辑。';
  return [
    '请在项目真实路由体系中为当前无跳转元素创建新页面，并回填已建好的占位画板：',
    `- 来源画板：${sourceBoardTitle || sourceBoardId}（id: ${sourceBoardId}，路由: ${sourceRoute || '/'}）`,
    `- 触发元素：文案「${elLabel}」，选择器 \`${elSelector}\``,
    `- 目标占位画板 ID：\`${sceneId}\`（已落盘为 placeholder + building 状态）`,
    `- 锚点连线 ID：\`${linkId}\``,
    `- 新页面需求：${description}`,
    '',
    '要求：',
    '1. 在项目真实路由中创建该新页面，并接通上述触发元素的点击跳转逻辑；',
    `2. 完成后调用 \`miyoo_upsert_board\`，使用同一画板 ID \`${sceneId}\` 回填真实路由（url 或 service/path）并将 \`x-agent-status\` 更新为 \`"ready"\`，实现画板原地揭幕切换。`,
  ].join('\n');
}

function formatBoardInventory(/** @type {any} */ boards = []) {
  const list = Array.isArray(boards) ? boards.filter((/** @type {any} */ b) => b?.id) : [];
  if (!list.length) return '- （暂无其他画板）';
  return list.map((/** @type {any} */ board) => {
    const title = cleanText(board.title, 40) || board.id;
    const pathOrUrl = isPlaceholderSurface(board)
      ? `placeholder（${board.source?.reason || '待生成'}）`
      : (board.source?.path || board.source?.url || '未知来源');
    return `- id: \`${board.id}\` | 标题: ${title} | 路径/来源: \`${pathOrUrl}\``;
  }).join('\n');
}

/**
 * 拼装「展开全部条件分支」发给目标 Agent 的结构化指令。
 */
export function buildBranchesExpandPrompt(/** @type {any} */ {
  sourceBoardId,
  sourceBoardTitle,
  sourceRoute = '/',
  element,
  existingBoards = [],
  userPrompt = '',
}) {
  const elLabel = cleanText(element?.text, 80) || '（无文本）';
  const elSelector = cleanText(element?.selector, 240) || '（未知选择器）';
  const extra = String(userPrompt ?? '').trim();
  const lines = [
    '请读取当前触发元素对应的真实点击源码，识别全部条件判断（if/else / switch）跳转分支，并在画布中全部展开连线：',
    `- 来源画板：${sourceBoardTitle || sourceBoardId}（id: ${sourceBoardId}，路由: ${sourceRoute || '/'}）`,
    `- 触发元素：文案「${elLabel}」，选择器 \`${elSelector}\``,
    '- 当前场景已有画板清单：',
    formatBoardInventory(existingBoards),
  ];
  if (extra) lines.push(`- 补充说明：${extra}`);
  lines.push(
    '',
    '要求：',
    '1. 查阅该按钮绑定的真实源码逻辑，找出全部 if/else 条件跳转分支（如未登录、已登录、库存不足等）；',
    '2. 已有页面直接调用 `miyoo_upsert_link` 从该元素锚点连过去；未实现页面按需先调用 `miyoo_upsert_board` 落占位画板或直接生成真实页面后再点亮；',
    '3. 为每条分支连线填上清晰的条件文案标签（`label`），避免遗漏分支或重复建板。',
  );
  return lines.join('\n');
}

/**
 * 解析意图对应的画布场景与源画板视图快照。
 */
export function resolveIntentSceneContext(/** @type {any} */ intent, /** @type {any} */ latestData, /** @type {any} */ latestModel, /** @type {any} */ latestScene) {
  const boardId = intent?.sourceBoardId;
  if (!boardId) return { sourceBoard: null, targetScene: latestScene, sceneBoards: [], rawSourceScene: null, viewSourceScene: null };
  const sourceBoard = latestScene?.boards?.find((/** @type {any} */ item) => item.id === boardId)
    ?? latestModel?.boards?.get?.(boardId)
    ?? null;
  if (!sourceBoard) {
    return { sourceBoard: null, targetScene: latestScene, sceneBoards: [], rawSourceScene: null, viewSourceScene: null };
  }
  const targetScene = latestScene?.boards?.some((/** @type {any} */ item) => item.id === sourceBoard.id)
    ? latestScene
    : (latestModel?.groupOf && latestModel?.scene
        ? latestModel.scene(latestModel.groupOf(sourceBoard.id))
        : latestScene);
  const rawSourceScene = (latestData?.canvas?.scenes ?? []).find((/** @type {any} */ item) => item.id === sourceBoard.id) ?? null;
  const viewSourceScene = (latestData?.view?.scenes ?? []).find((/** @type {any} */ item) => item.id === sourceBoard.id) ?? null;
  return {
    sourceBoard,
    targetScene,
    sceneBoards: targetScene?.boards ?? [],
    rawSourceScene,
    viewSourceScene,
  };
}

/**
 * 构造发送给 CompanionEntryPortal 的 ELEMENT 锚点（复用既有定位与元素归属语义）。
 */
export function createExpandIntentAnchor(/** @type {any} */ {
  intent,
  sceneId = null,
  anchorStore = null,
  cameraStore = null,
  bridges = null,
  planeRect = null,
}) {
  if (!intent?.id || !intent?.sourceBoardId) return null;
  const boardId = intent.sourceBoardId;
  const camera = cameraStore?.getSnapshot?.() ?? null;
  const vp = bridges?.get?.(boardId)?.state?.viewport ?? intent.viewport ?? null;
  const resolvedPlaneRect = planeRect ?? (cameraStore?.getPlane?.()?.getBoundingClientRect?.() ?? null);
  let boardRect = (anchorStore && camera && resolvedPlaneRect)
    ? anchorStore.projectBoardToScreen?.(boardId, camera, resolvedPlaneRect) ?? null
    : null;
  let elementRect = null;
  if (boardRect && intent.element?.rect && vp?.w > 0 && vp?.h > 0 && anchorStore?.resolveElementWorldBox) {
    const box = anchorStore.resolveElementWorldBox({ boardId, elementRect: intent.element.rect, viewport: vp, bridges });
    if (box && camera && resolvedPlaneRect) {
      const left = resolvedPlaneRect.left + camera.x + box.x * camera.zoom;
      const top = resolvedPlaneRect.top + camera.y + box.y * camera.zoom;
      const width = box.w * camera.zoom;
      const height = box.h * camera.zoom;
      elementRect = { left, top, width, height, right: left + width, bottom: top + height };
    }
  }
  if (!boardRect && typeof document !== 'undefined') {
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(boardId) : String(boardId).replace(/"/g, '\\"');
    const domNode = document.querySelector(`[data-board="${esc}"] .board-surface`) ?? document.querySelector(`[data-board="${esc}"] .device-content`);
    const raw = domNode?.getBoundingClientRect?.();
    if (raw && raw.width > 0 && raw.height > 0) {
      boardRect = { left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom, width: raw.width, height: raw.height };
    }
  }
  const rect = intent.element?.rect;
  const point = rect && vp?.w > 0 && vp?.h > 0
    ? {
        x: Math.max(0, Math.min(1, (rect.x + rect.w / 2) / vp.w)),
        y: Math.max(0, Math.min(1, (rect.y + rect.h / 2) / vp.h)),
      }
    : undefined;
  return {
    kind: 'element',
    sceneId,
    boardId,
    route: intent.sourceRoute || '/',
    selector: intent.element?.selector ?? '',
    elementText: intent.element?.text ?? null,
    tag: intent.element?.tag ?? null,
    ...(point ? { point } : {}),
    ...(elementRect ? { rect: elementRect } : {}),
    ...(boardRect ? { boardRect } : {}),
    elementOutOfView: !elementRect,
    expandIntentId: intent.id,
    expandIntentKind: intent.kind,
    expandIntentLabel: intent.label,
    expandPlaceholder: intent.placeholder,
    allowEmptySubmit: Boolean(intent.allowEmptySubmit),
  };
}

/**
 * 在发送瞬间原子落盘占位画板与锚点连线，并生成发给 Agent 的结构化指令。
 * 若上一次尝试已落盘成功而仅发送 Agent 失败，复用 `createdRef` 中的画板/连线 ID，避免重复建板。
 */
export async function executePlaceholderExpandSubmit(/** @type {any} */ {
  intent,
  userPrompt = '',
  getLatest,
  onPendingFocus,
  toLocalPosition,
  formatWriteError,
  createdRef = null,
}) {
  if (!intent?.sourceBoardId) return { ok: false, message: '展开上下文已失效，请重新触发' };
  const latest = getLatest();
  const {
    data: latestData,
    model: latestModel,
    scene: latestScene,
    history: latestHistory,
    patchDocument: patch,
    changeMode: setMode,
  } = latest;

  const reused = createdRef?.current;
  if (reused?.intentId === intent.id && reused?.sceneId && reused?.linkId) {
    const prompt = buildPlaceholderExpandPrompt({
      sourceBoardId: intent.sourceBoardId,
      sourceBoardTitle: intent.sourceBoardTitle,
      sourceRoute: intent.sourceRoute,
      element: intent.element,
      sceneId: reused.sceneId,
      linkId: reused.linkId,
      userPrompt,
    });
    return { ok: true, sceneId: reused.sceneId, linkId: reused.linkId, prompt, reused: true };
  }

  const { sourceBoard, sceneBoards, rawSourceScene, viewSourceScene } = resolveIntentSceneContext(
    intent, latestData, latestModel, latestScene,
  );
  if (!sourceBoard) return { ok: false, message: '来源画板已不存在，无法创建占位画板' };

  const existingIds = collectCanvasItemIds(latestData?.canvas);
  const built = buildExpandPlaceholderSceneAndLink({
    rawSourceScene,
    viewSourceScene,
    sourceBoard,
    element: intent.element,
    sourceRoute: intent.sourceRoute,
    viewport: intent.viewport,
    existingIds,
    userPrompt,
  });
  if (!built) return { ok: false, message: '无法构造占位画板数据' };

  const saved = await persistExpandedSceneAndLink({
    scene: built.scene,
    link: built.link,
    sourceBoard,
    sceneBoards,
    latestData,
    latestModel,
    latestHistory,
    patch,
    getLatestLayoutEtag: () => getLatest()?.data?.etags?.layout ?? latestData?.etags?.layout ?? null,
    computeExpandedBoardPlacement,
    toLocalPosition,
    formatWriteError,
  });
  if (!saved.ok) {
    return { ok: false, message: saved.message || '创建占位画板失败，请稍后重试' };
  }

  if (createdRef) {
    createdRef.current = { intentId: intent.id, sceneId: built.scene.id, linkId: built.link.id };
  }
  setMode?.('preview');
  onPendingFocus?.(built.scene.id);

  const prompt = buildPlaceholderExpandPrompt({
    sourceBoardId: sourceBoard.id,
    sourceBoardTitle: sourceBoard.title || intent.sourceBoardTitle,
    sourceRoute: intent.sourceRoute,
    element: intent.element,
    sceneId: built.scene.id,
    linkId: built.link.id,
    userPrompt,
  });
  return { ok: true, scene: built.scene, link: built.link, sceneId: built.scene.id, linkId: built.link.id, prompt };
}

/**
 * 统一编排展开意图提交：占位展开先落盘再派发（失败不发脏指令），分支展开直接拼装现有画板清单后派发。
 */
export async function submitExpandBoardIntent(/** @type {any} */ {
  intent,
  args = {},
  expandBoard,
  submitRegular,
}) {
  if (!intent || !expandBoard?.submitExpandIntent || !submitRegular) {
    return { ok: false, message: '展开编排未就绪，请重试' };
  }
  const prep = await expandBoard.submitExpandIntent({ intent, userPrompt: args.text ?? '' });
  if (!prep?.ok) {
    const message = prep?.message || '展开操作失败，请重试';
    args.onError?.({ message, code: null });
    return { ok: false, message };
  }
  let sendResult;
  try {
    sendResult = await submitRegular({ ...args, text: prep.prompt });
  } catch (err) {
    const e = /** @type {any} */ (err);
    const message = intent.kind === EXPAND_INTENT_KINDS.PLACEHOLDER
      ? `占位画板已创建，但发送给 AI 失败：${e?.message || '请检查 Agent 连接后重试'}`
      : (e?.message || '发送给 AI 失败，请稍后重试');
    args.onError?.({ message, code: e?.code ?? null });
    return { ok: false, message };
  }
  const sendOk = typeof sendResult === 'object' && sendResult !== null ? sendResult.ok !== false : sendResult !== false;
  if (!sendOk) {
    const message = (typeof sendResult === 'object' && sendResult?.message)
      || (intent.kind === EXPAND_INTENT_KINDS.PLACEHOLDER
        ? '占位画板已创建，但发送给 AI 失败，请检查 Agent 连接后重试'
        : '发送给 AI 失败，请稍后重试');
    return { ok: false, message };
  }
  expandBoard.clearIntent?.();
  return sendResult;
}
