// @ts-check
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { formatComponentAgentPrompt } from '@miyoo/schema/component-library';
import { PaneCompanionDock as RawPaneCompanionDock } from '../agents/pane-companion-dock';
import { Badge as RawBadge, DropdownMenu, IconButton as RawIconButton, StatusDot as RawStatusDot, Tooltip as RawTooltip } from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { ComponentLibraryCatalog } from './component-library-catalog';
import { ComponentLibraryDetail } from './component-library-detail';
import { ComponentLibraryEmpty } from './component-library-empty';
import {
  COMPONENT_LIBRARY_PROMPTS,
  COMPONENT_LIBRARY_THREAD_KEY,
  COMPONENT_LIBRARY_TITLE,
  buildComponentLookupMap,
  formatComponentUpdatedAt,
  hasComponentLibraryContent,
  tokenizeInlineComponentChips,
} from './component-library-model.mjs';
import './component-library.css';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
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

/** @param {any} props */
function ComponentLibraryHeader({ source, hasContent, repoMounted, isPublicReview, canCollaborateAgent, onRefresh, onQuickPrompt }) {
  const updatedText = formatComponentUpdatedAt(source.updatedAt);
  const syncMenuItems = useMemo(() => [
    { id: 'refresh-library', label: '刷新组件库', icon: <Glyph name="RefreshCw" size={14} />, onClick: () => { void onRefresh?.({ silent: false }); } },
    ...(canCollaborateAgent ? [
      { id: 'sync-latest', label: '同步最新基准组件库', icon: <Glyph name="Sparkles" size={14} />, onClick: () => onQuickPrompt(COMPONENT_LIBRARY_PROMPTS.syncLatest) },
      { id: 'bind-repo', label: '绑定组件库源码仓', icon: <Glyph name="FolderOpen" size={14} />, onClick: () => onQuickPrompt(COMPONENT_LIBRARY_PROMPTS.bindRepo) },
    ] : []),
  ], [onRefresh, canCollaborateAgent, onQuickPrompt]);

  return (
    <header className="comp-lib-header">
      <div className="comp-lib-header-inner">
        <div className="comp-lib-header-top">
          <div className="comp-lib-title-group">
            <h2 className="comp-lib-title">{source.name || COMPONENT_LIBRARY_TITLE}</h2>
            {source.version && <Badge variant="neutral" label={`v${source.version}`} />}
            {hasContent && <Badge variant="accent" label="唯一基准" />}
          </div>
          {!isPublicReview && (
            <div className="comp-lib-actions">
              <DropdownMenu
                placement="below"
                alignment="end"
                presentation="popover"
                hasChevron={false}
                menuWidth={196}
                items={syncMenuItems}
                renderTrigger={props => (
                  <Tooltip content="同步更新" placement="below" alignment="end" hasHoverIndication={false}>
                    <IconButton {...props} size="sm" variant="ghost" data-testid="comp-lib-sync-btn" label="同步更新" icon={<Glyph name="RefreshCw" size={15} />} />
                  </Tooltip>
                )}
              />
            </div>
          )}
        </div>
        <div className="comp-lib-meta-row">
          <span className="comp-lib-status-inline" data-testid="comp-lib-source-status">
            <StatusDot variant={repoMounted ? 'success' : 'neutral'} label={repoMounted ? '已连接真实源码仓' : '仅快照只读'} />
            <span>{repoMounted ? '已连接真实源码仓' : '仅快照只读'}</span>
          </span>
          {source.standard && <span className="comp-lib-meta">{source.standard}</span>}
          {updatedText && <span className="comp-lib-meta">{updatedText}</span>}
        </div>
      </div>
    </header>
  );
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
          <Glyph name="Layers" size={12} />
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
  library = null, repoMounted = false, allowedFrameOrigins = [], recommendation = null,
  loading = false, error = '', docState = null, isPublicReview = false, canCollaborateAgent = false,
  agents = [], targetAgent = null, launchState = null, sceneId = null, sceneTitle = '',
  storage = null, voice = null, promptVoiceResult = null, selectedBot = undefined, commandBus = null,
  onSelectBot = null, onSelectSession = null, onConfirmLaunch = null, onEnsureLoaded = null,
  onRefresh = null, onClearRecommendation = null, onLoadComponentDoc = null, onOpenReference = null, onNotify = null,
}) {
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [activeComponentId, setActiveComponentId] = useState(/** @type {string | null} */ (null));
  const [quickPrompt, setQuickPrompt] = useState(/** @type {{ text: string, nonce: number } | null} */ (null));

  useEffect(() => { onEnsureLoaded?.(); }, [onEnsureLoaded]);

  const components = useMemo(() => (Array.isArray(library?.components) ? library.components : []), [library?.components]);
  const categories = useMemo(() => (Array.isArray(library?.categories) ? library.categories : []), [library?.categories]);
  const source = useMemo(() => library?.source ?? {}, [library?.source]);
  const activeComponent = useMemo(() => (activeComponentId ? (components.find((/** @type {any} */ c) => c?.id === activeComponentId) ?? null) : null), [activeComponentId, components]);
  const componentLookup = useMemo(() => buildComponentLookupMap(components), [components]);

  useEffect(() => { if (activeComponent) void onLoadComponentDoc?.(activeComponent); }, [activeComponent, onLoadComponentDoc]);

  const hasContent = hasComponentLibraryContent(library);
  const view = !hasContent ? 'empty' : (activeComponent ? 'detail' : 'catalog');
  const hasDock = !isPublicReview && canCollaborateAgent;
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
        <ComponentLibraryHeader source={source} hasContent={hasContent} repoMounted={repoMounted} isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} onRefresh={onRefresh} onQuickPrompt={enqueueQuickPrompt} />
        {error && <div className="comp-lib-alert-bar"><Badge variant="error" label={error} role="alert" /></div>}
        {loading && !hasContent
          ? <div className="comp-lib-empty" data-testid="component-library-loading"><span className="comp-lib-meta">正在读取组件库…</span></div>
          : view === 'empty'
            ? <ComponentLibraryEmpty isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} hasDock={hasDock} onQuickPrompt={hasDock ? enqueueQuickPrompt : null} />
            : (
              <div className={['comp-lib-scroll', !hasDock && 'comp-lib-scroll--no-dock'].filter(Boolean).join(' ')}>
                {view === 'detail' && activeComponent
                  ? <ComponentLibraryDetail component={activeComponent} categories={categories} isPublicReview={isPublicReview} allowedFrameOrigins={allowedFrameOrigins} docState={docState} onBack={() => setActiveComponentId(null)} onCopyComponent={handleCopyComponent} onCopyText={handleCopyText} onOpenReference={onOpenReference} />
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
