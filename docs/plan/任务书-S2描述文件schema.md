# 任务书：S2 描述文件 schema v0 实现与验证（执行者：Codex）

**选用**：codex / gpt-6.2-sol / xhigh / schema 是后面所有阶段的地基，一次做错代价大（ID、引用、并发写入、未知字段保留都要一次做对）；任务有取舍与自行发现规格缺口的部分。

## 目标与原因

`docs/plan/schema-v0.md` 是 Claude 写的 schema v0 草案。本任务：**把它实现成可校验的 JSON Schema + 引用完整性检查 + 带修订号的原子读写库，并用手写样例与真实场景 A 的转换去验证草案是否站得住**，把规格缺口与修改建议写出来，供我修订定稿。

## 范围与环境

- 分支：从当前分支切出 `s2-schema`（`git switch -c s2-schema`），在当前工作区干活，不推送。
- 新增目录（正式代码，不是探针）：
  - `packages/schema/`：`package.json`（`name: "@miyoo/schema"`，`private: true`，ESM，Node ≥ 22.13）、`schema/*.schema.json`（`profile`、`canvas`、`layout`、`annotations`，Draft 2020-12）、`src/`（`validate.mjs` 结构校验加引用完整性；`store.mjs` 带修订号的读写；`index.mjs` 导出）、`test/`（`node:test`）、`README.md`（用法与错误码表）。
  - `examples/schema-v0/`：手写样例项目（见任务二）与 `invalid/` 反例集。**不要把示例放进会撑大安装包的位置之外的地方**（`examples/` 本身是约定位置，保持小，总计 ≤ 200 KB）。
- 依赖：**只允许** `ajv`（8.20.0，MIT，已核对）；若还需要别的，先停下用 `ask` 问我。`npm install` 在 `packages/schema/` 内进行，提交 `package.json` 与 `package-lock.json`，`node_modules/` 已被忽略；汇报里附 `npm ls --prod --all` 与每个依赖的许可证（非 MIT/Apache-2.0/ISC/BSD 的单列）。不要新增根目录 `package.json`（工作区结构留给 P2）。
- 不许碰：`docs/plan/`（规格由我维护，你发现的问题写进汇总）、`CLAUDE.md`、`AGENTS.md`、`probes/`、`main`、本仓以外的目录（临时目录与下述真实场景只读来源除外）。
- 约束：仓库内不得出现旧项目的名称、路径、内网域名、线上域名；协议、MCP 名、命令统一 `miyoo` 前缀；示例用中性内容（如「示例商城」），不得用真实场景里的命名与文案。

## 任务一：实现

1. **JSON Schema**：严格按 `schema-v0.md` §2～§5。必填字段只设草案中标“是”的；**未知字段一律允许**（`additionalProperties` 不设 false，但已知字段的类型/格式必须校验）；`id` 的正则、`kind`/`status`/`mode` 枚举、设备预设（字符串预设名或 `{w,h}`）、`source` 三种 `kind` 用 `oneOf`/判别字段，`schema` 字段取值 `miyoo/0`（遇 `miyoo/` 其他主版本给出明确错误码而不是泛泛的结构错误）。
2. **引用完整性**（`validate.mjs`，不靠 JSON Schema）：规格 §7 全部检查；输出稳定的错误码（如 `ID_DUPLICATE`、`REF_DANGLING`、`LINK_ENDPOINT_NOT_SCENE`、`SERVICE_UNREGISTERED`、`SCHEMA_MAJOR_UNSUPPORTED`…），每条 `{ level: 'error'|'warning', path, code, message }`；内容里悬空引用为 error，布局与标注里的悬空键为 warning。再加两条**安全检查**：`source.kind: image` 的 `src`、`codeRoot`、`code[].path` 不得含 `..` 路径穿越或绝对路径越出基目录（用规范化后的比较）；场景 URL 的来源未在 `profile.services` 登记时给 warning（`SERVICE_UNREGISTERED`），并提供 `policy` 选项把它升为 error。
3. **`store.mjs`**：`read(file)` 返回 `{ data, rev, raw }`；`write(file, data, { expectedRev })`：在文件锁（用独立 `.lock` 文件的独占创建，带过期回收）内比较修订号，一致则 `rev + 1`，**先写同目录临时文件再 `rename`**；不一致抛带当前 `rev` 与差异摘要的冲突错误，**不覆盖**。保证：**读入后原样写回时，未知字段与已知字段的原有键序都保留**（`JSON.parse`/`stringify` 的往返即可，但测试要证明含未知字段和嵌套未知字段的文件往返后逐字节只有 `rev` 变化）。再提供 `patch(file, mutator, { expectedRev })` 帮 Agent 做最小改动。
4. **测试**（`node --test`）：每条错误码至少一个反例；并发冲突（两个写者同基线）、原子性（模拟写入中途崩溃不留下半截文件）、锁过期回收、往返不丢字段、更高主版本拒绝写入。全部在 `npm test` 里跑通。

