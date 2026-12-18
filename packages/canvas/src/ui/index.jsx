import React, { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { Glyph, MorphGlyph, PathGlyph } from './icons';
import { Button, Dialog, HStack, IconButton, Text, Tooltip } from './controls';
import './primitives.css';

const classes = (base, extra) => extra ? `${base} ${extra}` : base;

export function PanelShell({ as: Element = 'section', className, header, bodyClassName, children, ...props }) {
  return <Element className={classes('ui-panel', className)} data-design-panel="" {...props}>
    {header}
    <PanelBody className={bodyClassName}>{children}</PanelBody>
  </Element>;
}

export function PanelBody({ className, children }) {
  return <div className={classes('ui-panel-body', className)} data-design-panel-body="" onScroll={event => {
    const body = event.currentTarget;
    body.parentElement.toggleAttribute('data-panel-scrolled', body.scrollTop > 0);
  }}>{children}</div>;
}

export const PanelClose = createContext(null);

export function PanelHeader({ as: Element = 'h2', title, badge, subtitle, actions, className, titleClassName, titleId, onClose }) {
  const close = useContext(PanelClose);
  const closeButton = onClose === undefined ? close : onClose && <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />;
  return <header className={classes('ui-panel-header', className)} data-design-panel-header="">
    <div className="ui-panel-heading">
      <Element id={titleId} className={classes('ui-panel-title', titleClassName)} title={title}
        tabIndex={onClose ? -1 : undefined} data-autofocus={onClose ? 'dialog-title' : undefined}>{title}</Element>
      {badge}
      {subtitle && <code className="ui-panel-subtitle" title={subtitle}>{subtitle}</code>}
    </div>
    {(actions || closeButton) && <div className="ui-panel-actions">{actions}{closeButton}</div>}
  </header>;
}

export function PanelAlertDialog({ isOpen, onOpenChange, title, description, actionLabel, isActionLoading, onAction }) {
  const titleId = useId();
  const descriptionId = useId();
  return <Dialog isOpen={isOpen} onOpenChange={onOpenChange} purpose="form" role="alertdialog"
    aria-labelledby={titleId} aria-describedby={descriptionId} padding={0}>
    <PanelShell header={<PanelHeader title={title} titleId={titleId} onClose={null} />}>
      <Text color="secondary" id={descriptionId}>{description}</Text>
      <HStack className="ui-dialog-actions" gap={2} justify="end" wrap="wrap">
        <Button variant="ghost" label="取消" data-autofocus onClick={() => onOpenChange(false)} />
        <Button variant="destructive" label={actionLabel} isLoading={isActionLoading} onClick={onAction} />
      </HStack>
    </PanelShell>
  </Dialog>;
}

export function SectionHeader({ title, count, expanded, controls, onToggle, trailingChevron, className, ...props }) {
  const label = <><span className="ui-section-title">{title}</span>{count !== undefined && <span className="ui-section-count">{count}</span>}</>;
  const headerClass = classes('ui-section-header', className);
  if (!onToggle) return <h3 className={headerClass}>{label}</h3>;
  const chevron = <MorphGlyph kind="disclosure" name={expanded ? 'ChevronDown' : 'ChevronRight'} />;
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
    {icon && <span className="ui-field-prefix" aria-hidden="true">{icon}</span>}
    {children ?? <input {...props} />}
    {unit && <span className="ui-field-unit" aria-hidden="true">{unit}</span>}
  </span>;
}

export function Pill({ as: Element = 'span', className, children, disabled, label, ...props }) {
  if (Element === 'button') return <Button size="sm" variant="ghost" isDisabled={disabled}
    label={label ?? props['aria-label']}
    className={classes('ui-pill', className)} {...props}>{children}</Button>;
  return <Element className={classes('ui-pill', className)} {...props}>{children}</Element>;
}

export function EdgeLabel({ text, className, ...props }) {
  return <button type="button" title={text} className={classes('ui-pill ui-edge-label', className)} {...props}>{text}</button>;
}

export function ToolCapsule({ className, groups }) {
  return <div className={classes('ui-tool-capsule', className)}>
    {groups.map(({ id, label, actions }) => <div key={id} role="group" aria-label={label}>{actions}</div>)}
  </div>;
}

export function ToolButton({ label, icon, morph, pathAnimate = false, animateState, size = 20, selected, className, onPointerEnter, ...props }) {
  const [hoverTick, setHoverTick] = useState(0);
  const disabled = Boolean(props.disabled || props['aria-disabled']);
  const handlePointerEnter = event => {
    onPointerEnter?.(event);
    if (pathAnimate && !disabled && event.pointerType !== 'touch') {
      setHoverTick(count => count + 1);
    }
  };
  const glyph = typeof icon === 'string'
    ? (pathAnimate
      ? <PathGlyph name={icon} size={size} morph={Boolean(morph)} morphKind={typeof morph === 'string' ? morph : undefined}
          active={animateState ?? Boolean(selected)} trigger={hoverTick} />
      : (morph ? <MorphGlyph kind={morph} name={icon} size={size} /> : <Glyph name={icon} size={size} />))
    : icon;
  return <IconButton tool className={className} label={label} aria-pressed={selected}
    icon={glyph} onPointerEnter={pathAnimate || onPointerEnter ? handlePointerEnter : undefined} {...props} />;
}

export function Segmented({ label, options, value, onChange, isDisabled, layout, className }) {
  const ref = useRef(null);
  const selected = options.findIndex(option => option.value === value);
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const syncThumb = () => {
      const buttons = container.querySelectorAll('button[role="radio"]');
      const active = selected >= 0 ? buttons[selected] : null;
      if (!active || active.offsetWidth <= 0) {
        container.style.removeProperty('--segment-thumb-offset');
        container.style.removeProperty('--segment-thumb-width');
        return;
      }
      const padStart = parseFloat(getComputedStyle(container).paddingInlineStart || getComputedStyle(container).paddingLeft || '0') || 0;
      container.style.setProperty('--segment-thumb-offset', `${active.offsetLeft - padStart}px`);
      container.style.setProperty('--segment-thumb-width', `${active.offsetWidth}px`);
    };
    syncThumb();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncThumb);
    observer.observe(container);
    for (const button of container.querySelectorAll('button[role="radio"]')) observer.observe(button);
    return () => observer.disconnect();
  }, [selected, options]);
  const select = index => {
    onChange(options[index].value);
    ref.current.querySelectorAll('button')[index]?.focus();
  };
  function onKeyDown(event) {
    const index = [...ref.current.querySelectorAll('button')].indexOf(event.target);
    const length = options.length;
    const next = {
      ArrowLeft: (index + length - 1) % length,
      ArrowRight: (index + 1) % length,
      ArrowUp: (index + length - 1) % length,
      ArrowDown: (index + 1) % length,
      Home: 0,
      End: length - 1,
    }[event.key];
    if (index < 0 || next === undefined || isDisabled) return;
    event.preventDefault();
    select(next);
  }
  return <div ref={ref} className={classes('ui-segmented', className)} role="radiogroup" aria-label={label} data-layout={layout}
    style={{ '--segment-count': options.length, '--segment-selected': selected }} onKeyDown={onKeyDown}>
    <span className="ui-segment-thumb" aria-hidden="true" hidden={selected < 0} />
    {options.map(({ value: option, label, icon }, index) => <button key={option} type="button" role="radio"
      aria-checked={selected === index} aria-label={label} data-value={option} disabled={isDisabled}
      tabIndex={selected === index || (selected === -1 && index === 0) ? 0 : -1} onClick={() => onChange(option)}>
      {icon ? <Glyph name={icon} /> : label}
    </button>)}
  </div>;
}

export function EmptyState({ title, hint, action, onAction }) {
  return <div className="ui-empty-state" data-design-empty-state="">
    <div className="ui-empty-title">{title}</div>
    {action ? <Button size="sm" variant="ghost" className="ui-empty-action" label={action} onClick={onAction}>{hint}</Button> : <div>{hint}</div>}
  </div>;
}

export { LiquidGlassDefs } from './icons';
