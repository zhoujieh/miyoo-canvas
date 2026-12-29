// @ts-check
import { useEffect, useMemo, useRef, useState } from 'react';
import { createCameraSession } from '../canvas/camera-session.mjs';
import { SECTION_DEFAULT_HEIGHT, SECTION_DEFAULT_WIDTH, createSectionId } from '../canvas/section-model.mjs';
import { createSceneModel, overviewId } from './scene-model.mjs';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';
import {
  nextCategoryTitle,
  nextSceneTitle,
  resolveAgentScene,
  resolveFirstBoardId,
  resolveInitialSceneId,
  resolveNeighborSceneAfterDelete,
  resolveNewScenePlacement,
  sceneFromAddress,
} from './scene-navigation-model.mjs';

/**
 * 画板工作区「场景导航」状态领域 hook：管理场景模型、相机会话、场景切换与画板定位。
 * @param {{
 *   data: any,
 *   storage: Storage | null | undefined,
 *   connectResume: any,
 *   commandBus?: import('../lib/command-bus.mjs').CommandBus | null,
 *   onActivateCanvas?: (() => void) | null,
 * }} params
 */
export function useSceneNavigation({ data, storage, connectResume, commandBus = null, onActivateCanvas = null }) {
  const model = useMemo(() => createSceneModel(data.view, data.layout, data.devices), [data.view, data.layout, data.devices]);
  const entries = useMemo(() => model.navigation.flatMap((/** @type {any} */ group) => group.items), [model]);
  const [cameraSession] = useState(() => createCameraSession(data.scope, [...entries, { id: overviewId }], storage));
  const resumeBoardId = connectResume?.boardId && model.boards.has(connectResume.boardId)
    ? connectResume.boardId
    : null;
  const resumeEdit = Boolean(resumeBoardId && connectResume?.mode === 'edit');
  const [sceneId, setSceneId] = useState(() => resolveInitialSceneId({
    requestedSceneId: sceneFromAddress(),
    entries,
    resumeBoardId,
    savedSceneId: cameraSession.initialScene,
    model,
  }));
  const current = sceneId === overviewId
    ? { id: overviewId, title: '全部场景' }
    : (entries.find((/** @type {any} */ item) => item.id === sceneId) ?? entries[0] ?? { id: overviewId, title: '全部场景' });
  const scene = useMemo(() => model.scene(current.id), [current.id, model]);
  /** @type {import('react').MutableRefObject<{ sceneId: string } | null>} */
  const cameraOrigin = useRef(null);
  /** @type {import('react').MutableRefObject<any>} */
  const cameraControlRef = useRef(null);

  useEffect(() => {
    cameraSession.select(current.id);
    window.addEventListener('pagehide', cameraSession.flush);
    return () => window.removeEventListener('pagehide', cameraSession.flush);
  }, [cameraSession, current.id]);

  /** @param {any} item */
  function firstBoard(item) {
    return resolveFirstBoardId(item, data.layout?.view?.focus);
  }

  function activateCanvas() {
    if (onActivateCanvas) onActivateCanvas();
    else commandBus?.dispatch(WORKSPACE_COMMANDS.ACTIVATE_CANVAS);
  }

  /** @param {{ id: string, title?: string }} next */
  function chooseScene(next) {
    activateCanvas();
    commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_NAVIGATION_DRAWERS);
    if (next.id === current.id) return;
    commandBus?.dispatch(WORKSPACE_COMMANDS.LEAVE_REVIEW);
    cameraOrigin.current = { sceneId: next.id };
    cameraSession.flush();
    cameraSession.select(next.id);
    commandBus?.dispatch(WORKSPACE_COMMANDS.SWITCH_SCENE_BOARD, null);
    setSceneId(next.id);
  }

  /**
   * @param {string} id
   * @param {boolean} [animate]
   */
  function locateBoard(id, animate = false) {
    if (!model.boards.has(id)) return false;
    activateCanvas();
    if (!scene.boards.some((/** @type {any} */ item) => item.id === id)) {
      const group = entries.find((/** @type {any} */ item) => item.id === model.groupOf(id));
      if (!group) return false;
      chooseScene(group);
    }
    commandBus?.dispatch(WORKSPACE_COMMANDS.LOCATE_BOARD, { id, animate });
    return true;
  }

  /** @param {any} agent */
  function agentScene(agent) {
    return resolveAgentScene(agent, entries, model);
  }

  return {
    model,
    entries,
    cameraSession,
    resumeBoardId,
    resumeEdit,
    current,
    scene,
    cameraOrigin,
    cameraControlRef,
    firstBoard,
    chooseScene,
    locateBoard,
    agentScene,
  };
}

