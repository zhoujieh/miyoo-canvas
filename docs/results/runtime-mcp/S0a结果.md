# S0-a 空插件探针结果

日期：2026-12-08　环境：macOS arm64、Orca 1.4.297、系统 Node 24.19.0；探针标签 v0.0.1 / v0.0.2 / v0.0.3（私有仓 `zhoujieh/miyoo-ux-canvas`）。
标记：**【实测】** 本机亲手跑出结果；**【推测】** 未直接验证，据文档或旁证；**【未测】** 做不了，写明原因。
探针代码：`orca-plugin.json`、`worker/main.mjs`、`server/probe-server.mjs`、`mcp/mcp-stdio.mjs`、`lib/common.mjs`，全部纯 Node 内置模块，无依赖。探针运行日志在 `~/.miyoo/runtime/probe.log`。

## 结论一览

| 方案要回答的问题 | 结论 |
| --- | --- |
| 最小插件能否校验、从私有仓安装并运行 | **能**。批准是 CLI 指纹制，不是弹框。 |
| 安装包范围 | **整个仓库树（除 `.git`）都会装**；`.gitattributes export-ignore` 无效；限额内但 `docs/`、`examples/` 会进安装包。 |
| worker 被停时服务与端口 | 进程内服务随 worker 一起死、端口立刻释放；独立进程服务存活（被 launchd 接管）；服务自带空闲退出实测有效；worker 在线时心跳会把退出的服务拉回来（实测，≤60 秒）。 |
| MCP 两种方式 | Claude（聊天与终端两种形态）、Codex：**url 型与 stdio 型都可见可调用**。Antigravity：Orca **不投递**，手写 `agy mcp add` 后 **url、stdio 都可调用**（补测实测）。Gemini：本机**未安装，未测**。**决定：stdio 为主。** |
| Orca 内置浏览器 / 系统浏览器 | 两种都从 worker 里可行；内置浏览器必须用 `workspaceId` 选择器，`active` 在 worker 里不可用。 |
| Agent 启动 PATH 是否含 node | 含（`/usr/local/bin/node`），Claude 与 Codex 两处实测；但 worker 自己的 node 不是系统 node。 |

## 1. 清单、校验、安装、批准

- 【实测】`orca plugin validate` 报错能直接指引：状态栏项 `id` 必须 kebab-case（`miyoo.status` 被拒，改 `miyoo-status`）。清单字段以 validate 为准，不凭记忆。最小清单：`manifestVersion: 2`、`execution: "trusted-worker"`、`id`、`name`、`version`、`engines.orca`、`main`、`capabilities`、`contributes.{commands,statusBarItems,mcpServers}`。`engines.orca` 取 `>=1.4.276`（mcpServers 的起始版本）。
- 【实测】`orca plugin inspect` 给出授权清单与内容哈希，`needsApproval: true`（trusted-worker）。
- 【实测】从私有仓安装：`orca plugin install zhoujieh/miyoo-ux-canvas@v0.0.1`。Orca 用主机 git 凭据克隆，私有仓可装，无需额外配置。
- 【实测】**批准流程**：不带 `--approve` 时命令以退出码 3 返回 `approval_required`，**此时不写入任何东西**，并打印：授权内容（"以你的账号权限在独立 Node 进程运行代码"、各 capability、贡献的命令/状态栏项/MCP 服务）、来源仓库与提交号、发布者提示（"不是 Orca 官方，只在信任发布者时安装"）、指纹 `ap1-…`（绑定插件+版本+文件+权限）。再用 `--approve <指纹>` 重跑才会安装。没有图形弹框。
- 【实测】安装位置：`~/Library/Application Support/orca/plugins/<publisher.id>/<contentHash>/`，旁有 `current`（指向当前哈希）与 `.install-provenance/`。**更新后旧版本目录保留**。
- 【实测】`orca plugin update`（以及再次 `install` 新标签）在**权限不变**时不再要批准，直接换版本，worker 自动以新代码起来。新增权限会要新指纹（文档说明，【未测】）。
- 【实测】安装包体积（限额 2000 文件 / 50 MiB）：

  | 标签 | 文件数 | 字节 |
  | --- | --- | --- |
  | v0.0.1 | 8 | 30,769 |
  | v0.0.2 | 13 | 31,738 |
  | v0.0.3 | 15 | 32,102 |

