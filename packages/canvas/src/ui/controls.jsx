import React from 'react';
import { Button as AstryxButton } from '@astryxdesign/core/Button';
import { IconButton as AstryxIconButton } from '@astryxdesign/core/IconButton';
import { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';
import { TextArea as AstryxTextArea } from '@astryxdesign/core/TextArea';
import { NumberInput as AstryxNumberInput } from '@astryxdesign/core/NumberInput';
import { Selector as AstryxSelector } from '@astryxdesign/core/Selector';
import { Dialog as AstryxDialog } from '@astryxdesign/core/Dialog';
import { Drawer as AstryxDrawer } from '@astryxdesign/core/Drawer';

export { Icon } from '@astryxdesign/core/Icon';
export { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
export { ContextMenu } from '@astryxdesign/core/ContextMenu';
export { AlertDialog } from '@astryxdesign/core/AlertDialog';
export { DialogHeader } from '@astryxdesign/core/Dialog';
export { Tooltip } from '@astryxdesign/core/Tooltip';
export { Popover } from '@astryxdesign/core/Popover';
export { useCombobox } from '@astryxdesign/core/Selector';
export { Slider } from '@astryxdesign/core/Slider';
export { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
export { percent, pixel } from '@astryxdesign/core/Resizable/utils';
export { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
export { Markdown } from '@astryxdesign/core/Markdown';
export { Layout, LayoutContent, LayoutFooter, LayoutHeader, LayoutPanel } from '@astryxdesign/core/Layout';
export { Table } from '@astryxdesign/core/Table';
export { Collapsible } from '@astryxdesign/core/Collapsible';
export { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
export { CodeBlock } from '@astryxdesign/core/CodeBlock';
export { Theme } from '@astryxdesign/core/theme';
export { neutralTheme } from '@astryxdesign/theme-neutral/built';

function skin(Component, base) {
  return function Control({ className, ...props }) {
    return <Component {...props} className={[base, className].filter(Boolean).join(' ')} />;
  };
}

export const Button = skin(AstryxButton, 'ui-button');
export const IconButton = skin(AstryxIconButton, 'ui-icon-button');
export const TextInput = skin(AstryxTextInput, 'ui-input');
export const NumberInput = skin(AstryxNumberInput, 'ui-input');
export const TextArea = skin(AstryxTextArea, 'ui-input');
export const Selector = skin(AstryxSelector, 'ui-input');
export const Dialog = skin(AstryxDialog, 'ui-dialog');
export const Drawer = skin(AstryxDrawer, 'ui-drawer');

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
  const tone = color === 'secondary' ? 'secondary' : color === 'tertiary' ? 'tertiary' : undefined;
  return <Element className={['ui-text', className].filter(Boolean).join(' ')} data-tone={tone}
    data-type={type ?? (size === 'sm' ? 'body-sm' : undefined)} data-weight={weight} data-lines={maxLines} {...props} />;
}
export const Heading = ({ level = 2, ...props }) => <Text as={'h' + level} type="title" {...props} />;
export const Code = props => <Text as="code" type="mono" {...props} />;
export const Kbd = ({ keys }) => <Text as="kbd" type="mono">{keys.replace('plus', '+')}</Text>;
export const Badge = ({ label }) => <span className="ui-badge">{label}</span>;
export const Card = ({ className, padding, ...props }) => <VStack className={['ui-card', className].filter(Boolean).join(' ')} padding={padding} {...props} />;
export const Divider = () => <hr className="ui-divider astryx-divider" data-orientation="horizontal" />;
export const Center = ({ axis, minHeight, padding, ...props }) => <VStack className="ui-loading" align="center" justify="center" padding={padding} {...props} />;
