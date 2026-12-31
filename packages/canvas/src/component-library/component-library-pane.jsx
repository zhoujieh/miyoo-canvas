// @ts-check
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { formatComponentAgentPrompt } from '@miyoo/schema/component-library';
import { PaneCompanionDock as RawPaneCompanionDock } from '../agents/pane-companion-dock';
import { Badge as RawBadge } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { ComponentLibraryCatalog } from './component-library-catalog';
import { resolveComponentPreviewState } from './component-demo-frame';
import { ComponentLibraryDetail, hasComponentGuidelines } from './component-library-detail';
import { ComponentLibraryEmpty } from './component-library-empty';
import {
  COMPONENT_LIBRARY_THREAD_KEY,
  buildComponentLookupMap,
  hasComponentLibraryContent,
  tokenizeInlineComponentChips,
} from './component-library-model.mjs';
import './component-library.css';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const PaneCompanionDock = /** @type {import('react').ComponentType<any>} */ (RawPaneCompanionDock);

/** @param {string} text */
async function copyToClipboard(text) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  }
  if (typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch { return false; }
  }
  return false;
}

/** @param {string} replyText @param {Map<string, any>} lookup @param {(id: string) => void} onSelect */
function renderComponentChips(replyText, lookup, onSelect) {
  if (!replyText || lookup.size === 0) return null;
  const seen = new Map();
  for (const token of tokenizeInlineComponentChips(replyText, lookup)) {
    if (token.type === 'chip' && token.component?.id && !seen.has(token.component.id)) seen.set(token.component.id, token);
  }
  const chips = [...seen.values()];
  if (chips.length === 0) return null;
  return (
    <div className="pane-dock-chip-row" data-testid="comp-lib-inline-chips">
      {chips.map(chip => (
        <button key={chip.component.id} type="button" className="pane-dock-comp-chip" data-testid={`comp-lib-inline-chip-${chip.component.id}`} onClick={() => onSelect(chip.component.id)}>
          <Glyph name="Component" size={12} />
          <span>{chip.label}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * 项目组件库三态侧边栏主面板（空态 / 目录页 / 详情页）+ 底部公共悬浮 Chat。
 * @param {any} props
 */
export function ComponentLibraryPane({
  paneActive = true,
  library = null, allowedFrameOrigins = [], recommendation = null,
  loading = false, error = '', docState = null, isPublicReview = false, canCollaborateAgent = false,
  agents = [], targetAgent = null, launchState = null, sceneId = null, sceneTitle = '',
  storage = null, voice = null, promptVoiceResult = null, selectedBot = undefined, commandBus = null,
  onSelectBot = null, onSelectSession = null, onConfirmLaunch = null, onEnsureLoaded = null,
  onClearRecommendation = null, onLoadComponentDoc = null, onOpenReference = null, onNotify = null,
}) {
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [activeComponentId, setActiveComponentId] = useState(/** @type {string | null} */ (null));
  const [detailMode, setDetailMode] = useState(/** @type {'preview' | 'doc'} */ ('preview'));
  const [quickPrompt, setQuickPrompt] = useState(/** @type {{ text: string, nonce: number } | null} */ (null));

  useEffect(() => { onEnsureLoaded?.(); }, [onEnsureLoaded]);
  useEffect(() => { setDetailMode('preview'); }, [activeComponentId]);

  const components = useMemo(() => (Array.isArray(library?.components) ? library.components : []), [library?.components]);
  const categories = useMemo(() => (Array.isArray(library?.categories) ? library.categories : []), [library?.categories]);
  const source = useMemo(() => library?.source ?? {}, [library?.source]);
  const activeComponent = useMemo(() => (activeComponentId ? (components.find((/** @type {any} */ c) => c?.id === activeComponentId) ?? null) : null), [activeComponentId, components]);
  const componentLookup = useMemo(() => buildComponentLookupMap(components), [components]);
  const activePreviewState = useMemo(
    () => (activeComponent ? resolveComponentPreviewState(activeComponent, { allowedFrameOrigins }) : null),
    [activeComponent, allowedFrameOrigins],
  );
  const hasActivePreview = Boolean(activePreviewState?.hasContent);

  useEffect(() => { if (activeComponent && !hasActivePreview) void onLoadComponentDoc?.(activeComponent); }, [activeComponent, hasActivePreview, onLoadComponentDoc]);

  const hasContent = hasComponentLibraryContent(library);
  const view = !hasContent ? 'empty' : (activeComponent ? 'detail' : 'catalog');
  const hasDock = !isPublicReview && canCollaborateAgent;
  const hasActiveGuidelines = hasComponentGuidelines(activeComponent);
  const usePreviewViewport = view === 'detail' && hasActivePreview && detailMode === 'preview' && !hasActiveGuidelines;
  const enqueueQuickPrompt = useCallback((/** @type {string} */ text) => { setQuickPrompt(prev => ({ text, nonce: (prev?.nonce ?? 0) + 1 })); }, []);
  const handleCopyText = useCallback(async (/** @type {string} */ text, label = '已复制') => {
    onNotify?.((await copyToClipboard(text)) ? label : '复制失败，请手动选中复制');
  }, [onNotify]);
  const handleCopyComponent = useCallback(async (/** @type {any} */ comp, mode = 'summary') => {
    const prompt = formatComponentAgentPrompt(comp, source, { mode: mode === 'select' || mode === 'fix' ? mode : 'summary', activeScene: sceneTitle || null });
    const label = mode === 'select' ? '已复制设计选用指令' : mode === 'fix' ? '已复制走查修改指令' : '已复制组件规范给 Agent';
    await handleCopyText(prompt, label);
  }, [source, sceneTitle, handleCopyText]);
  const contextEnvelope = useMemo(() => ({ view, category: selectedCategory, ...(activeComponent ? { componentId: activeComponent.id, componentName: activeComponent.zhName || activeComponent.name } : null) }), [view, selectedCategory, activeComponent]);
  const renderInlineChips = useCallback((/** @type {string} */ replyText) => renderComponentChips(replyText, componentLookup, setActiveComponentId), [componentLookup]);

  return (
    <div className="comp-lib-shell" data-testid="component-library-shell">
      <div className="comp-lib-pane" data-testid="component-library-pane" data-view={view}>
        {error && <div className="comp-lib-alert-bar"><Badge variant="error" label={error} role="alert" /></div>}
        {loading && !hasContent
          ? <div className="comp-lib-empty" data-testid="component-library-loading"><span className="comp-lib-meta">正在读取组件库…</span></div>
          : view === 'empty'
            ? <ComponentLibraryEmpty isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} hasDock={hasDock} onQuickPrompt={hasDock ? enqueueQuickPrompt : null} />
            : (
              <div
                className={
                  usePreviewViewport
                    ? ['comp-lib-detail-viewport', !hasDock && 'comp-lib-detail-viewport--no-dock'].filter(Boolean).join(' ')
                    : ['comp-lib-scroll', !hasDock && 'comp-lib-scroll--no-dock'].filter(Boolean).join(' ')
                }
              >
                {view === 'detail' && activeComponent
                  ? <ComponentLibraryDetail key={activeComponent.id} paneActive={paneActive} component={activeComponent} source={source} categories={categories} isPublicReview={isPublicReview} allowedFrameOrigins={allowedFrameOrigins} docState={docState} onBack={() => setActiveComponentId(null)} onCopyComponent={handleCopyComponent} onCopyText={handleCopyText} onOpenReference={onOpenReference} onRequestDoc={onLoadComponentDoc} onDetailModeChange={setDetailMode} />
                  : <ComponentLibraryCatalog library={library} selectedCategory={selectedCategory} recommendation={recommendation} onSelectCategory={setSelectedCategory} onSelectComponent={(/** @type {any} */ comp) => setActiveComponentId(comp?.id ?? null)} onCopyComponent={handleCopyComponent} onClearRecommendation={onClearRecommendation} />}
              </div>
            )}
      </div>
      {hasDock && (
        <PaneCompanionDock threadKey={COMPONENT_LIBRARY_THREAD_KEY} title="组件库助手" placeholder="问选型或改组件，/ 选工具" contextEnvelope={contextEnvelope} isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} agents={agents} targetAgent={targetAgent} launchState={launchState} sceneId={sceneId} sceneTitle={sceneTitle} storage={storage} voice={voice} promptVoiceResult={promptVoiceResult} selectedBot={selectedBot} commandBus={commandBus} onSelectBot={onSelectBot} onSelectSession={onSelectSession} onConfirmLaunch={onConfirmLaunch} renderInlineChips={renderInlineChips} quickPrompt={quickPrompt} />
      )}
    </div>
  );
}
