// @ts-check
import { accessSync, constants, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withProjectParam } from './project-routing.mjs';
import { stringFitsLength } from './tools/common.mjs';
import { arrangeSectionTools, handleArrangeSectionTool } from './tools/arrange-section.mjs';
import { boardTools, handleBoardTool } from './tools/boards.mjs';
import { batchTools, handleBatchTool } from './tools/batch.mjs';
import { handleSurfaceCaptureTool, surfaceCaptureTools } from './tools/surface-capture-tool.mjs';
import { handleSurfaceDoctorTool, surfaceDoctorTools } from './tools/surface-doctor-tool.mjs';
import { linkTools, handleLinkTool } from './tools/links.mjs';
import { changeTools, handleChangeTool } from './tools/changes.mjs';
import { serviceTools, handleServiceTool } from './tools/services.mjs';
import { scenarioTools, handleScenarioTool } from './tools/scenarios.mjs';
import { feedbackTools, handleFeedbackTool } from './tools/feedback.mjs';
import { askUserTools, handleAskUserTool } from './tools/ask-user.mjs';
import { componentLibraryTools, handleComponentLibraryTool } from './tools/component-library.mjs';
import { figmaTools, handleFigmaTool } from './tools/figma.mjs';
import { handleRequirementBoardTool, requirementBoardTools } from './tools/requirement-board.mjs';
import { handleStatusTool, statusTools } from './tools/status.mjs';

/** @type {Map<string, { spec: import('./mcp-types.mjs').McpToolSpec, handle: (toolName: string, args: Record<string, any>, ctx: import('./mcp-types.mjs').McpToolContext) => Promise<any> }>} */
export const toolRegistry = new Map(/** @type {Array<[string, { spec: any, handle: any }]>} */ ([
  ...statusTools.map(spec => [spec.name, { spec, handle: handleStatusTool }]),
  ...boardTools.map(spec => [spec.name, { spec, handle: handleBoardTool }]),
  ...arrangeSectionTools.map(spec => [spec.name, { spec, handle: handleArrangeSectionTool }]),
  ...batchTools.map(spec => [spec.name, { spec, handle: handleBatchTool }]),
  ...surfaceCaptureTools.map(spec => [spec.name, { spec, handle: handleSurfaceCaptureTool }]),
  ...surfaceDoctorTools.map(spec => [spec.name, { spec, handle: handleSurfaceDoctorTool }]),
  ...linkTools.map(spec => [spec.name, { spec, handle: handleLinkTool }]),
  ...changeTools.map(spec => [spec.name, { spec, handle: handleChangeTool }]),
  ...serviceTools.map(spec => [spec.name, { spec, handle: handleServiceTool }]),
  ...scenarioTools.map(spec => [spec.name, { spec, handle: handleScenarioTool }]),
  ...feedbackTools.map(spec => [spec.name, { spec, handle: handleFeedbackTool }]),
  ...askUserTools.map(spec => [spec.name, { spec, handle: handleAskUserTool }]),
  ...requirementBoardTools.map(spec => [spec.name, { spec, handle: handleRequirementBoardTool }]),
  ...componentLibraryTools.map(spec => [spec.name, { spec, handle: handleComponentLibraryTool }]),
  ...figmaTools.map(spec => [spec.name, { spec, handle: handleFigmaTool }]),
]));

export const TOOL_ORDER = [
  'miyoo_guide',
  'miyoo_init_project',
  'miyoo_status',
  'miyoo_configure_service',
  'miyoo_manage_identity',
  'miyoo_upsert_mock',
  'miyoo_record_mock',
  'miyoo_get_state',
  'miyoo_upsert_board',
  'miyoo_plan_boards',
  'miyoo_arrange_section',
  'miyoo_upsert_link',
  'miyoo_batch_mutate',
  'miyoo_capture_surface',
  'miyoo_doctor',
  'miyoo_remove',
  'miyoo_set_presence',
  'miyoo_clear_presence',
  'miyoo_register_preview',
  'miyoo_unregister_preview',
  'miyoo_get_changes',
  'miyoo_ack_changes',
  'miyoo_report_changes',
  'miyoo_report_feedback',
  'miyoo_ask_user',
  'miyoo_get_requirement_board',
  'miyoo_upsert_requirement_board',
  'miyoo_upsert_metrics_snapshot',
  'miyoo_get_component_library',
  'miyoo_upsert_component_library',
  'miyoo_import_figma',
];

export const tools = TOOL_ORDER.map(toolName => {
  const entry = toolRegistry.get(toolName);
  if (!entry) throw new Error('未知注册工具：' + toolName);
  return withProjectParam(entry.spec);
});

