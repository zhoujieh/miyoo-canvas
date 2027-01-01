# 公网评审模式（`public-review`）部署与同步指南

本文档说明如何将 MiYoo Canvas 部署为只读 / 受控评论的公网评审实例，并通过 `scripts/publish.mjs` 与 `scripts/pull-feedback.mjs` 完成本机与云端的无冲突双向同步。

> **安全提示**：本文档全部使用占位符（如 `canvas.example.com`、`<YOUR_SERVER_IP>`、`<YOUR_SECRET>`）。部署前请替换为你的实际域名、路径与高熵随机 Token，严禁将真实凭据提交到代码仓。

## 1. 架构概览与能力裁剪

公网模式（`MIYOO_SERVER_MODE=public-review`）下，后端仅绑定本机回环地址 `127.0.0.1`，通过 Caddy 终结 HTTPS 并转发单层通配符域名：

- 主域：`https://canvas.example.com/<slug>/`
- 画板代理域：`https://<board-label>.canvas.example.com`（单层子域，只需一张 `*.canvas.example.com` 证书）

后端通过 `/<slug>/api/canvas` 下发 `runtime.capabilities`、`runtime.serverMode` 与 `runtime.viewerAuthorId`，前端自动裁剪 UI 与交互：

| 模式 | `capabilities` | 权限说明 |
| --- | --- | --- |
| 本机默认 (`local`) | 全部 7 项（`capabilities` 缺失时默认回退全量） | 完整编辑、Agent 协作、修改单、场景管理 |
| 公网只读 (`Viewer`) | `["canvas:view"]` | 仅浏览画板与查看已有标注，隐藏编辑/标注/Agent/修改单/场景管理入口 |
| 公网评论 (`Commenter`) | `["canvas:view", "annotation:write"]` | 可新增/回复标注（`Enter` 降级为纯保存评论，不直发 Agent）；仅当 `x-reviewer-id` 匹配 `runtime.viewerAuthorId` 时可编辑/删除本人评论；无解决/验证按钮 |

公网模式对画板快照的外链抓取口径：`POST /<slug>/api/snapshot-image`（图片）与 `POST /<slug>/api/snapshot-asset`（外链 CSS / 字体，`kind: css|font`）共用同一套 SSRF 防护与同源 + 页面令牌鉴权，且**不带任何访客凭据**；两者仅对已通过公网鉴权的访客开放（`auth: view`，Viewer 亦可用），按单 IP 限流（图片 180 次/分、资源 240 次/分），且公网模式**不启用服务端内存缓存**，避免跨访客共享抓取结果。

## 2. 环境变量说明

| 变量 | 示例值 | 说明 |
| --- | --- | --- |
| `MIYOO_SERVER_MODE` | `public-review` | 开启公网评审模式；未设置时保持本机 `local` 模式（`47631`/`47632`） |
| `MIYOO_BASE_DOMAIN` | `canvas.example.com` | 公网根域名，用于生成画板单层子域与 CORS/Origin 校验 |
| `MIYOO_PUBLIC_PROTOCOL` | `https` | 对外暴露协议，建议生产环境固定 `https` |
| `MIYOO_PUBLIC_PORT` | `8443` | 可选对外暴露端口（`1–65535` 整数），非默认端口部署时使用（CLI `--public-port` 优先） |
| `MIYOO_BIND_HOST` | `127.0.0.1` | 服务监听地址，仅允许本机反代访问，避免裸露公网端口 |
| `MIYOO_PORT` | `47631` | 服务端监听端口 |
| `MIYOO_HOME` | `/srv/miyoo/home` | 服务端运行时目录（含 `review-media/` MP4 附件目录） |
| `MIYOO_CLOUD_CONFIG` | `/srv/miyoo/config/cloud-config.json` | 项目 Token、密钥、配额与上游映射配置文件路径 |
| `MIYOO_SESSION_SECRET` | `<YOUR_SESSION_SECRET>` | 可选环境变量兜底，未在 `cloud-config.json` 配置 `sessionSecret` 时生效（公网模式缺失或过短将直接拒绝启动） |
| `MIYOO_SYNC_TOKEN` | `<YOUR_SYNC_TOKEN>` | 可选环境变量兜底，供 `scripts/publish.mjs` 走服务端 CAS 同步端点鉴权 |
| `MIYOO_PUBLIC_ADMIN_TOKEN` | `<YOUR_ADMIN_TOKEN>` | 可选管理员口令（默认关闭）；仅在 `public-review` 模式显式配置时启用 `/`、`/admin` 轻量管理台与 `/api/admin/*` 接口 |
| `MIYOO_SNAPSHOT_CONCURRENCY` | `4` | 可选服务端快照渲染并发上限（合法正整数夹紧至 `1–8`，默认 `4`） |
| `MIYOO_SNAPSHOT_TTL_MS` | `1800000` | 可选服务端快照内存缓存 TTL 毫秒数（合法正整数夹紧至 `10000–86400000`，默认 30 分钟） |

