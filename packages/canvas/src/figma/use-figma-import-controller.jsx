// @ts-check
import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { sseTopicHub } from '../canvas/sse-topic-hub.mjs';
import { resolveSceneEntryById } from '../workspace/scene-navigation-model.mjs';
import {
  getFigmaImportJob,
  getFigmaTokenStatus,
  inspectFigmaSource,
  startFigmaImport,
} from './figma-api-client.mjs';

const FigmaImportDialog = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('./figma-import-dialog').then(m => ({ default: m.FigmaImportDialog })))
);
const FigmaImportProgress = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('./figma-import-progress').then(m => ({ default: m.FigmaImportProgress })))
);

const POLL_INTERVAL_MS = 1500;
const AUTO_DISMISS_DONE_MS = 5000;

/**
 * 归一化服务端与 SSE 推送的任务状态（`completed` → `done`、`failed` → `error`）
 * @param {any} rawJob
 */
export function normalizeFigmaJobSnapshot(rawJob) {
  if (!rawJob || typeof rawJob !== 'object') return null;
  const rawStatus = String(rawJob.status ?? '').toLowerCase();
  const status = rawStatus === 'completed' || rawStatus === 'done' || rawJob.phase === 'done'
    ? 'done'
    : (rawStatus === 'failed' || rawStatus === 'error' || rawJob.phase === 'error' ? 'error' : 'running');
  return {
    ...rawJob,
    status,
    phase: status === 'error' ? 'error' : (status === 'done' ? 'done' : (rawJob.phase || 'fetching_nodes')),
  };
}

/**
 * Figma 导入控制器 Hook：
 * - 管理导入弹窗与预填数据
 * - 承接画布剪贴板 `figma-clipboard` / `figma-url` 粘贴分流（`mode === 'nodes'` 且已配 Token 直接启动导入并弹进度胶囊，否则打开预填弹窗）
 * - 订阅 SSE `figma-import-progress` 并提供轮询兜底
 * - 导入完成后自动刷新并跳转/选中新创建的场景或画板
 * @param {{
 *   enabled?: boolean,
 *   currentSceneId?: string | null,
 *   entries?: any[],
 *   model?: any,
 *   chooseScene?: ((entry: any) => void) | null,
 *   selectBoard?: ((id: string, user?: boolean) => void) | null,
 *   refreshData?: (() => Promise<any>) | null,
 *   showTransientStatus?: ((msg: string) => void) | null,
 * }} params
 */
