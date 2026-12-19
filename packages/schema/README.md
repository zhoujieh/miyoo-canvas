# @miyoo/schema

描述文件 `miyoo/0` 草案 2 的 JSON Schema、项目校验器与原子读写库。使用 Node.js 22.13 或更高版本。

## 校验项目

```sh
cd packages/schema
npm ci
npm test
cd ../..
node packages/schema/src/cli.mjs packages/server/test/fixtures/schema-v0
node packages/schema/src/cli.mjs packages/server/test/fixtures/schema-v0/canvas --profile packages/server/test/fixtures/schema-v0/local
```

`canvas/` 是描述目录。示例里的 `local/` 演示可信本机目录的内容，包含 `profile.json`、`overrides.json` 和供代码引用的示例文件。部署时把本机配置保存在独立的本机目录。CLI 接受直接的描述目录，也接受含 `canvas/` 的项目目录。`--profile` 需要显式指定可信目录。CLI 输出 JSON 诊断列表，有 error 时退出 1，其余退出 0。示例预期报告直连、孤立标注，以及未指定本机配置或服务直连的相应提示。

`validate(project, options)` 接受 `profile`、`canvas`、`layout`、`annotations`、`overrides`，字段值可为对象或原始 JSON 字符串。传原始字符串才能检查重复键。默认 `origin: 'repo'`，会拒绝随描述文件传入的本机配置。只有调用方确认 profile 和覆盖层来自可信本机目录后，才传 `origin: 'local'`。非回环来源还需可信调用方显式传 `allowNonLoopback: true`。纯来源及其别名按 WHATWG URL 的 `origin` 比较。

路径校验使用 `descDir` 和 `profileDir`。CLI 传入 Node.js 的 `realpath`。直接调用时可传同步或异步的 `realpath`，以检查符号链接解析后的路径。缺失文件给 warning。实际提供文件的服务应在打开资源时执行同样的边界检查。

`validateDocument(name, input)` 单独检查一份文件的结构与重复键。`effectiveEnum(field, value)` 返回已知枚举值或兼容回退值。`context.host` 接受用户自定义宿主 ID。内置宿主为 `browser`（缺省）、`app-android` 和 `app-ios`，其他 ID 交给可信运行时适配。

`applyOverrides(canvas, overrides)` 接收已校验的数据，返回应用本机覆盖后的视图。它整体替换 `source`，按字段覆盖 `status`、`theme`、`device`，并按顶层键合并 `context`。

## 读写

```js
import { mergePatchLayout, patch, read, write } from '@miyoo/schema';

await write(canvasFile, { schema: 'miyoo/0', title: '示例商城' }, { expectedEtag: null });
const { etag } = await read(canvasFile);
await patch(canvasFile, draft => {
  draft.title = '下单流程';
}, { expectedEtag: etag });
await mergePatchLayout(layoutFile, {
  'confirm-order': { x: 20, y: 40 },
  'old-order': null,
});
```

`read`、`write`、`patch` 和 `mergePatchLayout` 返回 `{ data, etag, raw }`。`expectedEtag: null` 仅用于创建文件。`patch` 可就地编辑克隆对象或返回完整替换对象。原样写回保留整个原始文件。现有文件的局部编辑保留未改字段的字节，新增值及新文件采用两空格缩进，新文件以换行结尾。`mergePatchLayout` 在文件锁内读取最新布局，对 `nodes` 执行 RFC 7396 合并，`null` 删除键。

每份文件独立加锁，写入同目录临时文件后原子重命名。锁超过 5 秒且持有进程已退出时才回收。存储层检查 JSON、版本与并发令牌，业务调用方使用校验器检查结构和跨文件引用。绕过锁的编辑会通过字节摘要检查被发现，最后一次读盘检查与重命名之间仍有操作系统调用窗口。

## 诊断

