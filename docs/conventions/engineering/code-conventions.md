# 公共能力、依赖与代码约定

> 本文由根目录 [`AGENTS.md`](../../../AGENTS.md) 下沉，面向开发者与编码 Agent 按需查阅。可机检条目已接入 `npm run lint`（`scripts/check-code-rules.mjs` / `scripts/check-docs.mjs`）。

## 1. 公共能力与复用
- **先搜再写**：新增常量表、正则、校验、请求辅助前，先全仓搜索是否已有同类实现；已有则复用，不得手写平行副本。同一段逻辑出现第 2 处时评估抽取，出现第 3 处必须抽取。**抽取必须不改变现有行为**，并先补齐能证明行为一致的单测。
- **公共能力放哪层**：零 Node/DOM 依赖、且被 ≥ 2 个包使用的常量、校验与算法，下沉到 `@miyoo/schema`；仅 `scripts/` 内共用的放 `scripts/` 内共享模块；仅前端共用的放 `packages/canvas/src/` 对应领域目录。
- **单一来源**：以下内容只允许一份实现——敏感键与凭据脱敏词表、服务 ID 保留字与格式、禁止的代理/身份头名单、页面令牌读取与注入（前端统一经 `packages/canvas/src/canvas/project-path.mjs` 的 `readPageToken` / `withPageTokenHeaders`，不再各自读 `meta` 标签拼头）。

## 2. 跨包依赖边界（已由 `npm run check:code-rules` 硬控）
- `@miyoo/schema` 不得依赖其他内部包（尤其不得反向 import `packages/canvas` / `server` / `mcp` / `plugin`）。
- 新代码禁止用 `../<其他包>/src/...` 深链引用他包源码，须经该包 `package.json` 的 `exports` 并在使用方声明依赖；存量违例登记在 `scripts/code-rules-baseline.json`，只降不增。
- 新增 Workspace 包或内部依赖须同步声明。

## 3. 错误处理与日志
- 空 `catch {}` 必须判断预期错误码（如 `ENOENT`）或注释降级原因。
- 持久化、校验、鉴权路径禁止静默吞错。
- 服务端 `console.error` 统一带 `[miyoo-<模块>]` 前缀，且消息经脱敏后输出。

## 4. 新增事项登记清单
- 新增 `MIYOO_*` 环境变量须同步 `scripts/check-docs.mjs` 的已登记清单与文档。
- 新增或修改 `schema/*.schema.json` 须确认构建产物与插件运行时清单同步。
- 升级 `lucide-react` 须同步 `packages/schema/src/layout/lucide-icon-names.mjs` 白名单。
- 涉及画布 UI 组件与主题修改时，遵循 [`docs/conventions/canvas/DESIGN.md`](../canvas/DESIGN.md)。

## 5. 开发与预览约定
- 日常开发预览（`47632`）与交互验收统一使用维护者本机在 `~/.miyoo-dev` 登记的真实项目画布（仅存本机，不入仓）。
- 主仓 `examples/demo-shop/` 仅作极简自包含测试夹具使用，不再向独立演示仓补充演示画板。
- 发版、版本号同步与变更日志登记统一遵循 [`docs/release/发版流程.md`](../../release/发版流程.md)。
- 评审分级：纯 UI/样式/文案/文档脚本 0 轮免审；常规功能与画布状态逻辑 1 轮常规审；公网安全鉴权、代理转发、持久化与并发写、MCP 协议、多项目隔离 5 类红线走高阶审。定点修已知 P1（`≤ 4` 文件 + 精准回归单测）免机械复审。
