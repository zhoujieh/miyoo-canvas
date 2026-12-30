import { defineCheck } from 'orca/testing';

const baseServer = {
  ok: true,
  port: 47631,
  origin: 'http://miyoo.localhost:47631',
  version: '0.16.2',
  pid: 48210,
  slug: 'demo-shop',
  projectDir: '/tmp/miyoo-demo-project',
  projectName: '演示商城画布',
  boardCount: 24,
  pendingChangesCount: 3,
  services: [
    { id: 'web', name: 'web', label: 'Web 开发服', proxy: true, status: 'proxied', origin: null, proxyOrigin: 'http://127.0.0.1:5173' },
    { id: 'api', name: 'api', label: '后端接口', proxy: false, status: 'direct', origin: 'http://127.0.0.1:8080', proxyOrigin: null },
  ],
  diagnostics: {
    count: 0,
    summary: null,
    items: [],
  },
  projects: [
    {
      slug: 'demo-shop',
      title: '演示商城画布',
      projectDir: '/tmp/miyoo-demo-project',
      boardCount: 24,
      loaded: true,
      url: '/demo-shop/',
    },
    {
      slug: 'admin-portal',
      title: '运营后台原型',
      projectDir: '/tmp/miyoo-admin-portal',
      boardCount: 12,
      loaded: false,
      url: '/admin-portal/',
    },
  ],
};

const baseChangelog = {
  current: {
    version: '0.16.2',
    date: '2026-12-28',
    features: ['重设计 Orca 右侧插件侧边栏为无折叠卡片式布局'],
    fixes: ['优化服务运行态指标与多项目切换体验'],
    upgradeTips: [],
  },
  history: [
    {
      version: '0.16.1',
      date: '2026-12-20',
      features: ['支持需求看板 Markdown 概览'],
      fixes: ['修复精简发布包冷启动无示例的问题'],
      upgradeTips: [],
    },
    {
      version: '0.16.0',
      date: '2026-12-12',
      features: ['新增多端采集环境体检'],
      fixes: ['优化插件热重载与错误提示文案'],
      upgradeTips: [],
    },
  ],
  remote: null,
};

const baseEnvReport = {
  ok: true,
  checkedAt: 1700000000000,
  projectName: 'demo-shop',
  surfaces: {
    web: { relevant: true, status: 'ready', badge: '已就绪', summary: '本地浏览器与代理链路就绪' },
    miniapp: { relevant: true, status: 'manual_required', badge: '需人工协助', summary: '未检测到微信开发者工具 CLI' },
    ios: { relevant: true, status: 'auto_fixable', badge: '可自动拉起', summary: '已检测到可用模拟器，采集时可自动拉起' },
    android: { relevant: false, status: 'manual_required', badge: '需人工协助', summary: '未检测到 adb 调试工具' },
    harmony: { relevant: false, status: 'manual_required', badge: '需人工协助', summary: '未检测到鸿蒙 hdc 调试工具' },
  },
  manualGuides: [
    {
      id: 'miniapp-devtools-setup',
      surface: 'miniapp',
      title: '小程序开发者工具服务端口与登录授权',
      why: '微信开发者工具需要用户亲自扫码登录并开启本地服务端口',
      steps: ['打开微信开发者工具并扫码登录', '在安全设置中开启服务端口'],
    },
  ],
  redLines: ['绝不静默修改业务项目代码或工程配置'],
};

const baseRemote = {
  checking: false,
  checkedAt: 1700000000000,
  latestVersion: '0.16.2',
  latestTag: 'v0.16.2',
  notes: '',
  releaseUrl: null,
  source: 'github-release',
  hasUpdate: false,
  error: null,
};