| 级别 | 代码 | 含义 |
| --- | --- | --- |
| error | `STRUCTURE_INVALID` | JSON 或字段类型、格式不合法 |
| error | `DUPLICATE_KEY` | 同一 JSON 对象有重复键 |
| error | `SCHEMA_MAJOR_UNSUPPORTED` | 主版本需要升级，同版本存储工具无法改写 |
| error | `FILE_READ_ERROR` | CLI 无法读取要求的文件或目录 |
| error | `PROFILE_IN_REPO` | 本机配置出现在描述目录或来自不可信输入 |
| error | `ID_DUPLICATE` | 内容 ID 或服务 ID 重复 |
| error | `REF_DANGLING` | 内容引用目标缺失或类型不符 |
| error | `PARENT_INVALID` | 父节点类型不允许 |
| error | `LINK_ENDPOINT_NOT_SCENE` | 存在的连线端点属于其他类型 |
| error | `VARIANT_SELF_REFERENCE` | 场景将自己声明为变体 |
| error | `SOURCE_BOTH_FORMS` | 同时写入服务路径和绝对 URL |
| error | `PATH_ESCAPES_BASE` | 路径为绝对文件路径或越出基目录 |
| error | `PATH_CHECK_FAILED` | 文件系统错误阻止实际路径验证 |
| error | `ORIGIN_NOT_PURE` | 服务来源或别名含非来源部分或未规范化 |
| error | `ORIGIN_NOT_LOOPBACK` | 非回环来源缺少显式本机许可 |
| error | `OVERRIDE_KEY_NOT_ALLOWED` | 覆盖项含白名单之外的字段 |
| warning | `PATH_MISSING` | 文件尚未存在或无法解析到文件 |
| warning | `CODEROOT_RELATIVE_ESCAPE` | 相对代码根含上级路径 |
| warning | `SERVICE_UNREGISTERED` | 可信 profile 未登记指定服务，回退到占位 |
| warning | `SOURCE_DIRECT_URL` | 绝对 URL 使用无桥直连 |
| warning | `SOURCE_URL_MATCHES_SERVICE` | 绝对 URL 与已登记来源匹配，宜改用服务路径 |
| warning | `DIRECT_LOSES_LAX_COOKIES` | 跨站直连可能丢失 SameSite=Lax Cookie |
| warning | `LAYOUT_KEY_DANGLING` | 布局键或聚焦引用无法定位节点 |
| warning | `ANNOTATION_SCENE_MISSING` | 标注保留为孤立标注 |
| warning | `OVERRIDE_SCENE_MISSING` | 覆盖项找不到匹配的场景 |
| warning | `ENUM_UNKNOWN` | 枚举取值保留，消费方使用兼容回退 |
| error | `CREDENTIAL_IN_REPO` | 项目仓库文件包含 Cookie、Token、Authorization 等敏感凭据 |
| error | `HEADER_INVALID` | 本机身份 Cookie 或请求头格式非法 |
| warning | `IDENTITY_UNREGISTERED` | 画板引用的场景身份未登记 |
| warning | `IDENTITY_REQUIRES_PROXY` | 场景身份隔离需要代理，直连画板不生效 |
| warning | `IDENTITY_MULTIPLE_DEFAULT` | 多个场景身份同时标记为默认 |
| warning | `MOCK_REQUIRES_PROXY` | 接口模拟在代理层生效，直连画板不触发模拟 |
| warning | `APP_HOST_WITHOUT_BRIDGE` | App 宿主上下文在直连或无桥模式下无法注入容器桥 |
| warning | `DEVICE_PRESET_UNKNOWN` | 设备预设未登记 |
| info | `UNKNOWN_FIELD` | 保留未知字段，扩展建议使用 `x-` |
| info | `LOCAL_PROFILE_MISSING` | 缺少可信 profile，跳过本机登记检查 |

存储拒绝写入时抛 `StoreError`。除共用的版本、重复键和结构错误外，还有 `ETAG_CONFLICT`、`LOCK_TIMEOUT`、`FILE_MISSING`。`ETAG_CONFLICT` 附带 `expectedEtag`、`currentEtag` 与 `diff.changedKeys`。没有待写快照或当前 JSON 无法解析时，变动键摘要为 `null`。