- 【实测】**安装包范围规则**：仓库树全量检出，仅 `.git` 不装。`.gitattributes` 里的 `export-ignore`（含 `docs/**` 与单文件）**未生效**；`docs/plan/`、`examples/`、点目录（`.hidden/`）、`.gitattributes`、`.gitignore` 全部装入。`probes/subdir-demo/` 作为普通子目录一起装入，没有被当成独立插件。
- 【实测】直接用 `…/tree/v0.0.3/probes/subdir-demo` 页面 URL 安装子目录：**失败**（`plugin_not_found`，把整段当成了引用名）。`orca plugin release-entry` 对子目录插件能算出 `sourcePath: probes/subdir-demo`，说明子目录安装**通过目录（catalog）条目的 `source.path`** 支持；【未测】`catalog add` 后真装（需要用户批准加目录）。
- 【推测】要把 `docs/`、`examples/` 挡在安装包外，最直接的办法是**发布分支**：只把插件运行所需文件（清单、`dist/`、README）放进一个单独分支/提交，在其上打 `vX.Y.Z` 标签；或自建 catalog 用 `source.path` 指子目录。S0-b 之后、第一次发布前选定。

## 2. worker 生命周期与内置 HTTP 服务

探针同时跑两个服务做对照：**进程内服务**（在 worker 里，端口 47632，不带空闲退出）和**独立进程服务**（worker 派生，端口 47631，带单实例锁、127.0.0.1、空闲退出 5 分钟）。

- 【实测】worker 运行环境：Orca 的 `Orca Helper`（Electron 45.6.1）以 `ELECTRON_RUN_AS_NODE=1` 当 Node 用，Node 版本 **24.23.0（不是系统的 24.19.0）**，`process.execPath` 指向 Orca Helper，工作目录 `/Applications/Orca.app/Contents/MacOS`。环境变量仅 `ELECTRON_RUN_AS_NODE, GIT_TERMINAL_PROMPT, HOME, LOGNAME, ORCA_USER_DATA_PATH, PATH, SSH_AUTH_SOCK, TMPDIR, USER, __CF_USER_TEXT_ENCODING`。
  - 因此**不能用 `process.execPath` 派生子进程当 Node**（那是 Orca Helper）。探针按 PATH 找系统 `node`（`/usr/local/bin/node`）成功。若找不到，只能 `execPath + ELECTRON_RUN_AS_NODE=1` 兜底。
  - 派生时要主动去掉继承来的 `ELECTRON_RUN_AS_NODE`（v0.0.1 漏了，独立服务继承了它；v0.0.2 已修）。
- 【实测】worker 的 PATH 含 `/usr/local/bin`，所以能直接调 `orca`（`/usr/local/bin/orca`）。
- 【实测】状态栏项由 worker 经 `statusBar.update` 更新；文档称有状态栏项的 worker 在插件启用期间**常驻不被空闲停止**，本机观察 4 分钟内（16:33–16:37）未被停，心跳持续。自然空闲停止**【未测】**（不可能在带状态栏项时触发）。
- 【实测】用 `orca plugin restart` 模拟"worker 被停"：先调 `deactivate()`，再进程 `exit 0`（无信号日志）；状态变 `idle` 且**没有自动重新拉起**，直到下次命令/事件，或 `update`（update 后自动 `running`）。
  - 进程内服务（47632）随 worker 退出，端口立即释放。
  - 独立服务（47631）**存活**，父进程变 1（launchd）。
  - 进程内服务的锁文件残留（stale），下次启动靠 pid 存活检查接管，实测接管成功。
- 【实测】独立服务空闲退出：静默 5 分钟后自行退出（16:52:26 `idle 300000ms → exit`），端口释放、锁文件清除。期间 worker 是停止状态，**没人复活它**——于是 url 型 MCP 此时会连不上。v0.0.2 起 worker 在心跳（60 秒）里复活服务，【实测】：独立服务 17:04:31 空闲退出，worker 心跳 17:05:29 重新拉起（间隔 <60 秒）。前提是 worker 在线；worker 被停（如 `restart`）后仍无人复活。
- 【实测】探针缺陷（已改进）：`/status` 自身刷新了空闲计时，导致外部监控让服务永不空闲退出。v0.0.2 起 `/status` 不计活动。
- 【实测】**更新后遗症**：v0.0.2→v0.0.3 更新后新 worker 发现 47631 已有服务就沿用，所以**运行的仍是 v0.0.2 目录里的旧服务代码**。正式版需要版本握手（`/status` 带版本，不一致则让旧服务退出再启）。
- 【实测】单实例锁与固定端口：同一 `MIYOO_HOME` 下第二个实例退出码 4（锁被占）；换 `MIYOO_HOME`（无锁）但端口被占，退出码 3（`EADDRINUSE`），不乱跳端口。服务只接受 `Host: 127.0.0.1:<端口>` / `localhost:<端口>`，其他 Host 返回 403（防 DNS 重绑定，实测）。

## 3. MCP

