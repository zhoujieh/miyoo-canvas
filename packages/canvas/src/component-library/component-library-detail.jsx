// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge as RawBadge,
  Button as RawButton,
  IconButton as RawIconButton,
  SegmentedControl as RawSegmentedControl,
  SegmentedControlItem as RawSegmentedControlItem,
  Tooltip as RawTooltip,
} from '../ui/controls';
import { Markdown } from '../ui/rich-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { ComponentDemoFrame, openExternalDemo, resolveComponentPreviewState } from './component-demo-frame';
import { sanitizeComponentDocMarkdown } from './component-library-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const SegmentedControl = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControl);
const SegmentedControlItem = /** @type {import('react').ComponentType<any>} */ (RawSegmentedControlItem);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/**
 * @param {number} [durationMs]
 * @returns {[boolean, () => void]}
 */
function useTransientCopied(durationMs = 1600) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const markCopied = useCallback(() => {
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, durationMs);
  }, [durationMs]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return [copied, markCopied];
}

/** @param {unknown} value */
function escapeMarkdownCell(value) {
  return String(value ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-';
}

/**
 * 当没有仓内 Markdown 文档时，将组件结构化字段合成为纯 Markdown 兜底展示。
 * @param {any} component
 * @returns {string}
 */
export function buildFallbackComponentMarkdown(component) {
  if (!component || typeof component !== 'object') return '';
  const title = component.zhName || component.name || '组件';
  const headingSuffix = component.zhName && component.name && component.zhName !== component.name
    ? ` · ${component.name}`
    : '';
  /** @type {string[]} */
  const sections = [`# ${title}${headingSuffix}`];

  if (component.summary) {
    sections.push(String(component.summary).trim());
  }

  const whenToUse = Array.isArray(component.whenToUse) ? component.whenToUse.filter(Boolean) : [];
  if (whenToUse.length > 0) {
    sections.push(`## 适用场景\n\n${whenToUse.map((/** @type {string} */ item) => `- ${item}`).join('\n')}`);
  }

  const whenNotToUse = Array.isArray(component.whenNotToUse) ? component.whenNotToUse.filter(Boolean) : [];
  if (whenNotToUse.length > 0) {
    sections.push(`## 不适用\n\n${whenNotToUse.map((/** @type {string} */ item) => `- ${item}`).join('\n')}`);
  }

  const rules = Array.isArray(component.rules) ? component.rules.filter((/** @type {any} */ r) => r?.summary) : [];
  if (rules.length > 0) {
    const lines = rules.map((/** @type {any} */ rule) => `- **${rule.severity === 'error' ? '必守' : '建议'}** ${rule.summary}`);
    sections.push(`## 关键约束\n\n${lines.join('\n')}`);
  }

  const propsList = Array.isArray(component.props) ? component.props.filter((/** @type {any} */ p) => p?.name) : [];
  if (propsList.length > 0) {
    const rows = propsList.map((/** @type {any} */ prop) => {
      const name = `${escapeMarkdownCell(prop.name)}${prop.required ? ' *' : ''}`;
      const type = escapeMarkdownCell(prop.type || '-');
      const def = escapeMarkdownCell(prop.defaultValue ?? '-');
      const desc = escapeMarkdownCell(prop.description || '-');
      return `| ${name} | ${type} | ${def} | ${desc} |`;
    });
    sections.push(`## Props\n\n| 属性 | 类型 | 默认 | 说明 |\n| --- | --- | --- | --- |\n${rows.join('\n')}`);
  }

  if (component.usageExample) {
    sections.push(`## 代码示例\n\n\`\`\`tsx\n${String(component.usageExample).trimEnd()}\n\`\`\``);
  }

  const usageNotes = typeof component.usageNotes === 'string' ? component.usageNotes.trim() : '';
  if (usageNotes) {
    sections.push(usageNotes);
  }

  return sections.join('\n\n');
}

/** @param {{ component: any, docState: any }} props */
function ComponentDocSection({ component, docState }) {
  const docMatches = docState?.componentId === component.id;
  const isLoading = Boolean(docMatches && docState?.loading);
  const docError = docMatches && docState?.error ? docState.error : '';
  const safeDocContent = docMatches && docState?.content ? sanitizeComponentDocMarkdown(docState.content) : '';
  const markdownBody = safeDocContent
    ? safeDocContent
    : (!isLoading ? sanitizeComponentDocMarkdown(buildFallbackComponentMarkdown(component)) : '');
  if (!markdownBody && !isLoading && !docError) return null;
  const handleImgErrorCapture = (/** @type {any} */ event) => {
    const target = event?.target;
    if (target && target.tagName === 'IMG') {
      target.setAttribute('data-broken', 'true');
    }
  };
  return (
    <section
      className="side-pane-markdown comp-lib-doc-plain"
      data-testid="comp-lib-doc-section"
      data-doc-source={safeDocContent ? 'repo' : 'fallback'}
      onErrorCapture={handleImgErrorCapture}
    >
      {isLoading && <span className="comp-lib-meta">正在读取仓内文档…</span>}
      {docError && <Badge variant="warning" label={docError} />}
      {markdownBody && <Markdown contentWidth="100%">{markdownBody}</Markdown>}
    </section>
  );
}

/** @param {{ component: any, onCopyComponent: any }} props */
function ComponentCopyButton({ component, onCopyComponent }) {
  const [copied, markCopied] = useTransientCopied(1600);
  if (typeof onCopyComponent !== 'function') return null;
  const handleClick = async () => {
    await onCopyComponent(component, 'summary');
    markCopied();
  };
  return (
    <Button
      size="sm"
      variant="primary"
      data-testid="comp-lib-copy-summary-btn"
      label={copied ? '已复制' : '复制给 Agent'}
      icon={<Glyph name={copied ? 'Check' : 'Copy'} size={14} />}
      onClick={() => { void handleClick(); }}
    />
  );
}

/** @returns {'light' | 'dark'} */
function readCurrentCanvasTheme() {
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark') {
    return 'dark';
  }
  return 'light';
}

