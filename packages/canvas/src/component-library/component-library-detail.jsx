// @ts-check
import React from 'react';
import { Badge as RawBadge, Button as RawButton, DropdownMenu, IconButton as RawIconButton } from '../ui/controls';
import { CodeBlock, Markdown } from '../ui/rich-controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { ComponentDemoFrame } from './component-demo-frame';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {{ whenToUse: string[], whenNotToUse: string[] }} props */
function ComponentDecisionSection({ whenToUse, whenNotToUse }) {
  if (whenToUse.length === 0 && whenNotToUse.length === 0) return null;
  return (
    <section className="comp-lib-decision-grid" data-testid="comp-lib-decision-grid">
      <div className="comp-lib-decision-box">
        <h4 className="comp-lib-section-label">适用场景</h4>
        {whenToUse.length > 0 ? <ul className="comp-lib-decision-list">{whenToUse.map((item, idx) => <li key={idx}>{item}</li>)}</ul> : <span className="comp-lib-meta">暂未补充</span>}
      </div>
      <div className="comp-lib-decision-box">
        <h4 className="comp-lib-section-label">不适用与避坑</h4>
        {whenNotToUse.length > 0 ? <ul className="comp-lib-decision-list">{whenNotToUse.map((item, idx) => <li key={idx}>{item}</li>)}</ul> : <span className="comp-lib-meta">暂未补充</span>}
      </div>
    </section>
  );
}

/** @param {{ propsList: any[] }} props */
function ComponentPropsSection({ propsList }) {
  if (propsList.length === 0) return null;
  return (
    <section className="comp-lib-section" data-testid="comp-lib-props-section">
      <h4 className="comp-lib-section-label">Props 参数</h4>
      <table className="comp-lib-props-table">
        <thead><tr><th>属性</th><th>类型</th><th>默认</th><th>说明</th></tr></thead>
        <tbody>
          {propsList.map(prop => (
            <tr key={prop.name}>
              <td className="comp-lib-props-name">{prop.name}{prop.required ? ' *' : ''}</td>
              <td>{prop.type || '-'}</td>
              <td>{prop.defaultValue ?? '-'}</td>
              <td>{prop.description || '-'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** @param {{ component: any, docState: any }} props */
function ComponentDocSection({ component, docState }) {
  const docMatches = docState?.componentId === component.id;
  if (!component.usageNotes && !(docMatches && (docState?.loading || docState?.content || docState?.error))) return null;
  return (
    <section className="comp-lib-section" data-testid="comp-lib-doc-section">
      <h4 className="comp-lib-section-label">用法与规范</h4>
      <div className="comp-lib-doc-box">
        {component.usageNotes && <Markdown contentWidth="100%">{component.usageNotes}</Markdown>}
        {docMatches && docState?.loading && <span className="comp-lib-meta">正在读取仓内文档…</span>}
        {docMatches && docState?.error && <Badge variant="warning" label={docState.error} />}
        {docMatches && docState?.content && <Markdown contentWidth="100%">{docState.content}</Markdown>}
      </div>
    </section>
  );
}

/** @param {{ component: any, onCopyComponent: any }} props */
function ComponentCopySplitButton({ component, onCopyComponent }) {
  if (typeof onCopyComponent !== 'function') return null;
  const copyMenuItems = [
    { id: 'copy-select', label: '复制设计选用指令', icon: <Glyph name="Sparkles" size={14} />, onClick: () => onCopyComponent(component, 'select') },
    { id: 'copy-fix', label: '复制走查修改指令', icon: <Glyph name="Pencil" size={14} />, onClick: () => onCopyComponent(component, 'fix') },
  ];
  return (
    <div className="comp-lib-copy-split" data-testid="comp-lib-copy-split">
      <Button size="sm" variant="primary" data-testid="comp-lib-copy-summary-btn" label="一键复制给 Agent" icon={<Glyph name="Copy" size={14} />} onClick={() => onCopyComponent(component, 'summary')} />
      <DropdownMenu
        placement="below"
        alignment="end"
        presentation="popover"
        hasChevron={false}
        menuWidth={180}
        items={copyMenuItems}
        renderTrigger={props => <IconButton {...props} size="sm" variant="secondary" data-testid="comp-lib-copy-menu-btn" label="更多复制指令" icon={<Glyph name="ChevronDown" size={14} />} />}
      />
    </div>
  );
}

/**
 * 组件详情页：返回目录 + 分体一键复制给 Agent + 真预览 + 场景决策 + Props + 代码示例 + 仓内文档。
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
  if (!component) return null;
  const categoryLabel = categories.find((/** @type {any} */ c) => c?.id === component.category)?.label || component.category || '';
  const whenToUse = Array.isArray(component.whenToUse) ? component.whenToUse : [];
  const whenNotToUse = Array.isArray(component.whenNotToUse) ? component.whenNotToUse : [];
  const propsList = Array.isArray(component.props) ? component.props : [];
  const rules = Array.isArray(component.rules) ? component.rules : [];

  return (
    <div className="comp-lib-stack" data-testid="component-library-detail">
      <header className="comp-lib-detail-head">
        <div className="comp-lib-detail-bar">
          <Button size="sm" variant="ghost" data-testid="comp-lib-back-btn" label="返回目录" icon={<Glyph name="ArrowLeft" size={14} />} onClick={() => onBack?.()} />
          <ComponentCopySplitButton component={component} onCopyComponent={onCopyComponent} />
        </div>
        <div className="comp-lib-detail-titles">
          <h3 className="comp-lib-detail-name">
            {component.zhName || component.name}
            {component.zhName && component.name && component.zhName !== component.name ? ` · ${component.name}` : ''}
          </h3>
          <div className="comp-lib-detail-meta">
            {categoryLabel && <Badge variant="neutral" label={categoryLabel} />}
            {!isPublicReview && component.sourceFile && <code className="comp-lib-source-code">{component.sourceFile}</code>}
          </div>
          {component.summary && <p className="comp-lib-empty-desc">{component.summary}</p>}
        </div>
      </header>
      <ComponentDemoFrame component={component} allowedFrameOrigins={allowedFrameOrigins} onOpenReference={onOpenReference} />
      <ComponentDecisionSection whenToUse={whenToUse} whenNotToUse={whenNotToUse} />
      {rules.length > 0 && (
        <section className="comp-lib-section">
          <h4 className="comp-lib-section-label">关键约束</h4>
          <div className="comp-lib-decision-box">
            <ul className="comp-lib-decision-list">
              {rules.map((/** @type {any} */ rule, /** @type {number} */ idx) => (
                <li key={rule?.id || idx}><Badge variant={rule?.severity === 'error' ? 'error' : 'warning'} label={rule?.severity === 'error' ? '必守' : '建议'} /> <span>{rule?.summary}</span></li>
              ))}
            </ul>
          </div>
        </section>
      )}
      <ComponentPropsSection propsList={propsList} />
      {component.usageExample && (
        <section className="comp-lib-section" data-testid="comp-lib-example-section">
          <div className="comp-lib-section-head">
            <h4 className="comp-lib-section-label">最小代码示例</h4>
            {typeof onCopyText === 'function' && (
              <Button size="sm" variant="ghost" label="复制代码" icon={<Glyph name="Copy" size={14} />} onClick={() => onCopyText(component.usageExample, '已复制代码示例')} />
            )}
          </div>
          <CodeBlock code={component.usageExample} language="tsx" />
        </section>
      )}
      <ComponentDocSection component={component} docState={docState} />
    </div>
  );
}
