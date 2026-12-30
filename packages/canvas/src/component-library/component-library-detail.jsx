// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge as RawBadge, Button as RawButton, IconButton as RawIconButton, Tooltip as RawTooltip } from '../ui/controls';
import { CodeBlock, Markdown } from '../ui/rich-controls';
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

/** @param {{ whenToUse: string[], whenNotToUse: string[] }} props */
function ComponentDecisionSection({ whenToUse, whenNotToUse }) {
  const hasUse = whenToUse.length > 0;
  const hasNotUse = whenNotToUse.length > 0;
  const count = (hasUse ? 1 : 0) + (hasNotUse ? 1 : 0);
  if (count === 0) return null;
  return (
    <div className="comp-lib-decision-grid" data-decision-count={count} data-testid="comp-lib-decision-grid">
      {hasUse && (
        <section className="side-pane-section comp-lib-decision-group">
          <h4 className="side-pane-section-title">适用场景</h4>
          <div className="side-pane-card">
            <ul className="side-pane-prose-list">
              {whenToUse.map((item, idx) => <li key={idx} className="side-pane-prose-item">{item}</li>)}
            </ul>
          </div>
        </section>
      )}
      {hasNotUse && (
        <section className="side-pane-section comp-lib-decision-group">
          <h4 className="side-pane-section-title">不适用</h4>
          <div className="side-pane-card">
            <ul className="side-pane-prose-list">
              {whenNotToUse.map((item, idx) => <li key={idx} className="side-pane-prose-item">{item}</li>)}
            </ul>
          </div>
        </section>
      )}
    </div>
  );
}