/**
 * 左侧场景菜单的新建、重命名与删除动作，含默认激活改名与删后平滑切回首场景。
 * @param {{
 *   data: any,
 *   model: any,
 *   history: any,
 *   current: any,
 *   entries: any[],
 *   chooseScene: (next: any) => void,
 *   selectedList: string[],
 *   onClearSelection?: (() => void) | null,
 * }} params
 */
export function useSceneActions({ data, model, history, current, entries, chooseScene, selectedList, onClearSelection }) {
  const [editingSceneId, setEditingSceneId] = useState(/** @type {string | null} */ (null));

  const renameScene = async (/** @type {string} */ id, /** @type {string} */ title) => {
    const res = await history.updateGroup(id, { title });
    if (res && !res.ok) history.report(res);
    return res;
  };

  const updateSceneIcon = async (/** @type {string} */ id, /** @type {string | null} */ navIcon) => {
    const res = await history.updateGroup(id, { navIcon: navIcon ?? null });
    if (res && !res.ok) history.report(res);
    return res;
  };

  const deleteScene = async (/** @type {string} */ id) => {
    const fallback = current.id === id
      ? resolveNeighborSceneAfterDelete(entries, id)
      : null;
    const res = await history.deleteGroup(id);
    if (res?.ok) {
      if (selectedList.includes(id)) onClearSelection?.();
      if (editingSceneId === id) setEditingSceneId(null);
      if (current.id === id) {
        chooseScene(fallback ?? { id: overviewId, title: '全部场景' });
      }
    } else if (res && !res.ok) {
      history.report(res);
    }
  };

  const createScene = async () => {
    if (history.pending || !data.canvas) return;
    const taken = new Set([
      ...(data.canvas.groups ?? []).map((/** @type {any} */ item) => item?.id),
      ...(data.canvas.pages ?? []).map((/** @type {any} */ item) => item?.id),
      ...(data.canvas.scenes ?? []).map((/** @type {any} */ item) => item?.id),
    ].filter(Boolean));
    const id = createSectionId(taken, 'scene');
    const title = nextSceneTitle(data.canvas.groups ?? []);
    const { category, kind, index } = resolveNewScenePlacement(model?.navigation ?? [], data.canvas.groups ?? [], current?.id);
    const res = await history.addGroup(
      { id, title, kind, nav: true, ...(category ? { category } : {}) },
      { x: 0, y: 0, w: SECTION_DEFAULT_WIDTH, h: SECTION_DEFAULT_HEIGHT },
      [],
      { index },
    );
    if (!res?.ok) {
      if (res) history.report(res);
      return;
    }
    chooseScene({ id, title });
    setEditingSceneId(id);
  };

  const createCategory = async () => {
    if (history.pending || !data.canvas) return;
    const taken = new Set([
      ...(data.canvas.groups ?? []).map((/** @type {any} */ item) => item?.id),
      ...(data.canvas.pages ?? []).map((/** @type {any} */ item) => item?.id),
      ...(data.canvas.scenes ?? []).map((/** @type {any} */ item) => item?.id),
    ].filter(Boolean));
    const id = createSectionId(taken, 'scene');
    const category = nextCategoryTitle(model?.navigation ?? []);
    const title = nextSceneTitle(data.canvas.groups ?? []);
    const res = await history.addGroup(
      { id, title, kind: 'free', nav: true, category },
      { x: 0, y: 0, w: SECTION_DEFAULT_WIDTH, h: SECTION_DEFAULT_HEIGHT },
      [],
    );
    if (!res?.ok) {
      if (res) history.report(res);
      return;
    }
    chooseScene({ id, title });
    setEditingSceneId(id);
  };

  const moveSceneToCategory = async (/** @type {{ id: string, category: string | null, ids: string[] }} */ { id, category, ids }) => {
    const res = await history.moveSceneToCategory(id, category, ids);
    if (res && !res.ok) history.report(res);
    return res;
  };

  const reorderScenes = async (/** @type {string[]} */ ids) => {
    const res = await history.reorderGroups(ids);
    if (res && !res.ok) history.report(res);
    return res;
  };

  const renameCategory = async (/** @type {any[]} */ items) => {
    const res = await history.renameCategory(items);
    if (res && !res.ok) history.report(res);
    return res;
  };

  const deleteCategory = async (/** @type {string[]} */ ids) => {
    const idSet = new Set((ids ?? []).filter(Boolean));
    if (!idSet.size) return;
    const remaining = entries.filter(item => !idSet.has(item.id) && !String(item.id).startsWith(':'));
    const currentDeleted = idSet.has(current.id);
    const fallback = currentDeleted ? (remaining[0] ?? null) : null;
    const nextTarget = currentDeleted
      ? (resolveNeighborSceneAfterDelete(entries.filter(item => item.id === current.id || !idSet.has(item.id)), current.id) ?? fallback)
      : null;
    const res = await history.deleteCategory([...idSet], current.id);
    if (res?.ok) {
      if (selectedList.some(itemId => idSet.has(itemId))) onClearSelection?.();
      if (editingSceneId && idSet.has(editingSceneId)) setEditingSceneId(null);
      if (currentDeleted) {
        chooseScene(nextTarget ?? { id: overviewId, title: '全部场景' });
      }
    } else if (res && !res.ok) {
      history.report(res);
    }
    return res;
  };

  return {
    editingSceneId,
    setEditingSceneId,
    renameScene,
    updateSceneIcon,
    deleteScene,
    createScene,
    createCategory,
    reorderScenes,
    renameCategory,
    deleteCategory,
    moveSceneToCategory,
  };
}