## 3. 单层通配符 DNS 与证书（DNS-01）

1. 在 DNS 服务商处添加两条解析记录指向 `<YOUR_SERVER_IP>`：
   - `A` 记录：`canvas.example.com` -> `<YOUR_SERVER_IP>`
   - `A` 记录：`*.canvas.example.com` -> `<YOUR_SERVER_IP>`
2. 因为通配符证书需要 DNS-01 校验，请使用带对应 DNS 插件的 Caddy 构建（按服务商文档配置 API Token 环境变量，**不要**写入仓库）。
3. 复制模板文件 [`templates/Caddyfile.example`](templates/Caddyfile.example) 到 `/etc/caddy/Caddyfile`，替换域名与 DNS 插件配置后启动 Caddy。

## 4. 服务端配置与 systemd 部署

> **环境与风控红线**：公网评审台**严禁绑定生产真实环境**，必须绑定测试/预发环境；请将评审机出口 IP 或专属标识头（如 `upstreams.<service>.headers` 中的 `X-Staging-Bypass-Token`）加入预发 WAF 白名单；预配测试号须在测试环境关闭「单端登录互踢」，避免多访客复用种子会话时互相顶号。

1. 复制 [`templates/cloud-config.example.json`](templates/cloud-config.example.json) 到 `/srv/miyoo/config/cloud-config.json`，并严格将权限设为 `0600`（`chmod 600`；若引用了 `credentialsFile`，该文件同样须为 `0600`/`0400` 且禁止软链，否则服务端启动时直接 fail-fast 拒绝启动）：
   - `sessionSecret`：**必填**，用于 HMAC 签发项目级评审会话 Cookie 与匿名归属 Cookie（至少 16 位高熵随机串，缺失或仍为占位符时服务端启动即 fail-fast 报错）。可使用 `openssl rand -hex 32` 生成。
   - `syncToken`：独立的发布同步令牌（支持顶层全局或单项目覆盖，严禁与 `viewToken`/`reviewToken` 相同），仅用于 `scripts/publish.mjs` 调用 `GET/PUT /<slug>/api/sync/annotations` 执行持锁 CAS 写入。可使用 `openssl rand -hex 32` 生成。
   - `maxMediaBytes`：公网模式单文件 MP4 上传上限（字节），默认 `52428800`（50 MiB），支持顶层与单项目覆盖；同时保留单项目 500 MiB 媒体总配额。
   - `trustProxy`：可选布尔值（默认 `true`，适配本机 Caddy 七层反代按最右端 `X-Forwarded-For` 限流）；**严禁在 `trustProxy: true` 下使用裸四层 TCP 隧道（如 `frp`/L4 转发）直连服务端**，非受信七层反代场景必须显式设为 `false` 以忽略 `X-Forwarded-For` 并按底层 socket `remoteAddress` 限流。
   - `viewToken`：只读访问令牌（`<REPLACE_WITH_VIEW_TOKEN>`）
   - `reviewToken`：允许评论/回复令牌（`<REPLACE_WITH_REVIEW_TOKEN>`）
   - `credentialsFile` / `projects.<slug>.identities`：预配测试号种子凭据仅保存在受控配置文件或外部机密文件中（绝不写入 `canvas.json` 或参与 `publish.mjs` 同步），结构为 `{ cookies, headers }`。所有字符串值均支持 `"$ENV:VAR_NAME"` 从进程环境变量（如 systemd `EnvironmentFile`）读取，缺失或为空串时启动直接报错退出。
   - `upstreams.<service>`：支持 `remote`（代码默认 `"writePolicy": "block"`，支持 `block` / `allow-auth` / `allow-all` 三档；配置示例显式设为 `"writePolicy": "allow-all"` 以放行被代理业务页面的登录、表单与接口写操作）与 `static`（托管纯前端构建产物，`spaFallback: true`）：
     - `credentialMode`：凭据策略，代码默认 `"none"`（仅适用静态页或公开免登页）。
       - `"scenario-only"`：已预配测试号的服务使用；强制走按访客内存隔离的 Cookie Jar，丢弃浏览器业务 Cookie/Authorization，默认拦截全部上游 `Set-Cookie` 不下发浏览器（包含 WebSocket 101 握手）；页面密码框聚焦时轻提示「已预配测试号，请勿输入真实密码」。
       - `"visitor-login"`：确需访客各自登录独立测试号时显式开启（不可与 `defaultIdentity` 混用）；上游 `Set-Cookie` 强制剥离 `Domain` 改为子域 Host-only + `Secure`；代理页顶部常驻轻提示条「公网评审代理中，请勿输入真实密码」。
       - `"none"`：不注入预配测试号；密码框聚焦时同样轻提示「公网评审代理中，请勿输入真实密码」。
     - `defaultIdentity`：可选，指定服务级默认预配身份 ID（与画板级 `data.identity` 配合生效，均按访客隔离 Jar 独立存储）。
     - `viewerWritePolicy`：可选，`viewer` 只读角色的上游写门控（`"inherit"` | `"block"` | `"allow-auth"`，默认 `"inherit"` 跟随 `writePolicy`）。设为 `"block"` 时，`viewer` 可正常 `GET` 渲染场景页，但非安全写请求与 WebSocket Upgrade 返回 `403`。
     - `denyWritePaths`：可选，追加禁写路径模式。`scenario-only` 模式下默认内置拦截登出、登录、改密、注销与解绑等破坏测试号生命周期的接口（返回 `403 SCENARIO_AUTH_PROTECTED`），无视角色生效。
     - `exposeCookieNames`：可选，双提交 CSRF 白名单（如 `["XSRF-TOKEN"]`，默认 `[]`）。命中白名单且非内部 `miyoo_*` 的 Cookie 会剥离 `Domain` 转为当前代理子域 Host-only + `Secure` 下发浏览器供前端读取，主认证会话 Cookie 仍仅留服务端 Jar。
     - `loginPath` / `loggedInCookie`：可选，服务级快捷登录弹窗入口配置。`loginPath` 须为 `/` 开头的站内相对路径（严禁协议头、`//`、反斜杠、空白与控制字符）；`loggedInCookie` 须为合法 Cookie 名且严禁 `miyoo_*` / `__host-miyoo_*` / `__secure-miyoo_*` 保留前缀。前端仅接收 `loginPath` 与 `hasLoggedInCookieCheck` 布尔标志，绝不回传 Cookie 名或值；`scenario-only` 服务强制不开放登录入口。
     - `headers`：可选，上游固定受信请求头（支持 `"$ENV:VAR_NAME"`），例如向预发 WAF 传递固定标识头以豁免同出口 IP 频控；黑名单头（`host`/`cookie`/`set-cookie`/`connection`/`upgrade`/`proxy-*` 等）启动时会被拦截。
