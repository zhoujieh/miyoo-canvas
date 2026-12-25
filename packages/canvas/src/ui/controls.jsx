import React from 'react';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@zhoujieh/miyoo-design/themes/canvas.css';
import { Button as AstryxButton } from '@astryxdesign/core/Button';
import { IconButton as AstryxIconButton } from '@astryxdesign/core/IconButton';
import { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';
import { TextArea as AstryxTextArea } from '@astryxdesign/core/TextArea';
import { NumberInput as AstryxNumberInput } from '@astryxdesign/core/NumberInput';
import { Selector as AstryxSelector } from '@astryxdesign/core/Selector';
import { Dialog as AstryxDialog } from '@astryxdesign/core/Dialog';
import { Drawer as AstryxDrawer } from '@astryxdesign/core/Drawer';
import { ContextMenu as AstryxContextMenu } from '@astryxdesign/core/ContextMenu';

export { Badge } from '@astryxdesign/core/Badge';
export { Token } from '@astryxdesign/core/Token';
export { ClickableCard } from '@astryxdesign/core/ClickableCard';
export { EmptyState as LibraryEmptyState } from '@astryxdesign/core/EmptyState';
export { Grid } from '@astryxdesign/core/Grid';
export { AspectRatio } from '@astryxdesign/core/AspectRatio';
export { StatusDot } from '@astryxdesign/core/StatusDot';
export { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
export { AlertDialog } from '@astryxdesign/core/AlertDialog';
export { DialogHeader } from '@astryxdesign/core/Dialog';
export { Field as FormField } from '@astryxdesign/core/Field';
export { FormLayout } from '@astryxdesign/core/FormLayout';
export { Tooltip } from '@astryxdesign/core/Tooltip';
export { Popover } from '@astryxdesign/core/Popover';
export { useCombobox } from '@astryxdesign/core/Selector';
export { Slider } from '@astryxdesign/core/Slider';
export { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
export { percent, pixel } from '@astryxdesign/core/Resizable/utils';
export { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
export { Switch } from '@astryxdesign/core/Switch';
export { Markdown } from '@astryxdesign/core/Markdown';
export {
  ChatComposer,
  ChatComposerDrawer,
  ChatComposerInput,
  ChatLayout,
  ChatLayoutScrollButton,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSendButton,
  ChatToolCalls,
} from '@astryxdesign/core/Chat';
export { Layout, LayoutContent, LayoutFooter, LayoutHeader, LayoutPanel } from '@astryxdesign/core/Layout';
export { Table } from '@astryxdesign/core/Table';
export { Collapsible } from '@astryxdesign/core/Collapsible';
export { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
export { CodeBlock } from '@astryxdesign/core/CodeBlock';
export { MiYooProvider } from '@zhoujieh/miyoo-design';
export { SizeProvider } from '@astryxdesign/core/SizeContext';
export { canvasUiTheme as canvasTheme } from './icons';

function skin(Component, base, control = false) {
  return function Control({ className, disabled, isDisabled, ...props }) {
    const merged = [base, className].filter(Boolean).join(' ');
    const normalizedDisabled = isDisabled ?? disabled;
    return <Component
      {...props}
      {...(normalizedDisabled !== undefined ? { isDisabled: normalizedDisabled } : null)}
      {...(control ? { controlClassName: merged } : { className: merged })}
    />;
  };
}

export const Button = skin(AstryxButton, 'ui-button');
const StyledIconButton = skin(AstryxIconButton, 'ui-icon-button');

export function IconButton({ tool, className, icon, label, ...props }) {
  if (tool) return <button type="button" className={['ui-tool-button', className].filter(Boolean).join(' ')}
    aria-label={label} {...props}>{icon}</button>;
  return <StyledIconButton className={className} icon={icon} label={label} {...props} />;
}
export const TextInput = skin(AstryxTextInput, 'ui-input', true);
export const NumberInput = skin(AstryxNumberInput, 'ui-input', true);
export const TextArea = skin(AstryxTextArea, 'ui-input');
export const Selector = skin(AstryxSelector, 'ui-input', true);
export const Dialog = skin(AstryxDialog, 'ui-dialog');
export const Drawer = skin(AstryxDrawer, 'ui-drawer');

function hideNestedPopovers(root) {
  if (!root) return;
  const flyouts = [...root.querySelectorAll('[popover]')].reverse();
  for (const flyout of flyouts) {
    if (typeof flyout.hidePopover === 'function') {
      if (flyout.matches(':popover-open')) flyout.hidePopover();
    } else if (flyout.style.display === 'block') {
      flyout.style.display = 'none';
      const toggle = new Event('toggle', { bubbles: false });
      Object.defineProperty(toggle, 'newState', { value: 'closed', configurable: true });
      flyout.dispatchEvent(toggle);
    }
  }
}

function sweepContextMenuFlyouts({ onlyWhenRootClosed = true } = {}) {
  if (typeof document === 'undefined') return;
  for (const menu of document.querySelectorAll('.astryx-context-menu')) {
    const rootPopover = menu.closest('[popover]');
    if (onlyWhenRootClosed && rootPopover?.matches(':popover-open')) continue;
    hideNestedPopovers(menu);
  }
}

/**
 * 兜底清扫 ContextMenu 关闭或重开时残留的嵌套 [popover] 子菜单，
 * 避免 keepsMountAfterShow 复用 DOM 时子菜单锚点失效错位到视口左上角。
 */
export function ContextMenu({ onOpenChange, onContextMenu, ...props }) {
  const handleOpenChange = React.useCallback(nextOpen => {
    if (!nextOpen) sweepContextMenuFlyouts({ onlyWhenRootClosed: true });
    onOpenChange?.(nextOpen);
  }, [onOpenChange]);
  const handleContextMenu = React.useCallback(event => {
    sweepContextMenuFlyouts({ onlyWhenRootClosed: false });
    onContextMenu?.(event);
  }, [onContextMenu]);
  return <AstryxContextMenu {...props} onOpenChange={handleOpenChange} onContextMenu={handleContextMenu} />;
}

const gapValue = { 0: 'none', 0.5: 'xs', 1: 'sm', 1.5: 'md', 2: 'lg', 3: 'xl' };
const alignment = { start: 'start', end: 'end', center: 'center', baseline: 'baseline', between: 'space-between' };

function Stack({ direction, gap, padding, align, vAlign, justify, wrap, width, className, ...props }) {
  return <div className={['ui-stack', className].filter(Boolean).join(' ')} data-direction={direction}
    data-gap={gapValue[gap]} data-padding={gapValue[padding]} data-align={alignment[align ?? vAlign]}
    data-justify={alignment[justify]} data-wrap={wrap || undefined} data-fill={width === '100%' || undefined} {...props} />;
}
export const HStack = props => <Stack direction="row" {...props} />;
export const VStack = props => <Stack direction="column" {...props} />;
export const StackItem = ({ size, ...props }) => <div className={size === 'fill' ? 'ui-stack-fill' : undefined} {...props} />;

export function Text({ as: Element = 'span', className, type, size, weight, color, maxLines, ...props }) {
  const tone = color === 'secondary' ? 'secondary' : color === 'tertiary' ? 'tertiary' : color === 'danger' ? 'danger' : undefined;
  return <Element className={['ui-text', className].filter(Boolean).join(' ')} data-tone={tone}
    data-type={type ?? (size === 'sm' ? 'body-sm' : undefined)} data-weight={weight} data-lines={maxLines} {...props} />;
}
export const Heading = ({ level = 2, ...props }) => <Text as={'h' + level} type="title" {...props} />;
export const Code = props => <Text as="code" type="mono" {...props} />;
const keyNames = {
  '⌘': 'Command', '⇧': 'Shift', '⌥': 'Option', '⌃': 'Control',
  '⌫': '退格', '⏎': '回车', '⎋': 'Escape', '⇥': 'Tab', '␣': '空格',
  '+': '加号', '−': '减号', '↑': '上箭头', '↓': '下箭头', '←': '左箭头', '→': '右箭头',
};

export const undoKeys = [['⌘', 'Z'], ['⌃', 'Z']];
export const redoKeys = [['⌘', '⇧', 'Z'], ['⌃', '⇧', 'Z']];

export function Kbd({ children }) {
  return <kbd className="ui-shortcut-key" aria-hidden="true">{children}</kbd>;
}

export function KbdCombo({ keys }) {
  const combinations = Array.isArray(keys[0]) ? keys : [keys];
  const label = combinations.map(combo => combo.map(key => keyNames[key] ?? key).join(' ')).join(' 或 ');
  return <span className="ui-shortcut-keys" role="group" aria-label={label}>
    {combinations.map((combo, index) => <React.Fragment key={combo.join(' ')}>
      {index > 0 && <span aria-hidden="true">/</span>}
      {combo.map((key, i) => <Kbd key={i}>{key}</Kbd>)}
    </React.Fragment>)}
  </span>;
}
export const Card = ({ className, padding, ...props }) => <VStack className={['ui-card', className].filter(Boolean).join(' ')} padding={padding} {...props} />;
export const Divider = () => <hr className="ui-divider astryx-divider" data-orientation="horizontal" />;
export const Center = ({ axis, minHeight, padding, ...props }) => <VStack className="ui-loading" align="center" justify="center" padding={padding} {...props} />;