export default defineCheck({
  normal: {
    requests: {
      'miyoo.checkEnvironment': baseEnvReport,
      'miyoo.openProject': { ok: true, origin: baseServer.origin, url: 'http://miyoo.localhost:47631/admin-portal/', slug: 'admin-portal', target: 'orca' },
      'miyoo.restartServer': { ok: true, state: { currentVersion: '0.16.2', pluginKey: 'zhoujieh.miyoo-canvas', isDev: false, server: baseServer, remote: baseRemote, updating: false, receipt: null, changelog: baseChangelog } },
      'miyoo.getState': {
        currentVersion: '0.16.2',
        pluginKey: 'zhoujieh.miyoo-canvas',
        isDev: false,
        server: baseServer,
        remote: baseRemote,
        updating: false,
        receipt: null,
        changelog: baseChangelog,
      },
    },
  },
  idle: {
    requests: {
      'miyoo.checkEnvironment': baseEnvReport,
      'miyoo.getState': {
        currentVersion: '0.16.2',
        pluginKey: 'zhoujieh.miyoo-canvas',
        isDev: false,
        server: {
          ok: false,
          port: 47631,
          origin: 'http://miyoo.localhost:47631',
          version: null,
          pid: null,
          slug: null,
          projectDir: null,
          projectName: null,
          boardCount: null,
          pendingChangesCount: null,
          services: [],
          diagnostics: { count: 0, summary: null, items: [] },
          projects: [],
        },
        remote: baseRemote,
        updating: false,
        receipt: null,
        changelog: baseChangelog,
      },
    },
  },
  updateAvailable: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.16.2',
        pluginKey: 'zhoujieh.miyoo-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          ...baseRemote,
          latestVersion: '0.16.3',
          latestTag: 'v0.16.3',
          notes: '### 新增功能\n- 侧边栏随行控制台与多项目快速切换\n### 优化与修复\n- 修复精简发布包冷启动无示例导致服务无法启动的问题',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-canvas/releases/tag/v0.16.3',
          hasUpdate: true,
        },
        updating: false,
        receipt: null,
        changelog: {
          ...baseChangelog,
          remote: {
            features: ['侧边栏随行控制台与多项目快速切换'],
            fixes: ['修复精简发布包冷启动无示例导致服务无法启动的问题'],
            upgradeTips: [],
          },
        },
      },
    },
  },
  approvalRequired: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.16.2',
        pluginKey: 'zhoujieh.miyoo-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          ...baseRemote,
          latestVersion: '0.16.3',
          latestTag: 'v0.16.3',
          notes: '- 新增状态面板与一键更新',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-canvas/releases/tag/v0.16.3',
          hasUpdate: true,
        },
        updating: false,
        receipt: {
          ok: false,
          status: 'approval_required',
          code: 'approval_required',
          message: '新版本增加了面板贡献项，需要批准后完成更新',
          approval: {
            fingerprint: 'ap1-example-fingerprint',
            command: 'orca plugin update zhoujieh.miyoo-canvas --approve ap1-example-fingerprint',
            capabilities: ['workspace:read'],
          },
        },
        changelog: baseChangelog,
      },
    },
  },
  openError: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.16.2',
        pluginKey: 'zhoujieh.miyoo-canvas',
        isDev: false,
        server: {
          ...baseServer,
          ok: false,
          version: null,
          pid: null,
          slug: null,
          projectDir: null,
          projectName: null,
          boardCount: null,
          pendingChangesCount: null,
          services: [],
          diagnostics: { count: 1, summary: '未检测到运行中的画布服务', items: [{ level: 'warning', code: 'OFFLINE', path: '/', message: '未检测到运行中的画布服务' }] },
          projects: [],
        },
        remote: baseRemote,
        updating: false,
        receipt: null,
        changelog: baseChangelog,
      },
      'miyoo.openOrcaTab': {
        ok: false,
        error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例',
      },
      'miyoo.openSystem': {
        ok: false,
        error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例',
      },
      'miyoo.restartServer': {
        ok: false,
        error: '重启本地画布服务失败：未找到可用的画布项目或内置启动示例',
      },
    },
  },
});