export const prompts = [
  { name: 'init', description: '读取说明书并初始化当前项目的 MiYoo 画布骨架', arguments: [] },
  {
    name: 'add',
    description: '按指定功能或页面描述在画布上增量添加画板与连线',
    arguments: [{ name: 'feature', description: '需要添加的功能范围或页面描述', required: true }],
  },
];

export const SERVER_INSTRUCTIONS =
  '这是 MiYoo Canvas MCP 服务。操作画布前请先调用 miyoo_guide 阅读完整使用说明书；' +
  '初始化请调用 miyoo_init_project 仅创建骨架；查看项目结构优先调用 miyoo_get_state({ scope: "summary" })，再按需传 scope: "scene" + sceneId；新增多板多线优先使用 miyoo_batch_mutate 单事务原子写入，禁止一次铺满整个项目。' +
  '【严禁为画布展示修改业务代码（最高铁律）】画布仅用于无侵入展示、查看与验收走查真实业务界面：连接项目、把已有页面/弹窗/多状态摆上画布、配置/录制 Mock、多端采集与环境整备、整理组件库预览时，业务项目代码（src/、业务组件、路由、接口、鉴权、构建与依赖配置）100% 只读，严禁为上画布展示或运行模拟器修改哪怕 1 行业务代码（禁止询问能否修改业务文件，禁止往业务代码中添加画布专属 URL 参数后门、环境变量、判断分支或放宽鉴权/CORS）；若某状态或设备页面无法直达，直接走无侵入定格截图或如实返回阻塞原因。仅当用户明确下达新功能开发需求或提交画布修改单（changes）要求改业务时，才按业务需求修改业务代码。' +
  '【真实页面硬红线】必须优先读取并接入项目主应用既有真实路由、真实组件与真实接口数据源；新增页面须挂入主应用真实路由体系并复用项目真实服务/状态层，严禁另起独立静态假 .html 入口或手写假数据壳敷衍；已绑定 Web 服务的项目严禁用 kind: "image" 截图冒充真实页面；展示空态、异常态、加载态、审核态、不同身份态或同路由多弹窗遵循三层无侵入解法：① 接口驱动态走 miyoo_upsert_mock / miyoo_record_mock 代理层拦截；② 仅当原业务路由已原生支持 URL 参数/Hash 直达时传既有参数（严禁为上画布去改业务代码新增查询参数逻辑）；③ 纯前端内部态无法直达时采用无侵入辅助定格图或直接说明原因。' +
  '【零口令自动上墙】用户只需描述要做或要改的功能，无需专门提醒“摆到画布/重抓截图”。先调 miyoo_get_state 选定最匹配的顶层导航场景（含 0 画板空场景）作 parent，并严格区分两类场景：（A）【已有页面直上墙，严禁先摆空板】当目标页面在项目代码中已存在时，必须先完成本机服务落盘，再直接用 miyoo_batch_mutate 或 miyoo_upsert_board 一次性写入真实 source，严禁对已有页面先铺 building 空占位板，严禁在等确认期间先落空板；（B）【新写/大改多页代码才先规划占位】仅在从零编写或大改多页新代码、需要展示逐页编码进度时才先调 miyoo_plan_boards——（1）串行逐页做（干一点放一点）：先调 miyoo_plan_boards({ mode: "sequential", ... }) 一次摆好空画板（x-agent-status: "building"），然后每写完 1 页代码立刻自动同步点亮——Web 调 miyoo_upsert_board 填入真实 url 与 x-agent-status: "ready"；小程序自动调 miyoo_capture_surface({ mode: "miniapp", ... }) 挂接配置/活页与胶囊体检；iOS/Android/Harmony 原生 App 在编译跑起模拟器或真机后自动调 miyoo_capture_surface 抓最新高清截图与控件树点亮（光标自动接力下一块；复用已运行开发服的热更新，严禁全部页面写完最后才一起建板或最后才重启服务）；（2）并行一起做（先全摆好板再出）：动笔前先调 miyoo_plan_boards({ mode: "parallel", ... }) 一次摆好全部空画板，各自完工各自点亮。' +
  '【排版铁律】业务流程必须从真实上游入口页起排；miyoo_plan_boards 第一排（row: 0）固定定位核心主线流程从左往右排布；分支流程、弹窗/二级子页、异常/辅助状态页必须通过 branchOf 或 row: 1, 2... 往下分多行排布，禁止把所有页面无脑排成一长排。' +
  '新增画板优先省略 x/y 或使用 after/row/branchOf 语义定位；已有画板坐标由用户掌控（同父容器更新传入 x/y/after/row/branchOf 会被忽略），严禁直接编辑 canvas/layout.json 或先删再建已有画板。在共享 MCP 进程或多项目会话下，可在工具参数中传入目标项目目录的绝对路径 project 以避免连错项目。' +
  '【多端环境体检与业务零侵入红线】采集原生或小程序页面前，如不确定设备/依赖是否就绪，先调用 miyoo_doctor({ action: "diagnose" })：第 1 档零风险动作（自动寻路、拉起已安装模拟器 auto_prepare、采集完串行单端关闭释放内存 cleanup_resources）直接完成；第 2 档仅限补装本机白名单工具（须先拿 planHash 向用户说明内容并获同意后再传 confirm: true），全程严禁为上画布展示或运行模拟器修改任何业务项目代码与工程配置（无法直达时退回请用户手动打开目标页抓图或如实返回阻塞原因）；第 3 档系统权限、手机 USB 信任弹窗、VPN 或私有凭证直接按 manualGuides 用大白话引导用户完成，严禁伪造登录态或绕过鉴权。' +
  '【Figma 设计稿直导】收到用户的 Figma 设计稿链接要摆上画布时，直接调用 miyoo_import_figma（复用画布内置确定性 HTML 编译器与本机 Token，无需外部 Figma MCP，严禁自己手写 HTML 或截图冒充）。';