Orca 经 `contributes.mcpServers` 把两个服务（`miyoo-probe-url` = `http://127.0.0.1:47631/mcp`；`miyoo-probe-stdio` = `sh -c` 运行时落盘脚本）列在 `orca mcp list` 里：`transport` 分别是 `http` 与 `command`，`enabledForNewWorkspaces: true`，`agentsOff: []`，带 `pluginKey`。**在已存在的工作区里新启动的 Agent 也拿到了它们**（`enabledWorkspaceCount` 仍显示 0）。Orca 自己还作为客户端（`clientInfo=Orca`）对 url 服务做过一次 initialize。

**Orca 的投递方式（各 Agent 不同）**
- Claude（终端形态）：`--mcp-config=<临时 json>`，内容 `{type:"http",url}` / `{type:"stdio",command,args}`。【实测】
- Codex：命令行 `-c mcp_servers.<名>.url='…'` / `.command` / `.args`。【实测】
- Antigravity：启动命令**没有任何 MCP 参数**；`agy mcp list` 返回 "No MCP servers configured"。**Orca 不投递**。【实测】
- Gemini：**本机未安装**（`orca agent installed` 与 PATH 里都没有）。【未测】

**逐个 Agent**

| Agent | url 型 | stdio 型（运行时落盘 + `sh -c`） | 依据 |
| --- | --- | --- | --- |
| Claude | 可见、可调用 | 可见、可调用 | 【实测】三种形态都通：①无头 `claude -p`（用 Orca 生成的同一份 `--mcp-config`）；②**Orca 聊天形态**（`agent-sdk`，即当前会话，Orca 把两个 MCP 注入会话，工具列表里出现并调用成功）；③**Orca 终端形态**（用户接受「绕过权限」确认后，两个 `probe_info` 都返回，服务端日志有 `claude-code (cli)` 的 initialize 与 tools/call）。注意：聊天形态下 stdio 服务晚于 url 服务连上，需 ToolSearch 之后才出现，首轮可能看不到。 |
| Codex | 可见、可调用 | 可见、可调用 | 【实测】Orca 终端形态，无任何确认框；服务端日志里 `codex-mcp-client 0.174.0` 对两个服务都 initialize + `tools/call`。 |
| Antigravity | Orca 不投递；**手写后可调用** | Orca 不投递；**手写后可调用** | 【实测】Orca 启动命令没有任何 MCP 参数；Antigravity 自己的启动日志说明原因：`Not reloading plugin MCP servers: … You are not logged into Antigravity`，即它的插件式 MCP 加载依赖登录，与 Orca 无关。退路【实测】有效：`agy mcp add -t http miyoo-probe-url http://127.0.0.1:47631/mcp` 与 `agy mcp add miyoo-probe-stdio -- sh -c '…'`（写 Antigravity 全局配置），之后 `antigravity-client v1.0.0` 对两个服务都 initialize + `tools/call`，stdio 的 `sh -c` 里 PATH 含 node。测完已用 `agy mcp remove` 还原用户配置。首次启动需要用户接受主题与服务条款，我没有代点（由用户自己完成）。 |
| Gemini | **【未测】** | **【未测】** | 本机没有。【推测】与 Antigravity 同类，需手写配置（Gemini CLI 的 `settings.json` 里 `mcpServers`，或其 `gemini mcp add`）。 |

**PATH 与 node**
- 【实测】stdio 启动命令里先记录再 `exec node`：Claude（`claude -p` 的子进程）与 Codex（Orca 终端里）启动时 PATH 都含 `/usr/local/bin/node`，`command -v node` 都解析到它，启动成功。stdio 子进程的 cwd 是当前工作区目录（Claude/Codex 各自实测），不是插件目录——印证"没有插件目录变量/cwd"，所以才要运行时落盘。
- 【实测】`sh -c` 里能用 `$HOME` 与 `${MIYOO_HOME:-$HOME/.miyoo}` 展开，运行时落盘路径稳定。
- 注意：本机装了 nvm/volta/asdf 等多个 Node，PATH 很"丰富"，结论只对本机成立。【推测】干净机器上 GUI 启动的 Orca PATH 可能不含 node；worker 内可用 `findNode()` 探测后把绝对路径落进脚本，或 `sh -c` 里用 `command -v node || /usr/local/bin/node || /opt/homebrew/bin/node` 兜底。

**url 型 vs stdio 型对比（给 S0 选型）**
- url 型：配置最简、不依赖 PATH 里有 node；但**要求服务在 Agent 起来时和会话期间一直活着**。服务空闲退出、worker 被停后无人复活（见 §2），此时对应 MCP 连不上。【未测】服务不在时 Claude/Codex 的具体报错与是否自动重连。
- stdio 型：每个 Agent 自带一个子进程，与服务生命周期无关；依赖 node 在 PATH 与运行时落盘文件存在。
- **决定（用户 2026-12-08）：stdio 型为主**。画布 MCP 只做读写描述文件（方案 §2），不需要常驻服务；避免"服务空闲退出 → MCP 失联"。url 型仅作"服务在线时"的补充，不依赖。

