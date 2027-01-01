# 代理转发、安全网关与公网鉴权

> 所属总览：[`docs/architecture/架构与功能地图.md`](../架构与功能地图.md)

## 有什么
- 业务应用反向代理、HTML 注入（内桥脚本与安全区重写）及 CONNECT 隧道代理。
- 声明式零信任安全网关（跨源 / Host / SSRF / 沙箱拦截）、小程序沙箱与 Mock 网关。
- 公网评审台鉴权、会话签名与公网代理策略控制。

## 核心入口
- 代理与注入：`packages/server/src/domains/proxy-snapshot/proxy.mjs`、`packages/server/src/domains/proxy-snapshot/proxy-html-inject.mjs`、`packages/server/src/domains/proxy-snapshot/connect-proxy.mjs`
- 安全与沙箱：`packages/server/src/domains/security-public/security-gateway.mjs`、`packages/server/src/domains/surfaces/miniapp-sandbox.mjs`、`packages/server/src/domains/surfaces/mock-gateway.mjs`
- 鉴权策略：`packages/server/src/domains/security-public/public-auth.mjs`、`packages/server/src/domains/security-public/public-proxy-policy.mjs`、`packages/server/src/domains/proxy-snapshot/proxy-auth-state.mjs`

## 怎么验
- `node --test packages/server/test/proxy.test.mjs packages/server/test/proxy-bridge-cache.test.mjs`
- `node --test packages/server/test/miniapp-sandbox.test.mjs packages/server/test/miniapp-live-proxy.test.mjs packages/server/test/mock-gateway.test.mjs`

## 常见坑
- 跨源 / Host / SSRF 拦截规则必须统一收敛至 `packages/server/src/domains/security-public/security-gateway.mjs`，禁止分散硬编码放行。
- 新增 `MIYOO_*` 鉴权或公网环境变量须同步登记至 `scripts/check-docs.mjs`。
- 代理链路严禁透传私有 Cookie / Token 到未授信上游或公网响应。

## UI 验收卡
- 状态：待挂接（预留给 Jee 后续挂接 ≤ 30 行 UI 验收卡）。
