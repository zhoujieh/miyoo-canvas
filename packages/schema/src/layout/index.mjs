/**
 * `@miyoo/schema/layout` — 前后端共享布局内核统一入口。
 *
 * 供前端画布（@miyoo/canvas）、MCP（@miyoo/mcp）与服务端（@miyoo/server）共同引用，
 * 零 Node/DOM/React 依赖，确保浏览器与 Node 端布局语义完全一致。
 */

export * from './constants.mjs';
export * from './devices.mjs';
export * from './section.mjs';
export * from './placement.mjs';
export * from './scene-model.mjs';
export * from './avoidance.mjs';
export * from './tidy.mjs';
export * from './scene-icons.mjs';
export * from './icon-names.mjs';
export * from './lucide-icon-names.mjs';
export * from './spatial-index.mjs';