2. 复制 [`templates/miyoo-server.service.example`](templates/miyoo-server.service.example) 到 `/etc/systemd/system/miyoo-server.service`，替换 `<YOUR_SERVER_USER>` 与实际路径。
3. 确认配置文件权限并启动服务：
   ```sh
   chmod 600 /srv/miyoo/config/cloud-config.json
   sudo systemctl daemon-reload
   sudo systemctl enable --now miyoo-server
   sudo systemctl status miyoo-server
   ```

### 4.1 无公网 80/443 时的真域名 HTTPS 本地验收（SSH 端口转发）

在正式放开公网 80/443 前，可通过 SSH 端口转发 + 本机 `/etc/hosts` 映射完成真域名 HTTPS 全链路体验：

1. 在本机 `/etc/hosts` 临时添加主域与待测单层子域映射（验收完删除）：
   ```text
   127.0.0.1 canvas.example.com
   127.0.0.1 p--<service-hash>.canvas.example.com
   127.0.0.1 b--<board-hash>.canvas.example.com
   ```
2. 通过 SSH 将远端 Caddy `443` 端口转发到本机（如遇权限限制可先转发至本机 `8443` 并在浏览器访问 `https://canvas.example.com:8443/<slug>/`）：
   ```sh
   sudo ssh -N -L 443:127.0.0.1:443 deploy@<YOUR_SERVER_IP>
   ```