export function useFigmaImportController({
  enabled = true,
  currentSceneId = null,
  entries = [],
  model = null,
  chooseScene = null,
  selectBoard = null,
  refreshData = null,
  showTransientStatus = null,
}) {
  const [dialogState, setDialogState] = useState(/** @type {{
    open: boolean,
    initialUrl: string,
    initialClipboardHtml: string,
    initialInspectResult: any,
    targetSceneId: string | null,
    pastePoint: { x: number, y: number } | null,
  }} */ ({
    open: false,
    initialUrl: '',
    initialClipboardHtml: '',
    initialInspectResult: null,
    targetSceneId: null,
    pastePoint: null,
  }));
  const [activeJob, setActiveJob] = useState(/** @type {any} */ (null));
  const [pendingFocus, setPendingFocus] = useState(/** @type {{ sceneId: string | null, boardId: string | null } | null} */ (null));
  const lastPayloadRef = useRef(/** @type {any} */ (null));
  const activeJobIdRef = useRef(/** @type {string | null} */ (null));
  const completedJobIdsRef = useRef(/** @type {Set<string>} */ (new Set()));
  const latestRef = useRef({ enabled, currentSceneId, entries, model, chooseScene, selectBoard, refreshData, showTransientStatus });
  latestRef.current = { enabled, currentSceneId, entries, model, chooseScene, selectBoard, refreshData, showTransientStatus };

  const resolveDefaultSceneId = useCallback(() => {
    const id = latestRef.current.currentSceneId;
    return id && !String(id).startsWith(':') ? id : null;
  }, []);

  const openDialog = useCallback((/** @type {{ url?: string, clipboardHtml?: string, inspectResult?: any, targetSceneId?: string | null, pastePoint?: { x: number, y: number } | null }} */ opts = {}) => {
    if (!latestRef.current.enabled) return;
    setDialogState({
      open: true,
      initialUrl: opts?.url ?? '',
      initialClipboardHtml: opts?.clipboardHtml ?? '',
      initialInspectResult: opts?.inspectResult ?? null,
      targetSceneId: opts?.targetSceneId !== undefined ? opts.targetSceneId : resolveDefaultSceneId(),
      pastePoint: opts?.pastePoint ?? null,
    });
  }, [resolveDefaultSceneId]);

  const closeDialog = useCallback(() => {
    setDialogState(prev => ({
      ...prev,
      open: false,
      initialInspectResult: null,
    }));
  }, []);

  const applyJobUpdate = useCallback((/** @type {any} */ rawJob) => {
    const normalized = normalizeFigmaJobSnapshot(rawJob);
    if (!normalized?.jobId) return;
    activeJobIdRef.current = normalized.jobId;
    setActiveJob(normalized);

    if (normalized.status === 'done' && !completedJobIdsRef.current.has(normalized.jobId)) {
      completedJobIdsRef.current.add(normalized.jobId);
      const createdSceneId = Array.isArray(normalized.createdSceneIds) ? (normalized.createdSceneIds[0] ?? null) : null;
      const createdBoardId = Array.isArray(normalized.createdBoardIds) ? (normalized.createdBoardIds[0] ?? null) : null;
      if (createdSceneId || createdBoardId) {
        setPendingFocus({ sceneId: createdSceneId, boardId: createdBoardId });
      }
      void latestRef.current.refreshData?.();
    }
  }, []);

  const trackJob = useCallback((/** @type {string} */ jobId, /** @type {any} */ retryPayload = null) => {
    if (!jobId) return;
    if (retryPayload) lastPayloadRef.current = retryPayload;
    activeJobIdRef.current = jobId;
    setActiveJob({
      jobId,
      status: 'running',
      phase: 'fetching_nodes',
      completed: 0,
      total: 0,
      message: '正在启动 Figma 导入…',
      warnings: [],
    });
  }, []);

  const handleFigmaPaste = useCallback(async (/** @type {{ kind: string, url?: string, clipboardHtml?: string, pastePoint?: { x: number, y: number } | null, targetSceneId?: string | null }} */ paste) => {
    if (!latestRef.current.enabled || !paste) return;
    const targetSceneId = paste.targetSceneId !== undefined ? paste.targetSceneId : resolveDefaultSceneId();
    const pastePoint = paste.pastePoint ?? null;
    try {
      const tokenStatus = await getFigmaTokenStatus();
      if (!tokenStatus?.configured) {
        openDialog({ url: paste.url, clipboardHtml: paste.clipboardHtml, targetSceneId, pastePoint });
        return;
      }
      const inspected = await inspectFigmaSource({
        ...(paste.url ? { url: paste.url } : {}),
        ...(paste.clipboardHtml ? { clipboardHtml: paste.clipboardHtml } : {}),
      });
      if (inspected?.mode === 'nodes' && Array.isArray(inspected.targetNodeIds) && inspected.targetNodeIds.length > 0) {
        const payload = {
          fileKey: inspected.fileKey,
          scope: /** @type {'nodes'} */ ('nodes'),
          nodeIds: inspected.targetNodeIds,
          targetSceneId,
          importPrototypeLinks: true,
          pastePoint,
        };
        const started = await startFigmaImport(payload);
        if (started?.jobId) {
          trackJob(started.jobId, payload);
          return;
        }
      }
      openDialog({
        url: paste.url,
        clipboardHtml: paste.clipboardHtml,
        inspectResult: inspected,
        targetSceneId,
        pastePoint,
      });
    } catch {
      openDialog({ url: paste.url, clipboardHtml: paste.clipboardHtml, targetSceneId, pastePoint });
    }
  }, [openDialog, resolveDefaultSceneId, trackJob]);

  const dismissJob = useCallback(() => {
    activeJobIdRef.current = null;
    setActiveJob(null);
  }, []);

  const retryJob = useCallback(async () => {
    const payload = lastPayloadRef.current;
    if (!payload) {
      openDialog();
      return;
    }
    try {
      const started = await startFigmaImport(payload);
      if (started?.jobId) trackJob(started.jobId, payload);
    } catch (/** @type {any} */ error) {
      latestRef.current.showTransientStatus?.(error?.message || '重试 Figma 导入失败');
    }
  }, [openDialog, trackJob]);

  // 订阅 SSE figma-import-progress 推送
  useEffect(() => {
    if (!enabled) return undefined;
    return sseTopicHub.subscribe('figma-import-progress', (/** @type {any} */ payload) => {
      if (!payload?.jobId) return;
      if (!activeJobIdRef.current || activeJobIdRef.current === payload.jobId) {
        applyJobUpdate(payload);
      }
    });
  }, [enabled, applyJobUpdate]);

  // 轮询兜底：仅在任务处于 running 时激活，结束自动停表
  const activeJobId = activeJob?.jobId ?? null;
  const activeJobStatus = activeJob?.status ?? null;
  useEffect(() => {
    if (!enabled || !activeJobId || activeJobStatus !== 'running') return undefined;
    let alive = true;
    const poll = async () => {
      try {
        const res = await getFigmaImportJob(activeJobId);
        if (alive && res?.job) applyJobUpdate(res.job);
      } catch {
        /* 轮询单次失败不中断，等待下一次 SSE 或轮询 */
      }
    };
    const timer = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [enabled, activeJobId, activeJobStatus, applyJobUpdate]);

  // 无告警的已完成任务自动淡出
  const activeWarningsCount = Array.isArray(activeJob?.warnings) ? activeJob.warnings.length : 0;
  useEffect(() => {
    if (!activeJobId || activeJobStatus !== 'done' || activeWarningsCount > 0) return undefined;
    const timer = setTimeout(() => {
      setActiveJob((/** @type {any} */ prev) => (prev?.jobId === activeJobId ? null : prev));
      if (activeJobIdRef.current === activeJobId) activeJobIdRef.current = null;
    }, AUTO_DISMISS_DONE_MS);
    return () => clearTimeout(timer);
  }, [activeJobId, activeJobStatus, activeWarningsCount]);

  // 导入落盘刷新后自动跳转至新场景并选中新画板
  useEffect(() => {
    if (!pendingFocus) return;
    let resolved = false;
    if (pendingFocus.sceneId) {
      const targetEntry = resolveSceneEntryById(pendingFocus.sceneId, entries);
      if (targetEntry) {
        chooseScene?.(targetEntry);
        resolved = true;
      }
    }
    if (pendingFocus.boardId && model?.boards?.has?.(pendingFocus.boardId)) {
      selectBoard?.(pendingFocus.boardId, true);
      resolved = true;
    }
    if (resolved) setPendingFocus(null);
  }, [pendingFocus, entries, model, chooseScene, selectBoard]);

  return {
    dialogState,
    activeJob,
    openDialog,
    closeDialog,
    trackJob,
    dismissJob,
    retryJob,
    handleFigmaPaste,
  };
}

/**
 * 统一挂载 Figma 导入弹窗与进度胶囊（供 WorkspaceOverlaysFooter 薄挂载）
 * @param {{ controller: any }} props
 */
export function FigmaImportOverlays({ controller }) {
  if (!controller) return null;
  const { dialogState, activeJob, closeDialog, trackJob, dismissJob, retryJob } = controller;
  return (
    <>
      {dialogState?.open && (
        <Suspense fallback={null}>
          <FigmaImportDialog
            open={dialogState.open}
            onClose={closeDialog}
            initialUrl={dialogState.initialUrl}
            initialClipboardHtml={dialogState.initialClipboardHtml}
            initialInspectResult={dialogState.initialInspectResult}
            targetSceneId={dialogState.targetSceneId}
            pastePoint={dialogState.pastePoint}
            onJobStarted={trackJob}
          />
        </Suspense>
      )}
      {activeJob && (
        <Suspense fallback={null}>
          <FigmaImportProgress
            job={activeJob}
            onDismiss={dismissJob}
            onRetry={retryJob}
          />
        </Suspense>
      )}
    </>
  );
}