/** @param {{ propsList: any[] }} props */
function ComponentPropsSection({ propsList }) {
  if (propsList.length === 0) return null;
  return (
    <section className="side-pane-section" data-testid="comp-lib-props-section">
      <h4 className="side-pane-section-title">Props</h4>
      <div className="side-pane-card comp-lib-props-wrap">
        <table className="comp-lib-props-table">
          <thead><tr><th>属性</th><th>类型</th><th>默认</th><th>说明</th></tr></thead>
          <tbody>
            {propsList.map(prop => (
              <tr key={prop.name}>
                <td className="comp-lib-props-name">{prop.name}{prop.required ? ' *' : ''}</td>
                <td className="comp-lib-props-code">{prop.type || '-'}</td>
                <td className="comp-lib-props-default">{prop.defaultValue ?? '-'}</td>
                <td>{prop.description || '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** @param {{ component: any, docState: any }} props */
function ComponentDocSection({ component, docState }) {
  const docMatches = docState?.componentId === component.id;
  const safeUsageNotes = sanitizeComponentDocMarkdown(component.usageNotes);
  const safeDocContent = docMatches && docState?.content ? sanitizeComponentDocMarkdown(docState.content) : '';
  if (!safeUsageNotes && !(docMatches && (docState?.loading || safeDocContent || docState?.error))) return null;
  const handleImgErrorCapture = (/** @type {any} */ event) => {
    const target = event?.target;
    if (target && target.tagName === 'IMG') {
      target.setAttribute('data-broken', 'true');
    }
  };
  return (
    <section className="side-pane-section" data-testid="comp-lib-doc-section">
      <h4 className="side-pane-section-title">用法与规范</h4>
      <div className="side-pane-card side-pane-markdown comp-lib-doc-box" onErrorCapture={handleImgErrorCapture}>
        {safeUsageNotes && <Markdown contentWidth="100%">{safeUsageNotes}</Markdown>}
        {docMatches && docState?.loading && <span className="comp-lib-meta">正在读取仓内文档…</span>}
        {docMatches && docState?.error && <Badge variant="warning" label={docState.error} />}
        {safeDocContent && <Markdown contentWidth="100%">{safeDocContent}</Markdown>}
      </div>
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

/** @param {{ code: string, onCopyText: any }} props */
function ComponentExampleSection({ code, onCopyText }) {
  const [copied, markCopied] = useTransientCopied(1600);
  if (!code) return null;
  const handleCopy = async () => {
    await onCopyText?.(code, '已复制代码示例');
    markCopied();
  };
  return (
    <section className="side-pane-section" data-testid="comp-lib-example-section">
      <div className="side-pane-section-head">
        <h4 className="side-pane-section-title">代码示例</h4>
        {typeof onCopyText === 'function' && (
          <Button
            size="sm"
            variant="ghost"
            label={copied ? '已复制' : '复制'}
            icon={<Glyph name={copied ? 'Check' : 'Copy'} size={14} />}
            onClick={() => { void handleCopy(); }}
          />
        )}
      </div>
      <div className="side-pane-card comp-lib-code-wrap">
        <CodeBlock code={code} language="tsx" width="100%" size="sm" hasCopyButton={false} />
      </div>
    </section>
  );
}

/**
 * 组件详情页：返回 + 单按钮复制给 Agent + 标题外置卡片规范区块
 * @param {any} props
 */
export function ComponentLibraryDetail({
  component,
  categories = [],
  isPublicReview = false,
  allowedFrameOrigins = [],
  docState = null,
  onBack = null,
  onCopyComponent = null,
  onCopyText = null,
  onOpenReference = null,
}) {
  const previewState = useMemo(
    () => (component ? resolveComponentPreviewState(component, { allowedFrameOrigins }) : null),
    [component, allowedFrameOrigins],
  );
  if (!component) return null;
  const title = component.zhName || component.name || '组件';
  const categoryLabel = categories.find((/** @type {any} */ c) => c?.id === component.category)?.label || component.category || '';
  const whenToUse = Array.isArray(component.whenToUse) ? component.whenToUse : [];
  const whenNotToUse = Array.isArray(component.whenNotToUse) ? component.whenNotToUse : [];
  const propsList = Array.isArray(component.props) ? component.props : [];
  const rules = Array.isArray(component.rules) ? component.rules : [];
  const showHeaderExternalActions = !previewState?.hasContent;
  const rawDocUrl = component.docUrl ?? '';

  return (
    <div className="comp-lib-stack comp-lib-detail" data-testid="component-library-detail">
      <header className="comp-lib-detail-head">
        <div className="comp-lib-detail-bar">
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
            {showHeaderExternalActions && rawDocUrl && typeof onOpenReference === 'function' && (
              <Tooltip content="打开原文档" placement="below" alignment="end" hasHoverIndication={false}>
                <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-doc-btn" label="打开原文档" icon={<Glyph name="BookOpen" size={15} />} onClick={() => onOpenReference(rawDocUrl, title)} />
              </Tooltip>
            )}
            {showHeaderExternalActions && previewState?.canOpenExternalDemo && (
              <Tooltip content="新标签页打开 Demo" placement="below" alignment="end" hasHoverIndication={false}>
                <IconButton size="sm" variant="ghost" data-testid="comp-lib-open-demo-btn" label="新标签页打开 Demo" icon={<Glyph name="ExternalLink" size={15} />} onClick={() => openExternalDemo(previewState.previewCheck?.url || '')} />
              </Tooltip>
            )}
            <ComponentCopyButton component={component} onCopyComponent={onCopyComponent} />
          </div>
        </div>
        <div className="comp-lib-detail-titles">
          <h3 className="comp-lib-detail-name">
            {title}
            {component.zhName && component.name && component.zhName !== component.name ? ` · ${component.name}` : ''}
          </h3>
          <div className="comp-lib-detail-meta">
            {categoryLabel && <Badge variant="neutral" label={categoryLabel} />}
            {!isPublicReview && component.sourceFile && <code className="comp-lib-source-code">{component.sourceFile}</code>}
          </div>
          {component.summary && <p className="comp-lib-detail-summary">{component.summary}</p>}
        </div>
      </header>
      <ComponentDemoFrame component={component} allowedFrameOrigins={allowedFrameOrigins} onOpenReference={onOpenReference} />
      <ComponentDecisionSection whenToUse={whenToUse} whenNotToUse={whenNotToUse} />
      {rules.length > 0 && (
        <section className="side-pane-section">
          <h4 className="side-pane-section-title">关键约束</h4>
          <div className="side-pane-card">
            <ul className="comp-lib-rule-list">
              {rules.map((/** @type {any} */ rule, /** @type {number} */ idx) => (
                <li key={rule?.id || idx} className="comp-lib-rule-item">
                  <Badge variant={rule?.severity === 'error' ? 'error' : 'warning'} label={rule?.severity === 'error' ? '必守' : '建议'} />
                  <span className="comp-lib-rule-text">{rule?.summary}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
      <ComponentPropsSection propsList={propsList} />
      <ComponentExampleSection code={component.usageExample} onCopyText={onCopyText} />
      <ComponentDocSection component={component} docState={docState} />
    </div>
  );
}