export function loadGuideText() {
  for (const rel of ['./guide.md', '../guide.md']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (/** @type {{ code?: unknown } | null} */ (error)?.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('缺少说明书文件 guide.md');
}

/** @param {Array<string | undefined>} candidates */
function resolveExistingPath(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      accessSync(candidate, constants.R_OK);
      return candidate;
    } catch { /* 尝试下一个路径。 */ }
  }
  return candidates.find(Boolean);
}

export function defaultServerScript() {
  return resolveExistingPath([
    fileURLToPath(new URL('./server/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/src/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/dist/server.mjs', import.meta.url)),
  ]);
}

export function defaultCanvasDist() {
  return resolveExistingPath([
    process.env.MIYOO_CANVAS_DIST,
    fileURLToPath(new URL('./canvas-dist/', import.meta.url)),
    fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
    fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
  ]);
}

/**
 * @param {string} promptName
 * @param {Record<string, any>} [args]
 */
export function renderPrompt(promptName, args = {}) {
  if (promptName === 'init') {
    return {
      description: '初始化 MiYoo 画布骨架并打开服务',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: '请先调用 miyoo_guide 获取完整说明书，再调用 miyoo_init_project 初始化当前项目骨架（若能读出本地开发服务地址请传入参数，推断失败则向用户确认端口），最后告知用户画布访问网址与下一步按需添加方式。',
        },
      }],
    };
  }
  if (promptName === 'add') {
    if (typeof args.feature === 'string' && !stringFitsLength(args.feature, 0, 2000)) {
      throw Object.assign(new Error('add prompt 参数 feature 超过 2000 字符上限'), { rpcCode: -32602 });
    }
    const feature = typeof args.feature === 'string' ? args.feature.trim() : '';
    if (!feature) {
      throw Object.assign(new Error('add prompt 缺少必填参数 feature'), { rpcCode: -32602 });
    }
    return {
      description: '按需求增量添加画板与连线',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `请先调用 miyoo_guide 与 miyoo_get_state 核对规则与已有顶层场景（含 0 画板空场景），再仅为以下功能或页面范围增量添加画板与连线（禁止铺满整个项目，并按目标端选对设备预设；严禁仅为了在画布上展示已有页面或弹窗而修改任何业务代码与工程配置；必须优先接入项目主应用既有真实路由、真实组件与真实接口数据源，新增页须挂入主应用真实路由并复用真实服务/状态层，严禁另起独立静态假 .html 入口或手写假数据壳，已绑定 Web 服务的项目严禁用 kind: "image" 截图冒充真实页面；同路由多弹窗/状态优先走 miyoo_upsert_mock / miyoo_record_mock，或仅在原业务路由已原生支持 URL 参数时传既有参数，纯前端内部态无法直达时走无侵入定格截图）。请区分场景：已有页面必须先完成本机服务落盘，再用 miyoo_batch_mutate 或 miyoo_upsert_board 一次性写入真实 source（严禁先摆 building 空占位板）；仅用户明确要求从零编写或大改多页新业务代码、展示逐页编码进度时，才先调 miyoo_plan_boards 一次摆好 building 空画板（从真实上游入口页起排，row: 0 排核心主线从左往右，分支/弹窗/二级子页/异常态用 branchOf 或 row: 1, 2... 往下分多行排布），再每写完 1 页立刻自动同步点亮：\n\n${feature}\n\n完成后调用 miyoo_get_state 自查并向用户汇报本次添加的画板与连线。`,
        },
      }],
    };
  }
  throw Object.assign(new Error('未知 prompt：' + promptName), { rpcCode: -32602 });
}
