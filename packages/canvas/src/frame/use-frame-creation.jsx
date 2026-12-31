// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { createBlankFrame } from '../figma/figma-api-client.mjs';
import { collectCanvasItemIds, makeUniqueCanvasId } from '../flow/expand-board-model.mjs';
import { clampFrameSize, nextFrameTitle, snapToGrid } from './frame-preset-model.mjs';

const PRESET_PLACEMENT_GAP = 64;

/**
 * 为点击预设创建的 Frame 计算不与当前场景画板重叠的世界坐标
 * @param {any} scene
 * @returns {{ x: number, y: number }}
 */
export function resolveFramePresetPlacement(scene) {
  const boards = Array.isArray(scene?.boards) ? scene.boards : [];
  if (boards.length === 0) return { x: 0, y: 0 };
  let maxRight = -Infinity;
  let alignY = 0;
  for (const board of boards) {
    if (!Number.isFinite(board?.x) || !Number.isFinite(board?.w)) continue;
    const right = board.x + board.w;
    if (right > maxRight) {
      maxRight = right;
      alignY = Number.isFinite(board?.y) ? board.y : 0;
    }
  }
  if (!Number.isFinite(maxRight)) return { x: 0, y: 0 };
  return {
    x: snapToGrid(maxRight + PRESET_PLACEMENT_GAP),
    y: snapToGrid(alignY),
  };
}

/**
 * 新建 Frame 胶水 Hook（预设点击与画布拖拽拉框共用）：
 * 调用 `POST /api/frames` 生成空白静态 HTML → 经 `history.addScene` 写入画布与坐标（支持 `⌘Z / ⌘⇧Z` 撤销重做）→ 切回 `preview` 并选中。
 * @param {{
 *   data: any,
 *   model?: any,
 *   scene: any,
 *   current: any,
 *   history: any,
 *   changeMode: (mode: string) => void,
 *   onSelect?: ((id: string, user?: boolean) => void) | null,
 *   locateBoard?: ((id: string, animate?: boolean) => boolean) | null,
 *   showTransientStatus?: ((msg: string) => void) | null,
 *   canEditCanvas?: boolean,
 * }} params
 */
export function useFrameCreation({
  data,
  model = null,
  scene,
  current,
  history,
  changeMode,
  onSelect = null,
  locateBoard = null,
  showTransientStatus = null,
  canEditCanvas = true,
}) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [pendingFocusId, setPendingFocusId] = useState(/** @type {string | null} */ (null));
  const busyRef = useRef(false);
  const latestRef = useRef({ data, scene, current, history, changeMode, onSelect, locateBoard, showTransientStatus, canEditCanvas });
  latestRef.current = { data, scene, current, history, changeMode, onSelect, locateBoard, showTransientStatus, canEditCanvas };

  // 新建 Frame 落盘并进入 model.boards 后，复用既有 locateBoard 平滑将镜头聚焦到新画板
  useEffect(() => {
    if (!pendingFocusId || !model?.boards?.has?.(pendingFocusId)) return;
    const targetId = pendingFocusId;
    setPendingFocusId(null);
    locateBoard?.(targetId, true);
  }, [pendingFocusId, model, locateBoard]);

  const createFrame = useCallback(async (/** @type {{ width: number, height: number, x: number, y: number, device?: any, title?: string }} */ spec) => {
    const cur = latestRef.current;
    if (!cur.canEditCanvas || busyRef.current || !cur.data?.canvas || !cur.history?.addScene) return null;
    busyRef.current = true;
    setPending(true);
    setNotice('');
    try {
      const { w, h } = clampFrameSize(spec.width, spec.height);
      const existingBoards = cur.data.canvas.scenes ?? cur.scene?.boards ?? [];
      const title = (typeof spec.title === 'string' && spec.title.trim()) || nextFrameTitle(existingBoards);
      const created = await createBlankFrame({ title, width: w, height: h });
      const frameId = created?.frameId;
      const framePath = created?.path;
      if (!frameId || !framePath) {
        throw new Error('服务端未返回有效的 Frame 路径');
      }
      const takenIds = collectCanvasItemIds(cur.data.canvas);
      const sceneId = makeUniqueCanvasId(frameId, takenIds, 'frame');
      const parent = cur.current?.id && !String(cur.current.id).startsWith(':') ? cur.current.id : undefined;
      const sceneItem = {
        id: sceneId,
        title,
        device: spec.device ?? { w, h },
        source: {
          kind: 'frame',
          frameId,
          path: framePath,
          origin: 'manual',
        },
        ...(parent ? { parent } : {}),
      };
      const outcome = await cur.history.addScene(sceneItem, {
        layoutNodes: { [sceneId]: { x: Math.round(spec.x), y: Math.round(spec.y) } },
      });
      if (!outcome?.ok) {
        const msg = outcome?.diagnostics?.find((/** @type {any} */ d) => d?.level === 'error')?.message || '写入新 Frame 到画布失败';
        setNotice(msg);
        cur.showTransientStatus?.(msg);
        return null;
      }
      cur.changeMode('preview');
      cur.onSelect?.(sceneId, true);
      if (cur.locateBoard) setPendingFocusId(sceneId);
      return sceneId;
    } catch (/** @type {any} */ error) {
      const msg = error?.message || '新建 Frame 失败';
      setNotice(msg);
      cur.showTransientStatus?.(msg);
      return null;
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  }, []);

  const createFromPreset = useCallback((/** @type {{ label?: string, w: number, h: number, device?: string }} */ preset) => {
    if (!preset) return Promise.resolve(null);
    const point = resolveFramePresetPlacement(latestRef.current.scene);
    return createFrame({
      width: preset.w,
      height: preset.h,
      x: point.x,
      y: point.y,
      device: preset.device || { w: Math.round(preset.w), h: Math.round(preset.h) },
    });
  }, [createFrame]);

  const createFromRect = useCallback((/** @type {{ x: number, y: number, w: number, h: number }} */ rect) => {
    if (!rect) return Promise.resolve(null);
    return createFrame({
      width: rect.w,
      height: rect.h,
      x: rect.x,
      y: rect.y,
      device: { w: Math.round(rect.w), h: Math.round(rect.h) },
    });
  }, [createFrame]);

  return {
    pending,
    notice,
    createFromPreset,
    createFromRect,
  };
}
