// @ts-check
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PanelHeader as RawPanelHeader, PanelShell as RawPanelShell } from '../ui';
import {
  Badge,
  Button,
  Dialog as RawDialog,
  HStack,
  Switch,
  Text,
  TextInput,
} from '../ui/controls';
import { Glyph } from '../ui/icons';
import { getOverlayTransition, motion, MOTION_PRESETS, useReducedMotion } from '../ui/motion';
import { getFigmaTokenStatus, inspectFigmaSource, startFigmaImport } from './figma-api-client.mjs';
import { parseFigmaUrlPreview } from './figma-clipboard-detect.mjs';
import { FigmaTokenCard } from './figma-token-card.jsx';
import './figma.css';

const Dialog = /** @type {import('react').ComponentType<any>} */ (RawDialog);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const PanelHeader = /** @type {import('react').ComponentType<any>} */ (RawPanelHeader);

/**
 * 构建导入请求载荷
 * @param {{ inspectResult: any, isNodeMode: boolean, selectedPageIds: string[], targetSceneId: string | null, importPrototypeLinks: boolean, pastePoint: { x: number, y: number } | null }} params
 */
function buildFigmaImportPayload({
  inspectResult,
  isNodeMode,
  selectedPageIds,
  targetSceneId,
  importPrototypeLinks,
  pastePoint,
}) {
  const base = {
    fileKey: inspectResult.fileKey,
    targetSceneId: targetSceneId ?? null,
    importPrototypeLinks,
    pastePoint: pastePoint ?? null,
  };
  return isNodeMode
    ? { ...base, scope: /** @type {'nodes'} */ ('nodes'), nodeIds: inspectResult.targetNodeIds ?? [] }
    : { ...base, scope: /** @type {'pages'} */ ('pages'), pageIds: selectedPageIds };
}

/**
 * Figma 链接输入与预检按钮行
 * @param {{ urlInput: string, inspecting: boolean, onUrlChange: (value: string) => void, onSubmit: () => void }} props
 */
function FigmaUrlInputRow({ urlInput, inspecting, onUrlChange, onSubmit }) {
  return (
    <div className="figma-dialog-url-row">
      <div className="figma-dialog-url-input">
        <TextInput
          size="sm"
          width="100%"
          label="Figma 链接"
          isLabelHidden
          placeholder="粘贴 Figma 文件或画板链接"
          value={urlInput}
          onChange={onUrlChange}
          onKeyDown={(/** @type {KeyboardEvent} */ event) => {
            if (event.key === 'Enter' && !inspecting) {
              event.preventDefault();
              onSubmit();
            }
          }}
          data-testid="figma-import-url-input"
        />
      </div>
      <Button
        size="sm"
        variant="secondary"
        label="读取"
        isLoading={inspecting}
        data-testid="figma-import-inspect-btn"
        onClick={onSubmit}
      />
    </div>
  );
}

/**
 * Figma 预检结果与 Page 勾选区
 * @param {{
 *   inspectResult: any,
 *   isNodeMode: boolean,
 *   pages: any[],
 *   selectedPageIds: string[],
 *   allSelected: boolean,
 *   targetSceneId: string | null,
 *   onToggleAll: () => void,
 *   onTogglePage: (pageId: string) => void,
 * }} props
 */
