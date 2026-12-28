// @ts-check
import React, { useId, useState } from 'react';
import {
  AnchoredPanel,
  ChoiceCard,
  ListRow,
  OverlayPortal,
  PanelBody,
  PanelClose,
  PanelHeader as MiyooPanelHeader,
  PanelShell,
  SectionHeader as MiyooSectionHeader,
  Segmented as MiyooSegmented,
  SelectableRow,
  SettingsGroup,
  SettingsSheet,
  ToolCapsule,
} from '@zhoujieh/miyoo-design';
import { Glyph, MorphGlyph, PathGlyph } from './icons';
import { Button, Dialog, HStack, IconButton, Text } from './controls';
import { StateView } from './state-view';
import './primitives.css';

const classes = (/** @type {any} */ base, /** @type {any} */ extra) => extra ? `${base} ${extra}` : base;

export {
  AnchoredPanel,
  ChoiceCard,
  ListRow,
  OverlayPortal,
  PanelBody,
  PanelClose,
  PanelShell,
  SelectableRow,
  SettingsGroup,
  SettingsSheet,
  ToolCapsule,
};

export function PanelHeader(/** @type {any} */ { renderCloseButton, ...props }) {
  return <MiyooPanelHeader
    renderCloseButton={renderCloseButton ?? (onClose => <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />)}
    {...props}
  />;
}

export function PanelAlertDialog(/** @type {any} */ { isOpen, onOpenChange, title, description, actionLabel, isActionLoading, onAction }) {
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

export function SectionHeader(/** @type {any} */ { renderChevron, ...props }) {
  return <MiyooSectionHeader
    renderChevron={renderChevron ?? (expanded => <MorphGlyph kind="disclosure" name={expanded ? 'ChevronDown' : 'ChevronRight'} />)}
    {...props}
  />;
}

export function Field(/** @type {any} */ { icon, unit, changed, className, children, ...props }) {
  return <span className={classes('ui-field', className)} data-changed={changed || undefined}>
    {icon && <span className="ui-field-prefix" aria-hidden="true">{icon}</span>}
    {children ?? <input {...props} />}
    {unit && <span className="ui-field-unit" aria-hidden="true">{unit}</span>}
  </span>;
}

export function Pill(/** @type {any} */ { as: Element = 'span', className, children, disabled, label, ...props }) {
  if (Element === 'button') return <Button size="sm" variant="ghost" isDisabled={disabled}
    label={label ?? props['aria-label']}
    className={classes('ui-pill', className)} {...props}>{children}</Button>;
  return <Element className={classes('ui-pill', className)} {...props}>{children}</Element>;
}

export function EdgeLabel(/** @type {any} */ { text, className, ...props }) {
  return <button type="button" title={text} className={classes('ui-pill ui-edge-label', className)} {...props}>{text}</button>;
}

export function ToolButton(/** @type {any} */ { label, icon, morph, pathAnimate = false, animateState, size = 20, selected, className, onPointerEnter, ...props }) {
  const [hoverTick, setHoverTick] = useState(0);
  const disabled = Boolean(props.disabled || props['aria-disabled']);
  const handlePointerEnter = (/** @type {any} */ event) => {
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

export function Segmented(/** @type {any} */ { renderIcon, ...props }) {
  return <MiyooSegmented
    renderIcon={renderIcon ?? (icon => typeof icon === 'string' ? <Glyph name={icon} /> : icon)}
    {...props}
  />;
}

export { StateView };

export function EmptyState(/** @type {any} */ { title, hint, action, onAction }) {
  return <StateView
    title={title}
    description={action ? undefined : hint}
    actions={action ? <Button size="sm" variant="ghost" className="ui-empty-action" label={action} onClick={onAction}>{hint}</Button> : undefined}
  />;
}

export { LiquidGlassDefs } from './icons';
export { LoadingOverlay } from './loading-overlay';
export { SpotlightGuide } from './spotlight-guide';
export { MiyooStatusRing } from './miyoo-status-ring';