3. 浏览器打开 `https://canvas.example.com/<slug>/`，验证口令登录、代理子域隔离 Jar、WebSocket 连接与防钓鱼轻提示；验收结束后关闭 SSH 隧道并清理 `/etc/hosts` 临时条目。

## 5. 本机与云端无冲突同步（`publish` / `pull-feedback`）

### 5.1 拉取云端评论与视频附件（`scripts/pull-feedback.mjs`）

在推送更新前，先拉取云端评审增量：

```sh
node scripts/pull-feedback.mjs \
  --project /path/to/local/demo-project \
  --remote deploy@<YOUR_SERVER_IP>:/srv/miyoo/projects/demo-project \
  --home ~/.miyoo \
  --remote-home /srv/miyoo/home \
  --remote-desc-dir /srv/miyoo/projects/demo-project/canvas
```

同步行为：

- **跨机 MP4 媒体重映射**：将远端 `<remoteScope>` 下的 MP4 自动复制到本机 `projectScope(localDescDir, localProfileDir)` 目录（同哈希跳过，避免跨机绝对路径哈希失配导致视频 404）。
- **结构化幂等并集合并**：按 `annotation.id` 与 `reply.id` 合并，保留本机未推标注以及已有标注的 `status` / `x-verified`；远端新增标注与追评完整并入，重复执行幂等。
- **原子落盘与水位记录**：通过 `@miyoo/schema` `store.mjs` 持锁原子更新 `annotations.json`，同步指纹写入 `MIYOO_HOME/sync-state/`（不污染项目仓库）。
- 可先加 `--dry-run` 预览。

### 5.2 发布白名单文件到云端（`scripts/publish.mjs`）

```sh
MIYOO_SYNC_TOKEN="<YOUR_SYNC_TOKEN>" node scripts/publish.mjs \
  --project /path/to/local/demo-project \
  --target deploy@<YOUR_SERVER_IP>:/srv/miyoo/projects/demo-project \
  --sync-url https://canvas.example.com/demo-project \
  --dist /path/to/local/demo-project/dist \
  --target-dist deploy@<YOUR_SERVER_IP>:/srv/miyoo/upstreams/demo-project/dist
```

同步行为：

- **服务端持锁 CAS 写入与推前防冲刷守卫**：配置 `--sync-url` 与 `syncToken` 后，`annotations.json` 通过服务端 `GET/PUT /<slug>/api/sync/annotations` 持 `store.mjs` 文件锁校验 `If-Match` ETag（CAS）写入；推送期间若有访客并发新增评论或未拉取增量/删评墓碑，服务端返回 `409 Conflict` 硬拒绝覆盖并提示先执行 `pull-feedback.mjs`（应急覆盖才显式传入 `--force-overwrite-remote`）。
- **墓碑删除联动清理云端附件**：本机删除评论/回复会写入轻量墓碑（`x-deleted-annotations` / `x-deleted-replies`），推送到云端后不仅防止已删评论复活，服务端还会联动安全删除不再被引用的云端 MP4 附件文件。
- **严格白名单**：仅同步 `canvas.json`、`layout.json`、`annotations.json`、`assets/`、`mocks/`、`thumbnails/`、`snapshots/` 及可选静态构建目录，**严禁推送** `profile.json`、`overrides.json`、`changes.json`、`agent-sessions.json` 等本机状态文件。
- 可先加 `--dry-run` 预览待同步文件清单（仍会执行推前防冲刷校验）。

