import React, { createContext, useContext } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { SegmentedControl, SegmentedControlItem, Icon } from './controls';
import './primitives.css';

const classes = (base, extra) => extra ? `${base} ${extra}` : base;

export function Panel({ as: Element = 'section', className, children, ...props }) {
  return <Element className={classes('ui-panel', className)} data-design-panel="" {...props}>{children}</Element>;
}

export const PanelClose = createContext(null);

export function PanelHeader({ as: Element = 'h2', title, subtitle, actions, className, titleClassName }) {
  const close = useContext(PanelClose);
  return <header className={classes('ui-panel-header', className)} data-design-panel-header="">
    <div className="ui-panel-heading">
      <Element className={classes('ui-panel-title', titleClassName)} title={title}>{title}</Element>
      {subtitle && <code className="ui-panel-subtitle" title={subtitle}>{subtitle}</code>}
    </div>
    {(actions || close) && <div className="ui-panel-actions">{actions}{close}</div>}
  </header>;
}

export function SectionHeader({ title, count, expanded, controls, onToggle, trailingChevron, className, ...props }) {
  const label = <><span className="ui-section-title">{title}</span>{count !== undefined && <span className="ui-section-count">{count}</span>}</>;
  const headerClass = classes('ui-section-header', className);
  if (!onToggle) return <h3 className={headerClass}>{label}</h3>;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const chevron = <Chevron aria-hidden="true" />;
  return <button className={headerClass} type="button" aria-expanded={expanded} aria-controls={controls} onClick={onToggle} {...props}>
    {trailingChevron ? <>{label}{chevron}</> : <>{chevron}{label}</>}
  </button>;
}

export function ListRow({ text, icon, meta, stacked, actions, selected, compact, className, tooltip, containerProps, ...props }) {
  const row = <button className={classes('ui-list-row', className)} type="button" aria-current={selected || undefined}
    data-selected={selected || undefined} data-compact={compact || undefined} {...props}>
    {icon && <span className="ui-list-icon" aria-hidden="true">{icon}</span>}
    {stacked ? <span className="ui-list-stack">
      <span className="ui-list-text">{text}</span><span className="ui-list-meta">{meta}</span>
    </span> : <><span className="ui-list-text">{text}</span>
      {meta !== undefined && <span className="ui-list-meta">{meta}</span>}</>}
  </button>;
  const trigger = tooltip ? <Tooltip content={tooltip} placement="end" focusTrigger="always" hasHoverIndication={false}>{row}</Tooltip> : row;
  return actions ? <div className="ui-list-with-actions" {...containerProps}>{trigger}<div className="ui-list-actions">{actions}</div></div> : trigger;
}

export function Field({ icon, unit, changed, className, children, ...props }) {
  return <span className={classes('ui-field', className)} data-changed={changed || undefined}>
    {icon}
    {children ?? <input {...props} />}
    {unit && <span aria-hidden="true">{unit}</span>}
  </span>;
}

export function Pill({ as: Element = 'span', className, children, ...props }) {
  return <Element className={classes('ui-pill', className)} {...props}>{children}</Element>;
}

export function EdgeLabel({ text, className, ...props }) {
  return <Pill as="button" type="button" title={text} className={classes('ui-edge-label', className)} {...props}>{text}</Pill>;
}

export function ToolCapsule({ className, groups }) {
  return <div className={classes('ui-tool-capsule', className)}>
    {groups.map(({ id, label, actions }, index) => <React.Fragment key={id}>
      {index > 0 && <hr className="ui-tool-divider astryx-divider" data-orientation="horizontal" />}
      <div role="group" aria-label={label}>{actions}</div>
    </React.Fragment>)}
  </div>;
}

export function ToolButton({ label, shortcut, icon: Icon, selected, className, ...props }) {
  return <button type="button" className={classes('ui-tool-button', className)} aria-label={label}
    title={shortcut ? `${label} · ${shortcut}` : label} aria-pressed={selected} {...props}>
    <Icon aria-hidden="true" />
  </button>;
}

export function Segmented({ options, ...props }) {
  return <SegmentedControl size="sm" className="ui-segmented" {...props}>
    {options.map(({ value, label, icon }) => <SegmentedControlItem key={value} value={value} label={label}
      isLabelHidden={Boolean(icon)} icon={icon && <Icon icon={icon} size="sm" />} />)}
  </SegmentedControl>;
}

export function EmptyState({ title, hint, action, onAction }) {
  return <div className="ui-empty-state" data-design-empty-state="">
    <div className="ui-empty-title">{title}</div>
    {action ? <button type="button" className="ui-empty-action" aria-label={action} onClick={onAction}>{hint}</button> : <div>{hint}</div>}
  </div>;
}
