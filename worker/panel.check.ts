import { defineCheck } from 'orca/testing';

const baseServer = {
  ok: true,
  port: 47631,
  origin: 'http://miyoo.localhost:47631',
  version: '0.2.2',
  projectDir: '/tmp/miyoo-demo-project',
  projectName: 'demo-shop',
  projects: [{ slug: 'demo-shop', projectDir: '/tmp/miyoo-demo-project' }],
};

export default defineCheck({
  normal: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.2.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.2.2',
          latestTag: 'v0.2.2',
          notes: '',
          releaseUrl: null,
          source: 'github-release',
          hasUpdate: false,
          error: null,
        },
        updating: false,
        receipt: null,
      },
    },
  },
  updateAvailable: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.2.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.2.3',
          latestTag: 'v0.2.3',
          notes: '### 新增功能\n- 底栏新版本提示与侧边栏更新面板\n- 支持一键更新与授权指引',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-ux-canvas/releases/tag/v0.2.3',
          source: 'github-release',
          hasUpdate: true,
          error: null,
        },
        updating: false,
        receipt: null,
      },
    },
  },
  approvalRequired: {
    requests: {
      'miyoo.getState': {
        currentVersion: '0.2.2',
        pluginKey: 'zhoujieh.miyoo-ux-canvas',
        isDev: false,
        server: baseServer,
        remote: {
          checking: false,
          checkedAt: 1700000000000,
          latestVersion: '0.2.3',
          latestTag: 'v0.2.3',
          notes: '- 新增状态面板与一键更新',
          releaseUrl: 'https://github.com/zhoujieh/miyoo-ux-canvas/releases/tag/v0.2.3',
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
      },
    },
  },
});