## 6. 每日备份启用与恢复演练

本节提供服务器**本地**每日自动备份方案（仅打包到 `/srv/miyoo/backups` 并保留最近 7 天，不包含异地或对象存储配置）：

- 备份范围：`/srv/miyoo/projects/*/canvas`（含 `annotations.json` 等画布与标注数据）以及 `/srv/miyoo/home/review-media/`（服务端运行时评论媒体附件目录）。
- 保留策略：自动清理超过 7 天的历史 `.tar.gz` 备份包。

### 6.1 启用 `systemd` 每日备份定时器

1. 安装备份脚本并准备本地备份目录：
   ```sh
   sudo install -m 0755 docs/deploy/templates/miyoo-backup.sh.example /usr/local/bin/miyoo-backup.sh
   sudo mkdir -p /srv/miyoo/backups
   sudo chown <YOUR_SERVER_USER>:<YOUR_SERVER_USER> /srv/miyoo/backups
   ```
2. 复制 [`templates/miyoo-backup.service.example`](templates/miyoo-backup.service.example) 与 [`templates/miyoo-backup.timer.example`](templates/miyoo-backup.timer.example) 到 `/etc/systemd/system/miyoo-backup.service` 与 `/etc/systemd/system/miyoo-backup.timer`，将 `<YOUR_SERVER_USER>` 替换为实际运行用户。
3. 启用定时器并手动执行一次首备验证：
   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now miyoo-backup.timer
   sudo systemctl list-timers miyoo-backup.timer
   sudo systemctl start miyoo-backup.service
   ls -lh /srv/miyoo/backups
   ```

### 6.2 备份校验与恢复演练

演练恢复时**务必先在隔离临时目录检验**，确认备份包完整后再决定是否停服覆盖线上数据：

1. **只读校验压缩包完整性与目录结构**：
   ```sh
   BACKUP_FILE="/srv/miyoo/backups/miyoo-backup-<YYYYMMDD-HHMMSS>.tar.gz"
   gzip -t "$BACKUP_FILE"
   tar -tzf "$BACKUP_FILE" | head -n 30
   ```
2. **在隔离临时目录解压并核对关键文件（不触碰线上目录）**：
   ```sh
   RESTORE_TEST_DIR=$(mktemp -d)
   tar -xzf "$BACKUP_FILE" -C "$RESTORE_TEST_DIR"
   node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' \
     "$RESTORE_TEST_DIR/projects/<slug>/canvas/annotations.json"
   ls -lh "$RESTORE_TEST_DIR/home/review-media"
   rm -rf "$RESTORE_TEST_DIR"
   ```
3. **停服后精确恢复（防止并发写入覆盖）**：
   ```sh
   # 1) 停止服务端并先为当前线上数据留存一份应急快照
   sudo systemctl stop miyoo-server
   sudo tar -czf "/srv/miyoo/backups/pre-restore-$(date +%Y%m%d-%H%M%S).tar.gz" \
     -C /srv/miyoo projects home/review-media

   # 2) 解压到隔离目录后按项目/目录精确拷回（避免误删其他项目）
   RESTORE_STAGE_DIR=$(mktemp -d)
   tar -xzf "$BACKUP_FILE" -C "$RESTORE_STAGE_DIR"
   sudo cp -a "$RESTORE_STAGE_DIR/projects/<slug>/canvas/." /srv/miyoo/projects/<slug>/canvas/
   sudo cp -a "$RESTORE_STAGE_DIR/home/review-media/." /srv/miyoo/home/review-media/
   rm -rf "$RESTORE_STAGE_DIR"

   # 3) 恢复属主权限并重启服务
   sudo chown -R <YOUR_SERVER_USER>:<YOUR_SERVER_USER> /srv/miyoo/projects /srv/miyoo/home/review-media
   sudo systemctl start miyoo-server
   sudo systemctl status miyoo-server
   ```

