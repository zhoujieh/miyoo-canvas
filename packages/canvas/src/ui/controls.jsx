// @ts-check
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@zhoujieh/miyoo-design/themes/canvas.css';
import '@zhoujieh/miyoo-design/workbench.css';
import { TextArea as AstryxTextArea } from '@astryxdesign/core/TextArea';
import { NumberInput as AstryxNumberInput } from '@astryxdesign/core/NumberInput';
import { Selector as AstryxSelector } from '@astryxdesign/core/Selector';
import { Dialog as AstryxDialog } from '@astryxdesign/core/Dialog';
import { Drawer as AstryxDrawer } from '@astryxdesign/core/Drawer';
import { skin } from './workspace-controls';

export {
  Badge,
  Button,
  Card,
  Center,
  DropdownMenu,
  HStack,
  IconButton,
  KbdCombo,
  LibraryEmptyState,
  MiYooProvider,
  OverlayPortal,
  Popover,
  SearchInput,
  SearchPillInput,
  StackItem,
  StatusDot,
  Switch,
  Tab,
  TabList,
  Text,
  TextInput,
  Tooltip,
  VStack,
  canvasTheme,
  redoKeys,
  undoKeys,
} from './workspace-controls';
/** @public */
export { ContextMenu, SideNavItem } from './workspace-controls';
export { Selector as AstryxSelector, useCombobox } from '@astryxdesign/core/Selector';
/** @public */
export { AvatarGroup, AvatarGroupOverflow } from '@astryxdesign/core/AvatarGroup';
export { Token } from '@astryxdesign/core/Token';
export { ClickableCard } from '@astryxdesign/core/ClickableCard';
/** @public */
export { AlertDialog } from '@astryxdesign/core/AlertDialog';
/** @public */
export { DialogHeader } from '@astryxdesign/core/Dialog';
export { Field as FormField } from '@astryxdesign/core/Field';
export { FormLayout } from '@astryxdesign/core/FormLayout';
export { Slider } from '@astryxdesign/core/Slider';
/** @public */
export { ResizeHandle, useResizable } from '@astryxdesign/core/Resizable';
export { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
export { ChatSendButton } from '@astryxdesign/core/Chat';

export const NumberInput = /* @__PURE__ */ skin(AstryxNumberInput, 'ui-input', true);
export const TextArea = /* @__PURE__ */ skin(AstryxTextArea, 'ui-input', true);
export const Selector = /* @__PURE__ */ skin(AstryxSelector, 'ui-input', true);
export const Dialog = /* @__PURE__ */ skin(AstryxDialog, 'ui-dialog');
export const Drawer = /* @__PURE__ */ skin(AstryxDrawer, 'ui-drawer');
