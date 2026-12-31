// @ts-check
import React, { useState } from 'react';
import {
  ListRow,
  OverlayPortal,
  PanelClose,
  PanelHeader as MiyooPanelHeader,
  PanelShell,
  ToolCapsule,
} from '@zhoujieh/miyoo-design';
import { Glyph, LiquidGlassDefs, MorphGlyph, PathGlyph } from './icons';
import { Button, Center, IconButton, LayoutPanel, Text } from './core-controls';
import { StateView } from './state-view';
import './primitives/core.css';
import './primitives/toolbar.css';
import './primitives/settings.css';
import './primitives/agent-companion.css';
import './primitives/shell-appearance.css';

export { Button, Center, LayoutPanel, Text };

const classes = (/** @type {any} */ base, /** @type {any} */ extra) => (extra ? `${base} ${extra}` : base);

export {
  LiquidGlassDefs,
  ListRow,
  OverlayPortal,
  PanelClose,
  PanelShell,
  StateView,
  ToolCapsule,
};

export function PanelHeader(/** @type {any} */ { renderCloseButton, ...props }) {
  return (
    <MiyooPanelHeader
      renderCloseButton={renderCloseButton ?? (onClose => <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />)}
      {...props}
    />
  );
}

export function Pill(/** @type {any} */ { as: Element = 'span', className, children, disabled, label, ...props }) {
  if (Element === 'button') {
    return (
      <Button
        size="sm"
        variant="ghost"
        isDisabled={disabled}
        label={label ?? props['aria-label']}
        className={classes('ui-pill', className)}
        {...props}
      >
        {children}
      </Button>
    );
  }
  return <Element className={classes('ui-pill', className)} {...props}>{children}</Element>;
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
  return (
    <IconButton
      tool
      className={className}
      label={label}
      aria-pressed={selected}
      icon={glyph}
      onPointerEnter={pathAnimate || onPointerEnter ? handlePointerEnter : undefined}
      {...props}
    />
  );
}

export function EmptyState(/** @type {any} */ { title, hint, action, onAction }) {
  return (
    <StateView
      title={title}
      description={action ? undefined : hint}
      actions={action ? <Button size="sm" variant="ghost" className="ui-empty-action" label={action} onClick={onAction}>{hint}</Button> : undefined}
    />
  );
}