## 任务二：手写样例（验证「手写」是否顺手）

在 `examples/schema-v0/` 手写一个**小而真实的功能**的描述文件：一个「示例商城」的「下单」流程，含：2 个分组（一个 `flow`、一个 `state`）、**其中一个分组下有 `pages` 层，另一个分组场景直接挂在分组下**（验证「用到哪层写哪层」）、至少 8 个场景（覆盖 `url`/`image`/`placeholder` 三种来源、两种设备预设加一个自定义 `{w,h}`、`status` 各取值、`context.host` 非 `browser`、一个 `embed.mode: sandboxed`）、至少 4 条连线（四类 `kind` 各一条，含元素锚点与归一化 `point` 锚点各一）、`profile.json`（两个服务，其中一个 `proxy: false`）、`layout.json`（部分节点有坐标，部分留空让画布自动摆放，一个分组折叠）、`annotations.json`（2 条）。`invalid/` 放 6～10 个小反例（每个只错一处，与测试里的错误码对应）。**手写时记录你卡住或觉得别扭的地方**——这是本任务最有价值的产出之一。

## 任务三：真实场景 A 转换验证（私有）

读取真实场景 A 的原型配置（路径在你的派发说明末尾的私有补充里，只读），**在临时目录** `$TMPDIR/miyoo-s2/` 写一个转换脚本，把它转成 schema v0 的 `canvas.json` + `layout.json`（布局可用简单分组排布），再用你的校验器跑一遍：

- 全部 69 板、2 条连线、6 个分组是否都能表达？哪些字段无处安放（逐项列出，不含真实命名）？
- 校验器报了什么？是数据问题还是规格问题？
- 转换脚本与转换结果**不进仓库**；仓库里只放通用库代码与中性样例。汇总里可写字段名（如「源数据有设备预设字段」这样的泛称），不得出现真实命名、路径、域名。

## 验收标准

- `cd packages/schema && npm ci && npm test` 全绿；`node packages/schema/src/cli.mjs <项目目录>`（请顺手提供一个很薄的命令行，输出校验结果列表，退出码 0/1）对 `examples/schema-v0/` 通过、对 `invalid/` 逐个报出预期错误码。
- 仓库内对私有补充里出现过的名称、路径、域名做一次全文检索，结果应为空；无 `node_modules`、无真实数据。
- 汇总文件 `packages/schema/.summary-s2.md`（加入 `.gitignore`，不提交）：结论先行；规格缺口与歧义清单（每条给出修改建议与理由）；手写样例的别扭点；真实场景映射结果与无处安放的字段；对规格 §9 五个未决问题各自的建议；依赖与许可证；测试覆盖概览；每条结论标「实测」或「推测」。
- 提交到分支 `s2-schema`，标题简短中文，末尾加 `Co-Authored-By: <你的模型名> <noreply@anthropic.com>`。
- 完成后用 `worker_done` 汇报；遇到需要我判断的规格取舍用 `ask`（例如发现草案自相矛盾）。
- 结束前清理：删除 `$TMPDIR/miyoo-s2/` 中的真实数据与转换结果，只保留不含真实命名的统计数字。
