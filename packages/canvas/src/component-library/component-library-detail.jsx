// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Badge as RawBadge,
  Button as RawButton,
  DropdownMenu as RawDropdownMenu,
  IconButton as RawIconButton,
} from '../ui/controls';
import { Markdown } from '../ui/rich-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { resolveCanvasBgForMode } from '../workspace/canvas-background.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { ComponentDemoFrame, openExternalDemo, resolveComponentPreviewState } from './component-demo-frame';
import { sanitizeComponentDocMarkdown } from './component-library-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const DropdownMenu = /** @type {import('react').ComponentType<any>} */ (RawDropdownMenu);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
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
      variant="ghost"
      data-testid="comp-lib-copy-summary-btn"
      label={copied ? '已复制' : '复制给 Agent'}
      icon={<Glyph name={copied ? 'Check' : 'Copy'} size={14} />}
      onClick={() => { void handleClick(); }}
    />
  );
}

const defaultDetailThemeSnapshot = { preference: 'system', mode: 'light' };
const defaultDetailPreferencesSnapshot = { canvasBg: 'default' };
/** @param {() => void} listener */
const subscribeDetailTheme = listener => (themeStore ? themeStore.subscribe(listener) : () => {});
const getDetailThemeSnapshot = () => (themeStore ? themeStore.getSnapshot() : defaultDetailThemeSnapshot);
const getServerDetailThemeSnapshot = () => defaultDetailThemeSnapshot;
/** @param {() => void} listener */
const subscribeDetailPreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getDetailPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultDetailPreferencesSnapshot);
const getServerDetailPreferencesSnapshot = () => defaultDetailPreferencesSnapshot;

/** @param {any} source @returns {boolean} */
function supportsStageDualTheme(source) {
  const themes = source?.stage?.themes;
  return Array.isArray(themes) && themes.includes('light') && themes.includes('dark');
}

/** @param {unknown} list @returns {string[]} */
function normalizeGuidelineItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

/**
 * 判断组件是否包含「使用正反例」内容。
 * @param {any} component
 * @returns {boolean}
 */
export function hasComponentGuidelines(component) {
  if (!component || typeof component !== 'object') return false;
  return normalizeGuidelineItems(component.whenToUse).length > 0
    || normalizeGuidelineItems(component.whenNotToUse).length > 0;
}

