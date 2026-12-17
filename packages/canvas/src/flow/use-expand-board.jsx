import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { boardLocalPosition } from '../canvas/canvas-guides.mjs';
import { writeMessage } from '../canvas/canvas-data';
import {
  buildExpandedLink,
  buildExpandedSceneAndLink,
  collectCanvasItemIds,
  computeExpandedBoardPlacement,
  findExistingLink,
  findExistingTargetBoard,
} from './expand-board-model.mjs';

export const EXPAND_NO_NAVIGATION_NOTICE = '当前元素未触发页面跳转';
export const EXPAND_BLOCKED_NOTICE = '不支持展开跨域或不安全协议链接';

export function useExpandBoard({
  data,
  model,
  scene,
  styles,
  patchDocument,
  locateBoard,
  changeMode,
  showTransientStatus,
}) {
  const [expanding, setExpanding] = useState(false);
  const [pendingFocusId, setPendingFocusId] = useState(null);
  const busyRef = useRef(false);
  const latestRef = useRef({ data, model, scene, styles, patchDocument, locateBoard, changeMode, showTransientStatus });
  latestRef.current = { data, model, scene, styles, patchDocument, locateBoard, changeMode, showTransientStatus };

  // 新建画板落盘并刷新模型后，再平滑定位过去，避免闭包读到旧 model。
  useEffect(() => {
    if (!pendingFocusId) return;
    if (!model.boards.has(pendingFocusId)) return;
    const targetId = pendingFocusId;
    setPendingFocusId(null);
    locateBoard(targetId, true);
  }, [pendingFocusId, model, locateBoard]);

  const expandSelectedElement = useCallback(async () => {
    if (busyRef.current) return false;
    const {
      data: currentData,
      model: currentModel,
      scene: currentScene,
      styles: currentStyles,
      patchDocument: patch,
      locateBoard: locate,
      changeMode: setMode,
      showTransientStatus: notify,
    } = latestRef.current;

    const { frame, element, selectedPage } = currentStyles ?? {};
    if (!frame?.request || !element?.selector || !selectedPage?.sceneId) return false;

    busyRef.current = true;
    setExpanding(true);
    try {
      const probe = await frame.request(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, {
        selector: element.selector,
        timeoutMs: 450,
      });

      if (!probe || probe.status === 'none' || probe.status === 'not-found') {
        notify?.(EXPAND_NO_NAVIGATION_NOTICE);
        return false;
      }
      if (probe.status === 'blocked') {
        notify?.(EXPAND_BLOCKED_NOTICE);
        return false;
      }
      if (probe.status !== 'captured' || !probe.path) return false;

      const sourceBoard = currentScene.boards.find(item => item.id === selectedPage.sceneId)
        ?? currentModel.boards.get(selectedPage.sceneId);
      if (!sourceBoard) return false;

      const rawSourceScene = (currentData.canvas?.scenes ?? []).find(item => item.id === sourceBoard.id) ?? null;
      const serviceId = rawSourceScene?.source?.service ?? sourceBoard.source?.service ?? null;
      const themeParam = serviceId
        ? (currentData.runtime?.services?.[serviceId]?.themeParam ?? '')
        : '';
      const existingIds = collectCanvasItemIds(currentData.canvas);
      const viewport = frame.state?.viewport ?? { w: sourceBoard.w, h: sourceBoard.h };

      // 1. 先查重：当前场景画布已存在同一规范化路径画板时直接连线并平滑定位过去。
      const existingBoard = findExistingTargetBoard({
        sceneBoards: currentScene.boards,
        sourceBoard,
        targetPath: probe.path,
        targetUrl: probe.url,
        themeParam,
      });
      if (existingBoard) {
        const duplicateLink = findExistingLink({
          edges: currentScene.edges,
          fromId: sourceBoard.id,
          toId: existingBoard.id,
        });
        if (!duplicateLink) {
          const link = buildExpandedLink({
            fromId: sourceBoard.id,
            toId: existingBoard.id,
            element,
            sourceRoute: selectedPage.route,
            viewport,
            existingIds,
          });
          const res = await patch('canvas', { op: 'addLink', link }, currentData.etags?.canvas);
          if (!res?.ok) {
            notify?.(writeMessage(res ?? { status: 500 }));
            return false;
          }
        }
        setMode?.('preview');
        locate?.(existingBoard.id, true);
        return true;
      }

      // 2. 不存在时在当前画板右侧空位新建同尺寸画板并原子建立锚点连线。
      const built = buildExpandedSceneAndLink({
        rawSourceScene,
        sourceBoard,
        targetPath: probe.path,
        targetUrl: probe.url,
        element,
        sourceRoute: selectedPage.route,
        viewport,
        existingIds,
        themeParam,
      });
      if (!built) {
        notify?.(EXPAND_BLOCKED_NOTICE);
        return false;
      }

      const worldPos = computeExpandedBoardPlacement({
        sourceBoard,
        sceneBoards: currentScene.boards,
      });
      const localPos = boardLocalPosition(currentModel, sourceBoard, worldPos);
      // 若同容器内已有画板尚未写入 layout.nodes，顺带锁定其当前坐标，避免新画板落盘后引起既有画板自动重排位移。
      const existingLayoutNodes = currentData.layout?.nodes ?? {};
      const layoutNodesPatch = { [built.scene.id]: localPos };
      for (const sibling of currentScene.boards) {
        if (sibling.parent !== sourceBoard.parent) continue;
        if (Object.hasOwn(existingLayoutNodes, sibling.id)) continue;
        layoutNodesPatch[sibling.id] = boardLocalPosition(currentModel, sibling, { x: sibling.x, y: sibling.y });
      }

      const canvasRes = await patch(
        'canvas',
        { op: 'addScene', scene: built.scene, link: built.link },
        currentData.etags?.canvas,
      );
      if (!canvasRes?.ok) {
        notify?.(writeMessage(canvasRes ?? { status: 500 }));
        return false;
      }

      const latestLayoutEtag = latestRef.current.data?.etags?.layout ?? currentData.etags?.layout ?? null;
      const layoutRes = await patch(
        'layout',
        { nodes: layoutNodesPatch },
        latestLayoutEtag,
      );
      if (layoutRes?.status === 409 && layoutRes.etag !== undefined) {
        await patch('layout', { nodes: layoutNodesPatch }, layoutRes.etag);
      }

      setMode?.('preview');
      setPendingFocusId(built.scene.id);
      return true;
    } catch {
      notify?.(EXPAND_NO_NAVIGATION_NOTICE);
      return false;
    } finally {
      busyRef.current = false;
      setExpanding(false);
    }
  }, []);

  return { expanding, expandSelectedElement };
}
