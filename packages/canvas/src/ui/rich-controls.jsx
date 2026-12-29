// @ts-check
/**
 * 非首屏重型组件导出（富文本 Markdown、代码块、大表格、Chat 会话、折叠与元数据列表）。
 * 从 `controls.jsx` 拆出以避免首屏入口同步打包重型 `@astryxdesign/core` 模块。
 */
export { Markdown } from '@astryxdesign/core/Markdown';
/** @public */
export {
  ChatComposer,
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
/** @public */
export { AppShell } from '@astryxdesign/core/AppShell';
/** @public */
export { Table } from '@astryxdesign/core/Table';
/** @public */
export { Collapsible } from '@astryxdesign/core/Collapsible';
/** @public */
export { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
/** @public */
export { CodeBlock } from '@astryxdesign/core/CodeBlock';