/** @param {{ whenToUse?: unknown, whenNotToUse?: unknown }} props */
function ComponentUsageGuidelines({ whenToUse, whenNotToUse }) {
  const recommended = normalizeGuidelineItems(whenToUse);
  const avoid = normalizeGuidelineItems(whenNotToUse);
  if (recommended.length === 0 && avoid.length === 0) return null;
  const groupCount = (recommended.length > 0 ? 1 : 0) + (avoid.length > 0 ? 1 : 0);

  return (
    <section className="side-pane-section comp-lib-guidelines" data-testid="comp-lib-guidelines">
      <div className="side-pane-section-head">
        <h4 className="side-pane-section-title">使用正反例</h4>
      </div>
      <div className="side-pane-card comp-lib-guidelines-card" data-guideline-groups={groupCount}>
        {recommended.length > 0 && (
          <div className="comp-lib-guideline-group" data-guideline-kind="do">
            <div className="comp-lib-guideline-heading">推荐场景</div>
            <ul className="comp-lib-guideline-list">
              {recommended.map((item, idx) => (
                <li key={`do-${idx}`} className="comp-lib-guideline-item">
                  <span className="comp-lib-guideline-icon comp-lib-guideline-icon--do" aria-hidden="true">
                    <Glyph name="Check" size={13} />
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {avoid.length > 0 && (
          <div className="comp-lib-guideline-group" data-guideline-kind="dont">
            <div className="comp-lib-guideline-heading">避免使用</div>
            <ul className="comp-lib-guideline-list">
              {avoid.map((item, idx) => (
                <li key={`dont-${idx}`} className="comp-lib-guideline-item">
                  <span className="comp-lib-guideline-icon comp-lib-guideline-icon--dont" aria-hidden="true">
                    <Glyph name="X" size={13} />
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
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
  const menuItems = [];
  if (hasPreview) {
    menuItems.push({
      id: 'toggle-mode',
      label: detailTab === 'preview' ? '查看完整文档' : '返回组件预览',
      icon: <Glyph name={detailTab === 'preview' ? 'FileText' : 'Eye'} size={14} />,
      onClick: () => onModeChange?.(detailTab === 'preview' ? 'doc' : 'preview'),
    });
  }
  if (showStageControls) {
    menuItems.push({
      id: 'toggle-viewport',
      label: viewportMode === 'mobile' ? '切换自适应全宽' : '切换移动端 375px 画框',
      icon: <Glyph name={viewportMode === 'mobile' ? 'Monitor' : 'Smartphone'} size={14} />,
      onClick: () => onToggleViewport?.(),
    });
  }
  if (showStageControls && dualThemeEnabled) {
    menuItems.push({
      id: 'toggle-theme',
      label: stageTheme === 'dark' ? '切换浅色舞台' : '切换深色舞台',
      icon: <Glyph name={stageTheme === 'dark' ? 'Sun' : 'Moon'} size={14} />,
      onClick: () => onToggleTheme?.(),
    });
  }
  if (rawDocUrl && typeof onOpenReference === 'function') {
    menuItems.push({
      id: 'open-doc',
      label: '打开原文档',
      icon: <Glyph name="BookOpen" size={14} />,
      onClick: () => onOpenReference(rawDocUrl, title),
    });
  }
  if (hasPreview && previewState?.canOpenExternalDemo) {
    menuItems.push({
      id: 'open-demo',
      label: '新标签页打开 Demo',
      icon: <Glyph name="ExternalLink" size={14} />,
      onClick: () => openExternalDemo(previewState.previewCheck?.url || ''),
    });
  }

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
      </div>
      <div className="comp-lib-detail-actions">
        {menuItems.length > 0 && (
          <DropdownMenu
            placement="below"
            alignment="end"
            presentation="popover"
            hasChevron={false}
            menuWidth={200}
            items={menuItems}
            renderTrigger={(/** @type {any} */ props) => (
              <IconButton
                {...props}
                size="sm"
                variant="ghost"
                data-testid="comp-lib-detail-more-btn"
                label="更多操作"
                icon={<Glyph name="Ellipsis" size={15} />}
              />
            )}
          />
        )}
        <ComponentCopyButton component={component} onCopyComponent={onCopyComponent} />
      </div>
    </header>
  );
}

/**
 * 组件详情页：极简顶栏（返回 + 更多菜单 + 复制给 Agent），预览下方按需展示「使用正反例」
 * @param {any} props
 */
export function ComponentLibraryDetail({
  paneActive = true,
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
  const globalTheme = useSyncExternalStore(subscribeDetailTheme, getDetailThemeSnapshot, getServerDetailThemeSnapshot);
  const preferences = useSyncExternalStore(subscribeDetailPreferences, getDetailPreferencesSnapshot, getServerDetailPreferencesSnapshot);
  const globalThemeMode = globalTheme.mode === 'dark' ? 'dark' : 'light';
  const stageTone = resolveCanvasBgForMode(preferences.canvasBg ?? 'default', globalThemeMode);
  const [activeDemoIndex, setActiveDemoIndex] = useState(0);
  const [detailTab, setDetailTab] = useState(/** @type {'preview' | 'doc'} */ ('preview'));
  const [viewportMode, setViewportMode] = useState(/** @type {'auto' | 'mobile'} */ (defaultViewport));
  const [stageTheme, setStageTheme] = useState(/** @type {'light' | 'dark'} */ (globalThemeMode));

  useEffect(() => {
    setStageTheme(globalThemeMode);
  }, [globalThemeMode]);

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
  const hasGuidelines = hasComponentGuidelines(component);

  const handleModeChange = (/** @type {string} */ next) => {
    const mode = next === 'doc' ? 'doc' : 'preview';
    setDetailTab(mode);
    if (mode === 'doc') void onRequestDoc?.(component);
  };

  return (
    <div
      className={[
        'comp-lib-stack comp-lib-detail',
        showPreviewBody && 'comp-lib-detail--preview',
        showPreviewBody && hasGuidelines && 'comp-lib-detail--flow',
      ].filter(Boolean).join(' ')}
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
          <>
            <ComponentDemoFrame
              paneActive={paneActive}
              component={component}
              allowedFrameOrigins={allowedFrameOrigins}
              fullHeight
              flow={hasGuidelines}
              viewportMode={viewportMode}
              stageTheme={dualThemeEnabled ? stageTheme : null}
              stageTone={stageTone}
              activeDemoIndex={previewState?.activeIndex ?? 0}
              onSelectDemo={setActiveDemoIndex}
              onOpenReference={onOpenReference}
            />
            <ComponentUsageGuidelines
              whenToUse={component.whenToUse}
              whenNotToUse={component.whenNotToUse}
            />
          </>
        )
        : <ComponentDocSection component={component} docState={docState} />}
    </div>
  );
}
