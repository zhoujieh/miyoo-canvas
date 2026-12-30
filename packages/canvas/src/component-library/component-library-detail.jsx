// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge as RawBadge, Button as RawButton, IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { Markdown } from '../ui/rich-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { ComponentDemoFrame, openExternalDemo, resolveComponentPreviewState } from './component-demo-frame';
import { sanitizeComponentDocMarkdown } from './component-library-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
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

/**
 * 组件详情页：预览优先全高铺满、无预览自动退化为纯 Markdown 正文直出
 * @param {any} props
 */
export function ComponentLibraryDetail({
  component,
  allowedFrameOrigins = [],
  docState = null,
  onBack = null,
  onCopyComponent = null,
  onOpenReference = null,
}) {
  const [activeDemoIndex, setActiveDemoIndex] = useState(0);
  useEffect(() => { setActiveDemoIndex(0); }, [component?.id]);

  const previewState = useMemo(
    () => (component ? resolveComponentPreviewState(component, { allowedFrameOrigins, activeDemoIndex }) : null),
    [component, allowedFrameOrigins, activeDemoIndex],
  );
  if (!component) return null;
  const title = component.zhName || component.name || '组件';
  const hasPreview = Boolean(previewState?.hasContent);
  const rawDocUrl = component.docUrl ?? '';

  return (
    <div
      className={['comp-lib-stack comp-lib-detail', hasPreview && 'comp-lib-detail--preview'].filter(Boolean).join(' ')}
      data-testid="component-library-detail"
      data-detail-mode={hasPreview ? 'preview' : 'doc'}
    >
      <header className="comp-lib-detail-bar">
        <Button
          size="sm"
          variant="ghost"
          className="comp-lib-back-btn"
          data-testid="comp-lib-back-btn"
          label="返回"
          icon={<Glyph name="ArrowLeft" size={14} />}
          onClick={() => onBack?.()}
        />
        <div className="comp-lib-detail-actions">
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
      {hasPreview
        ? (
          <ComponentDemoFrame
            component={component}
            allowedFrameOrigins={allowedFrameOrigins}
            fullHeight
            activeDemoIndex={previewState?.activeIndex ?? 0}
            onSelectDemo={setActiveDemoIndex}
            onOpenReference={onOpenReference}
          />
        )
        : <ComponentDocSection component={component} docState={docState} />}
    </div>
  );
}