/** @param {any} source @returns {boolean} */
function supportsStageDualTheme(source) {
  const themes = source?.stage?.themes;
  return Array.isArray(themes) && themes.includes('light') && themes.includes('dark');
}

/** @param {any} props */
function ComponentDetailBar({
  component,
  title,
  rawDocUrl,
  hasPreview,
  previewState,
  detailTab,
  showStageControls,
  viewportMode,
  dualThemeEnabled,
  stageTheme,
  onBack,
  onModeChange,
  onToggleViewport,
  onToggleTheme,
  onOpenReference,
  onCopyComponent,
}) {
  return (
    <header className="comp-lib-detail-bar">
      <div className="comp-lib-detail-nav">
        <Button
          size="sm"
          variant="ghost"
          className="comp-lib-back-btn"
          data-testid="comp-lib-back-btn"
          label="返回"
          icon={<Glyph name="ArrowLeft" size={14} />}
          onClick={() => onBack?.()}
        />
        {hasPreview && (
          <div className="comp-lib-mode-toggle" data-testid="comp-lib-mode-toggle">
            <SegmentedControl size="sm" label="详情视图" value={detailTab} onChange={onModeChange}>
              <SegmentedControlItem value="preview" label="预览" data-testid="comp-lib-mode-preview" />
              <SegmentedControlItem value="doc" label="文档" data-testid="comp-lib-mode-doc" />
            </SegmentedControl>
          </div>
        )}
      </div>
      <div className="comp-lib-detail-actions">
        {showStageControls && (
          <Tooltip content={viewportMode === 'mobile' ? '切换自适应全宽' : '切换移动端 375px 画框'} placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton size="sm" variant="ghost" data-testid="comp-lib-viewport-toggle" label={viewportMode === 'mobile' ? '切换自适应全宽' : '切换移动端 375px 画框'} icon={<Glyph name={viewportMode === 'mobile' ? 'Monitor' : 'Smartphone'} size={15} />} onClick={onToggleViewport} />
          </Tooltip>
        )}
        {showStageControls && dualThemeEnabled && (
          <Tooltip content={stageTheme === 'dark' ? '切换浅色舞台' : '切换深色舞台'} placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton size="sm" variant="ghost" data-testid="comp-lib-stage-theme-toggle" label={stageTheme === 'dark' ? '切换浅色舞台' : '切换深色舞台'} icon={<Glyph name={stageTheme === 'dark' ? 'Sun' : 'Moon'} size={15} />} onClick={onToggleTheme} />
          </Tooltip>
        )}
        {rawDocUrl && typeof onOpenReference === 'function' && (
          <Tooltip content="打开原文档" placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-doc-btn" label="打开原文档" icon={<Glyph name="BookOpen" size={15} />} onClick={() => onOpenReference(rawDocUrl, title)} />
          </Tooltip>
        )}
        {hasPreview && previewState?.canOpenExternalDemo && (
          <Tooltip content="新标签页打开 Demo" placement="below" alignment="end" hasHoverIndication={false}>
            <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-demo-btn" label="新标签页打开 Demo" icon={<Glyph name="ExternalLink" size={15} />} onClick={() => openExternalDemo(previewState.previewCheck?.url || '')} />
          </Tooltip>
        )}
        <ComponentCopyButton component={component} onCopyComponent={onCopyComponent} />
      </div>
    </header>
  );
}

