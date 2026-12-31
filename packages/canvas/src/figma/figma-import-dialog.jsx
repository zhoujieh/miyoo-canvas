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
  const [tokenReady, setTokenReady] = useState(/** @type {boolean | null} */ (null));
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState(/** @type {any} */ (initialInspectResult));
  const [selectedPageIds, setSelectedPageIds] = useState(/** @type {string[]} */ ([]));
  const [importPrototypeLinks, setImportPrototypeLinks] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const applyInspectResult = useCallback((/** @type {any} */ result) => {
    setInspectResult(result);
    const pages = Array.isArray(result?.pages) ? result.pages : [];
    setSelectedPageIds(pages.map((/** @type {any} */ page) => page.id));
  }, []);

  const runInspect = useCallback(async (/** @type {{ url?: string, clipboardHtml?: string }} */ source) => {
    if (!source.url && !source.clipboardHtml) return;
    setInspecting(true);
    setError('');
    try {
      const result = await inspectFigmaSource(source);
      applyInspectResult(result);
    } catch (/** @type {any} */ err) {
      setError(err?.message || '读取 Figma 设计稿失败，请检查链接权限');
    } finally {
      setInspecting(false);
    }
  }, [applyInspectResult]);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setUrlInput(initialUrl);
    setError('');
    setSubmitting(false);
    setImportPrototypeLinks(true);
    if (initialInspectResult) {
      applyInspectResult(initialInspectResult);
    } else {
      setInspectResult(null);
      setSelectedPageIds([]);
    }

    void getFigmaTokenStatus()
      .then(status => {
        if (!active) return;
        const configured = Boolean(status?.configured);
        setTokenReady(configured);
        if (configured && !initialInspectResult) {
          if (initialClipboardHtml) void runInspect({ clipboardHtml: initialClipboardHtml });
          else if (initialUrl) void runInspect({ url: initialUrl });
        }
      })
      .catch(() => {
        if (!active) return;
        setTokenReady(false);
      });

    return () => { active = false; };
  }, [open, initialUrl, initialClipboardHtml, initialInspectResult, applyInspectResult, runInspect]);

  const handleTokenConfigured = useCallback((/** @type {any} */ status) => {
    const configured = Boolean(status?.configured);
    setTokenReady(configured);
    if (configured && !inspectResult) {
      if (initialClipboardHtml) void runInspect({ clipboardHtml: initialClipboardHtml });
      else if (urlInput.trim()) void runInspect({ url: urlInput.trim() });
    }
  }, [inspectResult, initialClipboardHtml, urlInput, runInspect]);

  const handleInspectSubmit = useCallback(() => {
    const trimmed = urlInput.trim();
    if (!parseFigmaUrlPreview(trimmed)) {
      setError('请输入有效的 Figma 链接（支持 /design/、/file/ 或 /proto/）');
      return;
    }
    void runInspect({ url: trimmed });
  }, [urlInput, runInspect]);

  const pages = useMemo(
    () => (Array.isArray(inspectResult?.pages) ? inspectResult.pages : []),
    [inspectResult],
  );
  const isNodeMode = inspectResult?.mode === 'nodes';
  const allSelected = pages.length > 0 && selectedPageIds.length === pages.length;

  const togglePage = useCallback((/** @type {string} */ pageId) => {
    setSelectedPageIds(prev => (
      prev.includes(pageId) ? prev.filter(id => id !== pageId) : [...prev, pageId]
    ));
  }, []);

  const handleStartImport = useCallback(async () => {
    if (!inspectResult?.fileKey) return;
    if (!isNodeMode && selectedPageIds.length === 0) {
      setError('请至少选择一个要导入的 Page');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const payload = isNodeMode
        ? {
            fileKey: inspectResult.fileKey,
            scope: /** @type {'nodes'} */ ('nodes'),
            nodeIds: inspectResult.targetNodeIds ?? [],
            targetSceneId: targetSceneId ?? null,
            importPrototypeLinks,
            pastePoint: pastePoint ?? null,
          }
        : {
            fileKey: inspectResult.fileKey,
            scope: /** @type {'pages'} */ ('pages'),
            pageIds: selectedPageIds,
            targetSceneId: targetSceneId ?? null,
            importPrototypeLinks,
            pastePoint: pastePoint ?? null,
          };
      const res = await startFigmaImport(payload);
      onJobStarted?.(res.jobId, payload);
      onClose?.();
    } catch (/** @type {any} */ err) {
      setError(err?.message || '启动导入任务失败');
    } finally {
      setSubmitting(false);
    }
  }, [inspectResult, isNodeMode, selectedPageIds, targetSceneId, importPrototypeLinks, pastePoint, onJobStarted, onClose]);

  if (!open) return null;

  const dialogInitial = /** @type {any} */ (reduced ? { opacity: 0 } : { opacity: 1, ...MOTION_PRESETS.dialog.from });
  const dialogAnimate = /** @type {any} */ ({ opacity: 1, ...MOTION_PRESETS.dialog.to });
  const dialogTransition = /** @type {any} */ (getOverlayTransition(true, { reduced, pace: 'base' }));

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
        initial={dialogInitial}
        animate={dialogAnimate}
        transition={dialogTransition}
      >
        <PanelShell
          header={(
            <PanelHeader
              title="导入 Figma 设计稿"
              onClose={() => onClose?.()}
            />
          )}
        >
          <div className="figma-dialog-body">
            {tokenReady === false && (
              <FigmaTokenCard compact onConfigured={handleTokenConfigured} />
            )}

            {tokenReady !== false && (
              <>
                <div className="figma-dialog-url-row">
                  <div className="figma-dialog-url-input">
                    <TextInput
                      size="sm"
                      width="100%"
                      label="Figma 链接"
                      isLabelHidden
                      placeholder="粘贴 Figma 文件或画板链接"
                      value={urlInput}
                      onChange={(/** @type {string} */ value) => { setUrlInput(value); if (error) setError(''); }}
                      onKeyDown={(/** @type {KeyboardEvent} */ event) => {
                        if (event.key === 'Enter' && !inspecting) {
                          event.preventDefault();
                          handleInspectSubmit();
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
                    onClick={handleInspectSubmit}
                  />
                </div>

                {inspectResult && (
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
                            onClick={() => {
                              setSelectedPageIds(allSelected ? [] : pages.map((/** @type {any} */ page) => page.id));
                            }}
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
                                onClick={() => togglePage(page.id)}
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
                )}

                <div className="figma-dialog-switch-row">
                  <Switch
                    size="sm"
                    label="同时导入简单页面跳转连线"
                    labelPosition="start"
                    labelSpacing="spread"
                    width="100%"
                    value={importPrototypeLinks}
                    onChange={(/** @type {boolean} */ checked) => setImportPrototypeLinks(checked)}
                    data-testid="figma-import-links-switch"
                  />
                </div>
              </>
            )}

            {error && (
              <p className="figma-dialog-error" role="alert" data-testid="figma-import-error">
                {error}
              </p>
            )}

            <HStack className="ui-dialog-actions" gap={2} justify="end">
              <Button variant="ghost" label="取消" onClick={() => onClose?.()} />
              <Button
                variant="primary"
                label="开始导入"
                isLoading={submitting}
                isDisabled={!tokenReady || !inspectResult || (!isNodeMode && selectedPageIds.length === 0)}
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
