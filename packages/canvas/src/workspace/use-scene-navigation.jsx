import { useEffect, useMemo, useRef, useState } from 'react';
import { createCameraSession } from '../canvas/camera-session.mjs';
import { createSceneModel, overviewId } from './scene-model.mjs';
import { useSceneOrder } from './scene-nav';
import { sceneFromAddress } from './workspace-header';
import { canvasTabId } from './workspace-registry.mjs';
import {
  resolveAgentScene,
  resolveFirstBoardId,
  resolveInitialSceneId,
} from './scene-navigation-model.mjs';

/**
 * 画板工作区「场景导航」状态领域 hook：管理场景模型、相机会话、场景切换与画板定位。
 */
export function useSceneNavigation({ data, storage, connectResume, tabs }) {
  const model = useMemo(() => createSceneModel(data.view, data.layout, data.devices), [data]);
  const entries = useMemo(() => model.navigation.flatMap(group => group.items), [model]);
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
    : (entries.find(item => item.id === sceneId) ?? entries[0] ?? { id: overviewId, title: '全部场景' });
  const scene = useMemo(() => model.scene(current.id), [current, model]);
  const cameraOrigin = useRef(null);
  const cameraControlRef = useRef(null);
  const order = useSceneOrder(data.scope, storage);
  const actionsRef = useRef({});

  useEffect(() => {
    cameraSession.select(current.id);
    window.addEventListener('pagehide', cameraSession.flush);
    return () => window.removeEventListener('pagehide', cameraSession.flush);
  }, [cameraSession, current.id]);

  function firstBoard(item) {
    return resolveFirstBoardId(item, data.layout?.view?.focus);
  }

  function chooseScene(next) {
    tabs.activate(canvasTabId);
    actionsRef.current.closeNavigationDrawers?.();
    if (next.id === current.id) return;
    actionsRef.current.onLeaveReview?.();
    cameraOrigin.current = cameraSession.view(current.id);
    cameraSession.flush();
    cameraSession.select(next.id);
    actionsRef.current.onSwitchSceneBoard?.(firstBoard(model.scene(next.id)));
    setSceneId(next.id);
  }

  function locateBoard(id, animate = false) {
    if (!model.boards.has(id)) return false;
    tabs.activate(canvasTabId);
    if (!scene.boards.some(item => item.id === id)) {
      const group = entries.find(item => item.id === model.groupOf(id));
      if (!group) return false;
      chooseScene(group);
    }
    actionsRef.current.onLocateBoard?.(id, animate);
    return true;
  }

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
    order,
    cameraOrigin,
    cameraControlRef,
    firstBoard,
    chooseScene,
    locateBoard,
    agentScene,
    bindNavigationActions(actions) {
      actionsRef.current = actions;
    },
  };
}