/**
 * 组件详情页：默认全高纯净预览，顶栏支持「预览 / 文档」、真实 375px 画框与可选双主题透传
 * @param {any} props
 */
export function ComponentLibraryDetail({
  component,
  source = null,
  allowedFrameOrigins = [],
  docState = null,
  onBack = null,
  onCopyComponent = null,
  onOpenReference = null,
  onRequestDoc = null,
  onDetailModeChange = null,
}) {
  const defaultViewport = source?.stage?.viewport === 'mobile' ? 'mobile' : 'auto';
  const dualThemeEnabled = supportsStageDualTheme(source);
  const [activeDemoIndex, setActiveDemoIndex] = useState(0);
  const [detailTab, setDetailTab] = useState(/** @type {'preview' | 'doc'} */ ('preview'));
  const [viewportMode, setViewportMode] = useState(/** @type {'auto' | 'mobile'} */ (defaultViewport));
  const [stageTheme, setStageTheme] = useState(/** @type {() => 'light' | 'dark'} */ (readCurrentCanvasTheme));

  useEffect(() => {
    setActiveDemoIndex(0);
    setDetailTab('preview');
    setViewportMode(defaultViewport);
  }, [component?.id, defaultViewport]);

  const previewState = useMemo(
    () => (component ? resolveComponentPreviewState(component, { allowedFrameOrigins, activeDemoIndex }) : null),
    [component, allowedFrameOrigins, activeDemoIndex],
  );
  const hasPreview = Boolean(previewState?.hasContent);
  const effectiveMode = hasPreview ? detailTab : 'doc';

  useEffect(() => {
    onDetailModeChange?.(effectiveMode);
  }, [effectiveMode, onDetailModeChange]);

  if (!component) return null;
  const title = component.zhName || component.name || '组件';
  const showPreviewBody = hasPreview && detailTab === 'preview';
  const showStageControls = showPreviewBody && Boolean(previewState?.hasEmbed);

  const handleModeChange = (/** @type {string} */ next) => {
    const mode = next === 'doc' ? 'doc' : 'preview';
    setDetailTab(mode);
    if (mode === 'doc') void onRequestDoc?.(component);
  };

  return (
    <div
      className={['comp-lib-stack comp-lib-detail', showPreviewBody && 'comp-lib-detail--preview'].filter(Boolean).join(' ')}
      data-testid="component-library-detail"
      data-detail-mode={effectiveMode}
    >
      <ComponentDetailBar
        component={component}
        title={title}
        rawDocUrl={component.docUrl ?? ''}
        hasPreview={hasPreview}
        previewState={previewState}
        detailTab={detailTab}
        showStageControls={showStageControls}
        viewportMode={viewportMode}
        dualThemeEnabled={dualThemeEnabled}
        stageTheme={stageTheme}
        onBack={onBack}
        onModeChange={handleModeChange}
        onToggleViewport={() => setViewportMode(prev => (prev === 'mobile' ? 'auto' : 'mobile'))}
        onToggleTheme={() => setStageTheme(prev => (prev === 'dark' ? 'light' : 'dark'))}
        onOpenReference={onOpenReference}
        onCopyComponent={onCopyComponent}
      />
      {showPreviewBody
        ? (
          <ComponentDemoFrame
            component={component}
            allowedFrameOrigins={allowedFrameOrigins}
            fullHeight
            viewportMode={viewportMode}
            stageTheme={dualThemeEnabled ? stageTheme : null}
            activeDemoIndex={previewState?.activeIndex ?? 0}
            onSelectDemo={setActiveDemoIndex}
            onOpenReference={onOpenReference}
          />
        )
        : <ComponentDocSection component={component} docState={docState} />}
    </div>
  );
}