/**
 * 包装属性历史恢复回调：撤销删除导航场景/分组时切回原场景，重做删除当前场景时就近切到相邻场景。
 * @param {any} entry
 * @param {boolean} redo
 * @param {{ currentId: string | null, entries: any[], chooseScene: (next: any) => void }} ctx
 */
export function applySceneRestoreTransition(entry, redo, { currentId, entries, chooseScene }) {
  if (entry?.kind === 'deleteCategory') {
    const rootSet = new Set(entry.rootIds ?? []);
    if (!redo) {
      const targetId = entry.activeSceneId ?? entry.rootIds?.[0];
      const saved = (entry.groups ?? []).find((/** @type {any} */ g) => g?.item?.id === targetId)?.item;
      if (saved?.id) chooseScene({ id: saved.id, title: saved.title ?? saved.id });
    } else if (rootSet.has(currentId)) {
      const filtered = entries.filter(item => item.id === currentId || !rootSet.has(item.id));
      const next = resolveNeighborSceneAfterDelete(filtered, currentId ?? undefined);
      chooseScene(next ?? { id: overviewId, title: '全部场景' });
    }
    return;
  }
  if (entry?.kind !== 'deleteGroup') return;
  const item = entry.group?.item;
  if (!item?.id || item.kind === 'section' || item.nav === false) return;
  if (!redo) {
    chooseScene({ id: item.id, title: item.title ?? item.id });
  } else if (currentId === item.id) {
    const next = resolveNeighborSceneAfterDelete(entries, item.id);
    chooseScene(next ?? { id: overviewId, title: '全部场景' });
  }
}
