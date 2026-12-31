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
  AstryxDivider,
  AstryxHeading,
  AstryxHStack,
  AstryxText,
  AstryxTextInput,
  AstryxVStack,
  Avatar,
  Badge,
  Button,
  Card,
  Center,
  Code,
  ContextMenu,
  Divider,
  DropdownMenu,
  HStack,
  IconButton,
  InfoTip,
  Kbd,
  KbdCombo,
  Layout,
  LayoutContent,
  LayoutFooter,
  LayoutHeader,
  LayoutPanel,
  LibraryEmptyState,
  MiYooProvider,
  MoreMenu,
  OverlayPortal,
  Popover,
  SearchPillInput,
  Section,
  SideNav,
  SideNavCollapseButton,
  SideNavHeading,
  SideNavItem,
  SideNavSection,
  SizeProvider,
  StackItem,
  StatusDot,
  SurfaceCard,
  Switch,
  Tab,
  TabList,
  TabMenu,
  Text,
  TextInput,
  Toolbar,
  Tooltip,
  VStack,
  canvasTheme,
  redoKeys,
  undoKeys,
  useMiYooTheme,
} from './workspace-controls';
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
export { percent, pixel } from '@astryxdesign/core/Resizable/utils';
export { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
export { ChatSendButton } from '@astryxdesign/core/Chat';

export const NumberInput = /* @__PURE__ */ skin(AstryxNumberInput, 'ui-input', true);
export const TextArea = /* @__PURE__ */ skin(AstryxTextArea, 'ui-input', true);
export const Selector = /* @__PURE__ */ skin(AstryxSelector, 'ui-input', true);
export const Dialog = /* @__PURE__ */ skin(AstryxDialog, 'ui-dialog');
export const Drawer = /* @__PURE__ */ skin(AstryxDrawer, 'ui-drawer');