function FigmaInspectSummary({
  inspectResult,
  isNodeMode,
  pages,
  selectedPageIds,
  allSelected,
  targetSceneId,
  onToggleAll,
  onTogglePage,
}) {
  return (
    <div className="ui-card figma-dialog-summary" data-testid="figma-import-summary">
      <div className="figma-dialog-summary-head">
        <span className="figma-dialog-file-title">{inspectResult.fileName || inspectResult.fileKey}</span>
        <Badge variant="neutral" label={isNodeMode ? '单节点导入' : '整文件导入'} />
      </div>

      {inspectResult.mode === 'fallback-file' && (
        <p className="figma-dialog-note">
          未解析出剪贴板中的具体节点 ID，已自动回退为整文件 Page 选择模式
        </p>
      )}

      {isNodeMode ? (
        <p className="figma-dialog-note" data-testid="figma-import-node-summary">
          将导入 {(inspectResult.targetNodeIds ?? []).length} 个目标节点到{targetSceneId ? `场景 ${targetSceneId}` : '当前画布'}
        </p>
      ) : (
        <>
          <div className="figma-page-toolbar">
            <Text type="caption" color="secondary">
              每个 Page 会映射为一个左侧场景
            </Text>
            <Button
              size="sm"
              variant="ghost"
              label={allSelected ? '取消全选' : '全选'}
              data-testid="figma-import-toggle-all"
              onClick={onToggleAll}
            />
          </div>
          <div className="figma-page-list" role="group" aria-label="选择要导入的 Pages">
            {pages.map((/** @type {any} */ page) => {
              const selected = selectedPageIds.includes(page.id);
              return (
                <button
                  key={page.id}
                  type="button"
                  className="figma-page-row ui-pill"
                  aria-pressed={selected}
                  data-testid={`figma-page-option-${page.id}`}
                  onClick={() => onTogglePage(page.id)}
                >
                  <span className="figma-page-row-left">
                    <span className="figma-page-check" aria-hidden="true">
                      {selected && <Glyph name="Check" size={12} />}
                    </span>
                    <span className="figma-page-name">{page.name}</span>
                  </span>
                  <span className="figma-page-counts">
                    {page.frameCount ?? 0} Frame · {page.sectionCount ?? 0} Section
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * 管理 FigmaImportDialog 的表单、预检与启动导入状态
 * @param {{
 *   open: boolean,
 *   initialUrl: string,
 *   initialClipboardHtml: string,
 *   initialInspectResult: any,
 *   targetSceneId: string | null,
 *   pastePoint: { x: number, y: number } | null,
 *   onJobStarted: ((jobId: string, payload?: any) => void) | null,
 *   onClose: (() => void) | null,
 * }} params
 */
function useFigmaImportDialogState({
  open,
  initialUrl,
  initialClipboardHtml,
  initialInspectResult,
  targetSceneId,
  pastePoint,
  onJobStarted,
  onClose,
}) {
  const [form, setForm] = useState(/** @type {{ urlInput: string, selectedPageIds: string[], importPrototypeLinks: boolean }} */ ({
    urlInput: initialUrl,
    selectedPageIds: [],
    importPrototypeLinks: true,
  }));
  const [reqState, setReqState] = useState(/** @type {{ tokenReady: boolean | null, inspecting: boolean, inspectResult: any, submitting: boolean, error: string }} */ ({
    tokenReady: null,
    inspecting: false,
    inspectResult: initialInspectResult,
    submitting: false,
    error: '',
  }));

  const applyInspectResult = useCallback((/** @type {any} */ result) => {
    const pageIds = Array.isArray(result?.pages) ? result.pages.map((/** @type {any} */ page) => page.id) : [];
    setReqState(prev => ({ ...prev, inspectResult: result }));
    setForm(prev => ({ ...prev, selectedPageIds: pageIds }));
  }, []);

  const runInspect = useCallback(async (/** @type {{ url?: string, clipboardHtml?: string }} */ source) => {
    if (!source.url && !source.clipboardHtml) return;
    setReqState(prev => ({ ...prev, inspecting: true, error: '' }));
    try {
      applyInspectResult(await inspectFigmaSource(source));
    } catch (/** @type {any} */ err) {
      setReqState(prev => ({ ...prev, error: err?.message || '读取 Figma 设计稿失败，请检查链接权限' }));
    } finally {
      setReqState(prev => ({ ...prev, inspecting: false }));
    }
  }, [applyInspectResult]);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    const initPages = Array.isArray(initialInspectResult?.pages)
      ? initialInspectResult.pages.map((/** @type {any} */ page) => page.id)
      : [];
    setForm({ urlInput: initialUrl, selectedPageIds: initPages, importPrototypeLinks: true });
    setReqState(prev => ({ ...prev, inspectResult: initialInspectResult || null, submitting: false, error: '' }));

    void getFigmaTokenStatus()
      .then(status => {
        if (!active) return;
        const configured = Boolean(status?.configured);
        setReqState(prev => ({ ...prev, tokenReady: configured }));
        if (configured && !initialInspectResult) {
          if (initialClipboardHtml) void runInspect({ clipboardHtml: initialClipboardHtml });
          else if (initialUrl) void runInspect({ url: initialUrl });
        }
      })
      .catch(() => {
        if (active) setReqState(prev => ({ ...prev, tokenReady: false }));
      });
    return () => { active = false; };
  }, [open, initialUrl, initialClipboardHtml, initialInspectResult, runInspect]);

  const handleTokenConfigured = useCallback((/** @type {any} */ status) => {
    const configured = Boolean(status?.configured);
    setReqState(prev => ({ ...prev, tokenReady: configured }));
    if (configured && !reqState.inspectResult) {
      if (initialClipboardHtml) void runInspect({ clipboardHtml: initialClipboardHtml });
      else if (form.urlInput.trim()) void runInspect({ url: form.urlInput.trim() });
    }
  }, [reqState.inspectResult, initialClipboardHtml, form.urlInput, runInspect]);

  const handleInspectSubmit = useCallback(() => {
    const trimmed = form.urlInput.trim();
    if (!parseFigmaUrlPreview(trimmed)) {
      setReqState(prev => ({ ...prev, error: '请输入有效的 Figma 链接（支持 /design/、/file/ 或 /proto/）' }));
      return;
    }
    void runInspect({ url: trimmed });
  }, [form.urlInput, runInspect]);

  const pages = useMemo(
    () => (Array.isArray(reqState.inspectResult?.pages) ? reqState.inspectResult.pages : []),
    [reqState.inspectResult],
  );
  const isNodeMode = reqState.inspectResult?.mode === 'nodes';
  const allSelected = pages.length > 0 && form.selectedPageIds.length === pages.length;

  const handleStartImport = useCallback(async () => {
    if (!reqState.inspectResult?.fileKey) return;
    if (!isNodeMode && form.selectedPageIds.length === 0) {
      setReqState(prev => ({ ...prev, error: '请至少选择一个要导入的 Page' }));
      return;
    }
    setReqState(prev => ({ ...prev, submitting: true, error: '' }));
    try {
      const payload = buildFigmaImportPayload({
        inspectResult: reqState.inspectResult,
        isNodeMode,
        selectedPageIds: form.selectedPageIds,
        targetSceneId,
        importPrototypeLinks: form.importPrototypeLinks,
        pastePoint,
      });
      const res = await startFigmaImport(payload);
      onJobStarted?.(res.jobId, payload);
      onClose?.();
    } catch (/** @type {any} */ err) {
      setReqState(prev => ({ ...prev, error: err?.message || '启动导入任务失败' }));
    } finally {
      setReqState(prev => ({ ...prev, submitting: false }));
    }
  }, [reqState.inspectResult, isNodeMode, form.selectedPageIds, form.importPrototypeLinks, targetSceneId, pastePoint, onJobStarted, onClose]);

  return {
    form, setForm, reqState, setReqState, pages, isNodeMode, allSelected,
    handleTokenConfigured, handleInspectSubmit, handleStartImport,
  };
}

/**
 * Figma 设计稿导入弹窗（支持链接预检、整文件多 Page 勾选、单节点/剪贴板导入与未配 Token 引导）
 * @param {{
 *   open: boolean,
 *   onClose?: (() => void) | null,
 *   initialUrl?: string,
 *   initialClipboardHtml?: string,
 *   initialInspectResult?: any,
 *   targetSceneId?: string | null,
 *   pastePoint?: { x: number, y: number } | null,
 *   onJobStarted?: ((jobId: string, payload?: any) => void) | null,
 * }} props
 */
export function FigmaImportDialog({
  open,
  onClose = null,
  initialUrl = '',
  initialClipboardHtml = '',
  initialInspectResult = null,
  targetSceneId = null,
  pastePoint = null,
  onJobStarted = null,
}) {
  const reduced = Boolean(useReducedMotion());
  const {
    form, setForm, reqState, setReqState, pages, isNodeMode, allSelected,
    handleTokenConfigured, handleInspectSubmit, handleStartImport,
  } = useFigmaImportDialogState({
    open, initialUrl, initialClipboardHtml, initialInspectResult, targetSceneId, pastePoint, onJobStarted, onClose,
  });

  if (!open) return null;

  return (
    <Dialog
      isOpen
      onOpenChange={(/** @type {boolean} */ nextOpen) => { if (!nextOpen) onClose?.(); }}
      purpose="form"
      width={480}
      maxHeight="85vh"
      padding={0}
      aria-label="导入 Figma 设计稿"
      data-testid="figma-import-dialog"
    >
      <motion.div
        initial={/** @type {any} */ (reduced ? { opacity: 0 } : { opacity: 1, ...MOTION_PRESETS.dialog.from })}
        animate={/** @type {any} */ ({ opacity: 1, ...MOTION_PRESETS.dialog.to })}
        transition={/** @type {any} */ (getOverlayTransition(true, { reduced, pace: 'base' }))}
      >
        <PanelShell header={<PanelHeader title="导入 Figma 设计稿" onClose={() => onClose?.()} />}>
          <div className="figma-dialog-body">
            {reqState.tokenReady === false ? (
              <FigmaTokenCard compact onConfigured={handleTokenConfigured} />
            ) : (
              <>
                <FigmaUrlInputRow
                  urlInput={form.urlInput}
                  inspecting={reqState.inspecting}
                  onUrlChange={(/** @type {string} */ value) => {
                    setForm(prev => ({ ...prev, urlInput: value }));
                    if (reqState.error) setReqState(prev => ({ ...prev, error: '' }));
                  }}
                  onSubmit={handleInspectSubmit}
                />
                {reqState.inspectResult && (
                  <FigmaInspectSummary
                    inspectResult={reqState.inspectResult}
                    isNodeMode={isNodeMode}
                    pages={pages}
                    selectedPageIds={form.selectedPageIds}
                    allSelected={allSelected}
                    targetSceneId={targetSceneId}
                    onToggleAll={() => setForm(prev => ({
                      ...prev,
                      selectedPageIds: allSelected ? [] : pages.map((/** @type {any} */ p) => p.id),
                    }))}
                    onTogglePage={(/** @type {string} */ pageId) => setForm(prev => ({
                      ...prev,
                      selectedPageIds: prev.selectedPageIds.includes(pageId)
                        ? prev.selectedPageIds.filter(id => id !== pageId)
                        : [...prev.selectedPageIds, pageId],
                    }))}
                  />
                )}
                <div className="figma-dialog-switch-row">
                  <Switch
                    size="sm"
                    label="同时导入简单页面跳转连线"
                    labelPosition="start"
                    labelSpacing="spread"
                    width="100%"
                    value={form.importPrototypeLinks}
                    onChange={(/** @type {boolean} */ checked) => setForm(prev => ({ ...prev, importPrototypeLinks: checked }))}
                    data-testid="figma-import-links-switch"
                  />
                </div>
              </>
            )}
            {reqState.error && (
              <p className="figma-dialog-error" role="alert" data-testid="figma-import-error">{reqState.error}</p>
            )}
            <HStack className="ui-dialog-actions" gap={2} justify="end">
              <Button variant="ghost" label="取消" onClick={() => onClose?.()} />
              <Button
                variant="primary"
                label="开始导入"
                isLoading={reqState.submitting}
                isDisabled={!reqState.tokenReady || !reqState.inspectResult || (!isNodeMode && form.selectedPageIds.length === 0)}
                data-testid="figma-import-submit-btn"
                onClick={() => { void handleStartImport(); }}
              />
            </HStack>
          </div>
        </PanelShell>
      </motion.div>
    </Dialog>
  );
}
