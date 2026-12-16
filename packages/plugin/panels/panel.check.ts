import { defineCheck } from 'orca/testing';

const baseServer = {
  ok: true,
  port: 47631,
  origin: 'http://miyoo.localhost:47631',
  version: '0.3.2',
  projectDir: '/tmp/miyoo-demo-project',
  projectName: 'demo-shop',
  projects: [{ slug: 'demo-shop', projectDir: '/tmp/miyoo-demo-project' }],
};

const baseChangelog = {
  current: {
    version: '0.3.2',
    date: '2026-12-16',
    features: ['恢复按 V 键直接进入或切换元素编辑模式'],
    fixes: ['修复画板评论气泡确认弹窗无法点击的问题', '优化左下角多 Agent 头像叠放与工作态外圈展示'],
    upgradeTips: [],
  },
  history: [
    {
      version: '0.3.1',
      date: '2026-12-16',
      features: ['将 Orca 插件入口迁入 packages/plugin 并支持精简发布分支'],
      fixes: ['统一 packages/server 与 packages/mcp 源码目录'],
      upgradeTips: [],
    },
  ],
  remote: null,
};

export default defineCheck({
  normal: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.3.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.3.2',
          latestTag: 'v0.3.2',
          notes: '',
          releaseUrl: null,
          source: 'github-release',
          hasUpdate: false,
          error: null,
        },
        updating: false,
        receipt: null,
        changelog: baseChangelog,
      },
    },
  },
  updateAvailable: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.3.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.3.3',
          latestTag: 'v0.3.3',
          notes: '### 新增功能\n- 侧边栏原生组件重构与更新日志分类展示\n### 优化与修复\n- 修复精简发布包冷启动无示例导致服务无法启动的问题',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-ux-canvas/releases/tag/v0.3.3',
          source: 'github-release',
          hasUpdate: true,
          error: null,
        },
        updating: false,
        receipt: null,
        changelog: {
          ...baseChangelog,
          remote: {
            features: ['侧边栏原生组件重构与更新日志分类展示'],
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
        currentVersion: '0.3.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.3.3',
          latestTag: 'v0.3.3',
          notes: '- 新增状态面板与一键更新',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-ux-canvas/releases/tag/v0.3.3',
          source: 'github-release',
          hasUpdate: true,
          error: null,
        },
        updating: false,
        receipt: {
          ok: false,
          status: 'approval_required',
          code: 'approval_required',
          message: '新版本增加了面板贡献项，需要批准后完成更新。',
          approval: {
            fingerprint: 'ap1-example-fingerprint',
            command: 'orca plugin update zhoujieh.miyoo-ux-canvas --approve ap1-example-fingerprint',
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
        currentVersion: '0.3.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: {
          ...baseServer,
          ok: false,
          version: null,
          projectDir: null,
          projectName: null,
          projects: [],
        },
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.3.2',
          latestTag: 'v0.3.2',
          notes: '',
          releaseUrl: null,
          source: 'github-release',
          hasUpdate: false,
          error: null,
        },
        updating: false,
        receipt: null,
        changelog: baseChangelog,
      },
      'miyoo.openOrcaTab': {
        ok: false,
        error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例。',
      },
      'miyoo.openSystem': {
        ok: false,
        error: '无法启动本地画布服务：未找到可用的画布项目或内置启动示例。',
      },
    },
  },
});
