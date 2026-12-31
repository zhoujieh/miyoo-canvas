// @ts-check
import React, { useId } from 'react';
import {
  AnchoredPanel,
  ChoiceCard,
  PanelBody,
  SectionHeader as MiyooSectionHeader,
  Segmented as MiyooSegmented,
  SelectableRow,
  SettingsGroup,
  SettingsSheet,
} from '@zhoujieh/miyoo-design';
import { Glyph, MorphGlyph } from './icons';
import { Button, Dialog, HStack, Text } from './controls';
import {
  EmptyState,
  LiquidGlassDefs,
  ListRow,
  OverlayPortal,
  PanelClose,
  PanelHeader,
  PanelShell,
  Pill,
  StateView,
  ToolButton,
  ToolCapsule,
} from './workspace-ui';

const classes = (/** @type {any} */ base, /** @type {any} */ extra) => (extra ? `${base} ${extra}` : base);

export {
  AnchoredPanel,
  ChoiceCard,
  EmptyState,
  LiquidGlassDefs,
  ListRow,
  OverlayPortal,
  PanelBody,
  PanelClose,
  PanelHeader,
  PanelShell,
  Pill,
  SelectableRow,
  SettingsGroup,
  SettingsSheet,
  StateView,
  ToolButton,
  ToolCapsule,
};

export function PanelAlertDialog(/** @type {any} */ { isOpen, onOpenChange, title, description, actionLabel, isActionLoading, onAction }) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <Dialog isOpen={isOpen} onOpenChange={onOpenChange} purpose="form" role="alertdialog"
      aria-labelledby={titleId} aria-describedby={descriptionId} padding={0}>
      <PanelShell header={<PanelHeader title={title} titleId={titleId} onClose={null} />}>
        <Text color="secondary" id={descriptionId}>{description}</Text>
        <HStack className="ui-dialog-actions" gap={2} justify="end" wrap="wrap">
          <Button variant="ghost" label="取消" data-autofocus onClick={() => onOpenChange(false)} />
          <Button variant="destructive" label={actionLabel} isLoading={isActionLoading} onClick={onAction} />
        </HStack>
      </PanelShell>
    </Dialog>
  );
}

export function SectionHeader(/** @type {any} */ { renderChevron, ...props }) {
  return (
    <MiyooSectionHeader
      renderChevron={renderChevron ?? (expanded => <MorphGlyph kind="disclosure" name={expanded ? 'ChevronDown' : 'ChevronRight'} />)}
      {...props}
    />
  );
}

export function Field(/** @type {any} */ { icon, unit, changed, className, children, ...props }) {
  return (
    <span className={classes('ui-field', className)} data-changed={changed || undefined}>
      {icon && <span className="ui-field-prefix" aria-hidden="true">{icon}</span>}
      {children ?? <input {...props} />}
      {unit && <span className="ui-field-unit" aria-hidden="true">{unit}</span>}
    </span>
  );
}

export function EdgeLabel(/** @type {any} */ { text, className, ...props }) {
  return <button type="button" title={text} className={classes('ui-pill ui-edge-label', className)} {...props}>{text}</button>;
}

export function Segmented(/** @type {any} */ { shape = 'pill', className, renderIcon, ...props }) {
  const shapeClass = shape === 'rounded' ? 'ui-segmented--rounded' : 'ui-segmented--pill';
  return (
    <MiyooSegmented
      shape={shape}
      className={classes(shapeClass, className)}
      renderIcon={renderIcon ?? (icon => (typeof icon === 'string' ? <Glyph name={icon} /> : icon))}
      {...props}
    />
  );
}

export { LoadingOverlay } from './loading-overlay';
export { SpotlightGuide } from './spotlight-guide';
export { MiyooStatusRing } from './miyoo-status-ring';