## 4. 打开方式

- 【实测】Orca 内置浏览器：`orca tab create --url http://127.0.0.1:47631/ --worktree <选择器> --json` 成功，标签页加载 `127.0.0.1` 页面（标题 "MiYoo probe detached"，`loaded: true`），默认在后台打开，需 `--focus` 才显示。
- 【实测】**从 worker 里可以调 `orca`**（PATH 里有 `/usr/local/bin/orca`，也能连上 Orca 运行时）。但 `--worktree active` 在 worker 里**不可用**（`selector_not_found: No Orca workspace contains the current directory: /Applications/Orca.app/Contents/MacOS`，active 按 cwd 找）。解决：先 `host.call('workspace.readContext')`（需 capability `workspace:read`）取 `workspaceId`（形如 `identity:wt2:local:…`），再 `--worktree <workspaceId>`，v0.0.2 起实测成功。没有活动工作区时的行为【未测】。
- 【实测】worker 里 `child_process` 执行 `open http://127.0.0.1:47631/`，退出码 0。浏览器端是否渲染**【未测】**（无法从命令行确认）。`shell.openExternal` 文档上**只给面板和自定义编辑器**，worker 里没有，且需要用户手势；面板里没有测（面板网络关闭，也加载不了 127.0.0.1）。所以 worker 打开系统浏览器的路径是 `open`（macOS）/`xdg-open`/`start`。
- 命令入口：命令面板命令与状态栏项（按下运行 `command`）。命令返回字符串，Orca 原样显示。【未测】点击状态栏项（只能用户手点）；探针用进程内服务的 `/act/*` 本地端点触发同一批动作来自测。**这些 `/act/*` 端点只是探针用，正式版不要保留。**

## 5. Orca 插件文档与命令（备查）

- 文档：Orca 自带，`orca skills get orca-plugin-authoring` 与 `--reference references/{manifest,host-api,recipes,cli,workflow}.md`，与本机 1.4.297 版本一致。官方仓库示例在 github.com/stablyai/orca 的 `examples/plugins/`（`hello-orca` 为 worker 例子）。【推测】此仓库地址取自自带文档。
- 常用：`orca plugin validate|inspect|install|update|uninstall|list|logs|restart`、`orca mcp list`、`orca tab create|list|close`、`orca agent launch|installed`、`orca terminal read --screen|send|close`。`plugin dev load/watch` 也可用，本次未用（需要另一次批准）。
- 清单字段细节：`mcpServers` 只有 `name`/`url`/`command`/`args`/`env`；无插件目录变量；`skills` 等为保留空数组；`statusBarItems.id` 必须 kebab-case；`worker` 入口须 `export default function activate(orca)`；一个插件最多 2000 文件 / 50 MiB。

## 对方案 v5 的修订建议

1. §7 "安装包范围控制"：`.gitattributes` 方案作废，改为**发布分支（只含运行产物）**或 catalog `source.path`；S1 之前选定。
2. §7 "node 路径"：worker 的 `process.execPath` 是 Orca Helper，不能当 node 派生子进程；要么按 PATH 找 `node`，要么 `ELECTRON_RUN_AS_NODE`。
3. §7 "服务进程"：加**版本握手**（更新后旧服务仍占端口）；独立服务派生时清掉 `ELECTRON_RUN_AS_NODE`；`/status` 之类的观测端点不算活动。
4. §7 "MCP 启动"：Claude、Codex 两种都通；倾向 stdio 为主，原因见 §3。Antigravity 需要手写配置（`agy mcp add`），Gemini 待装后补测。
5. Orca 内置浏览器打开：worker 必须用 `workspace.readContext` 的 `workspaceId`，需要 `workspace:read` capability（批准时会列出）。

## 本次探针的副作用（供清理）

- 已安装插件：`zhoujieh.miyoo-ux-canvas` 0.0.3（卸载：`orca plugin uninstall zhoujieh.miyoo-ux-canvas`）。
- 本机文件：`~/.miyoo/runtime/`（`probe.log`、`mcp-launch.log`、`mcp-stdio.mjs`、锁文件）。
- 进程/端口：47632（worker 内）与 47631（独立，空闲 5 分钟自退）；卸载插件不一定立即停掉后者。
- 已关闭本次开的 Agent 终端与浏览器标签；Claude 的「绕过权限」确认、Antigravity 的主题/服务条款同意都由用户自己完成，我没有代点。
- 仓库：`s0-probe` 分支与 `v0.0.1`、`v0.0.2`、`v0.0.3` 三个标签已推送到 origin；`main` 未动。
