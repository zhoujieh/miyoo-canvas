import type { LocalizedText } from '../i18n/LocaleContext';
import { ARCHIVE_CURATED_RELEASES } from './changelogArchiveData';
import rawChangelog from '../../../../CHANGELOG.md?raw';

export interface ChangelogEntry {
  kind: 'feature' | 'fix';
  title: LocalizedText;
  detail: LocalizedText;
  ref?: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  headline: LocalizedText;
  entries: ChangelogEntry[];
}

function stripTrailingZhPeriod(text: string): string {
  return text.replace(/。+\s*$/g, '').trim();
}

const CURATED_RELEASES: Record<string, ChangelogRelease> = {
  'v0.20.0': {
    version: 'v0.20.0',
    date: '2027-01-01',
    headline: {
      'zh-CN': 'AI 自由元素与帧独立撤销、设计系统真源色板、零业务侵入硬门禁与架构封口',
      en: 'AI free elements & frame undo, design system token truth, read-only app guardrails & architecture closure',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': 'AI 自由元素与帧读写撤销', en: 'AI elements, frames & isolated undo' },
        detail: {
          'zh-CN': '支持 AI 读写便签贴图与 HTML 帧，改动支持独立一键撤销',
          en: 'AI can now create and update notes, stickers, and HTML frames with dedicated one-click undo',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '设计系统真源色板升级', en: 'MiYoo Design v0.5.1 token truth' },
        detail: {
          'zh-CN': '接入米由设计 v0.5.1 真源色板，组件库预览支持实时跟色',
          en: 'Synced global color tokens to MiYoo Design v0.5.1 with live theme-following component previews',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '画布零业务侵入硬门禁', en: 'Strict zero-intrusion guardrails' },
        detail: {
          'zh-CN': '锁死摆板走查与多端采集只读边界，严禁改写业务代码与配置',
          en: 'Enforced strict read-only boundaries during board setup and multi-device capture with lint gates',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '项目迁移与媒体防丢保护', en: 'Project UUID relocation & media protection' },
        detail: {
          'zh-CN': '引入项目唯一标识，搬迁目录保留配置且冻结修改单媒体防误删',
          en: 'Added stable project UUIDs to preserve profiles across directory moves and protect frozen review media',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '并发写保护与重连自愈', en: 'Concurrency CAS & reconnect resilience' },
        detail: {
          'zh-CN': '补齐帧编辑冲突校验、账本单调版本号及平滑重启自动刷令牌',
          en: 'Added frame ETag conflict checks, monotonic ledger revisions, and automatic PageToken refresh on reconnect',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '代理容器隔离与本地减负', en: 'Container cookie isolation & leaner runtime' },
        detail: {
          'zh-CN': '双向隔离 App 容器 Cookie 防误拦，收窄本地副本留存',
          en: 'Isolated App container cookies from H5 boards and tightened local runtime snapshot retention',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '首屏瘦身与服务端领域收口', en: 'Leaner initial load & server domains' },
        detail: {
          'zh-CN': '首屏剥离重型静态依赖并开启压缩缓存，服务端归入九大领域',
          en: 'Trimmed initial shell bundle with immutable compressed caching and organized server into 9 domains',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '插件脱耦与多端打包修复', en: 'Decoupled plugin & miniapp bundle fix' },
        detail: {
          'zh-CN': '插件脱离服务端实现轻量化，修复发布态小程序运行与删除级联',
          en: 'Decoupled Orca plugin from server runtime and fixed dist miniapp bundling and cascade element removal',
        },
      },
    ],
  },
  'v0.19.0': {
    version: 'v0.19.0',
    date: '2026-12-30',
    headline: {
      'zh-CN': '多端体验内嵌容器、动态组件库统一舞台、输入法级语音重构与全站设计系统升级',
      en: 'Inline multi-device runner, dynamic component stage, IME-grade voice dictation & design system upgrade',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '左栏多端体验内嵌容器', en: 'Inline multi-device runner container' },
        detail: {
          'zh-CN': '右栏独立双引擎容器支持原生与多端热切，登录态自动分流不掉帧',
          en: 'Embedded dual-engine stage container supporting native & web hot switching with smart auth routing',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '动态组件库与统一舞台', en: 'Dynamic component library & unified stage' },
        detail: {
          'zh-CN': '支持真实交互示例与参数调节，内置跨源休眠机制保障画布流畅',
          en: 'Live interactive component demos with prop controls and cross-origin hibernation for smooth canvases',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '语音识别输入法级重构', en: 'IME-grade voice dictation overhaul' },
        detail: {
          'zh-CN': '双通道流式上字与停顿高清定稿，支持热词纠错与一步还原原话',
          en: 'Dual-pass streaming transcription with pause finalization, hotword correction, and single-step undo',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '工具栏底部停靠与菜单', en: 'Bottom-docked toolbar & context menu' },
        detail: {
          'zh-CN': '统一五态视觉矩阵，支持底部停靠与右键菜单灵活自定义工具项',
          en: 'Unified five-state visual matrix with bottom docking and right-click toolbar customization',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全站胶囊与浮层动效', en: 'Sliding hover capsules & overlay motion' },
        detail: {
          'zh-CN': '统一全向滑动悬停胶囊与三套浮层动画，色块及多端背景更克制',
          en: 'Unified omni-directional sliding hover highlights, three overlay presets, and refined surface tones',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '视觉去高光与统一圆角', en: 'Glare-free borders & unified radii' },
        detail: {
          'zh-CN': '升级设计系统至三级边框去高光体系，全局控件收口主题级圆角',
          en: 'Upgraded the design system to three-tier glare-free borders and consistent theme-level control radii',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '左栏收起态与设置精修', en: 'Collapsed sidebar & settings polish' },
        detail: {
          'zh-CN': '统一收起态场景图标与互斥单选中动效，收敛设置面板区块布局',
          en: 'Unified collapsed scene icons, exclusive selection transitions, and streamlined settings panel layout',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全量架构收敛与稳定性', en: 'Architecture convergence & stability' },
        detail: {
          'zh-CN': '强化多端体验、语音并发与原生流稳定性，全面优化运行态性能',
          en: 'Hardened runner sessions, voice streaming concurrency, native live teardown, and runtime performance',
        },
      },
    ],
  },
  'v0.18.0': {
    version: 'v0.18.0',
    date: '2026-12-30',
    headline: {
      'zh-CN': '4 列看板、实时语音流式交互、画板光效与安全区适配及 Orca 侧边栏重塑',
      en: '4-column board, streaming voice dictation, glow/safe-area toggles & Orca sidebar redesign',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '项目总览 4 列可拖拽看板', en: '4-column draggable overview board' },
        detail: {
          'zh-CN': '升级为 4 列阶段看板与左栏抽屉切项，支持拖拽排序与双字段迭代号存储',
          en: 'Upgraded to a 4-column stage board with drawer project switching, drag reordering, and dual-field iteration storage',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '全站实时语音流式交互', en: 'Site-wide streaming voice input' },
        detail: {
          'zh-CN': '统一多入口实时语音流式上字与停顿自动整理，优化听写交互体验',
          en: 'Unified live streaming transcription and pause-triggered polish across all dictation entry points',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '画板光效与随行球偏好开关', en: 'Board glow & companion ball toggles' },
        detail: {
          'zh-CN': '全局设置支持按需关闭画板四周光效，随行 AI 悬浮球默认关闭可手动开启',
          en: 'Added global settings to disable board edge glow and kept the floating AI companion ball off by default',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '画板级安全区适配与动效快隐', en: 'Board-level safe-area & quick overlay hide' },
        detail: {
          'zh-CN': '支持声明式安全高度适配（#339），隐藏覆盖层时同步隐藏光标与光效',
          en: 'Added declarative safe-area height adaptation and hid agent cursors and glow while overlays are hidden',
        },
        ref: '#339',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': 'Orca 插件侧边栏重塑', en: 'Redesigned Orca plugin sidebar' },
        detail: {
          'zh-CN': '切换至主题化 HTML 卡片面板，补齐官网与更新日志直达入口',
          en: 'Switched to a themed HTML card panel with direct links to the website and changelog',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '右侧栏与一体化 Chat 精修', en: 'Right sidebar & integrated Chat polish' },
        detail: {
          'zh-CN': '看板、组件库与底部 Chat 统一 0.5px 细线，支持滚动自动收起',
          en: 'Unified 0.5px hairline dividers and fused containers across boards, component library, and Chat with auto-collapse on scroll',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '连线稳定性与气泡交互修复', en: 'Connector stability & pin interaction fixes' },
        detail: {
          'zh-CN': '根治显隐重算与拖拽跳边，修复展开直达验收条与 Bot 头像',
          en: 'Fixed connector jump on toggle/drag, direct verify-bar expand, first-hover transition, and Bot avatar display',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '本地服务与 Bot 协作可靠性', en: 'Local server & Bot collaboration reliability' },
        detail: {
          'zh-CN': '修复关服残留连接占锁、Bot 认领租约与多源光标冲突问题',
          en: 'Fixed lingering shutdown connections holding locks, Bot claim leases, and multi-source cursor conflicts',
        },
      },
    ],
  },
  'v0.17.0': {
    version: 'v0.17.0',
    date: '2026-12-29',
    headline: {
      'zh-CN': '全仓强类型安全网、状态总线与手势重构、首屏拆包及快捷键拆分',
      en: 'Full-repo strict typing, store/gesture refactor, code splitting & shortcut split',
    },
    entries: [
      {
        kind: 'fix',
        title: { 'zh-CN': '全仓强类型与静态安全网', en: 'Full-repo strict typing & static gates' },
        detail: {
          'zh-CN': '五包全面启用严格类型检查、AST 零违例与死代码门禁',
          en: 'Enabled strict type checking, zero-violation AST rules, and dead-code gates across all five packages',
        },
        ref: '#264',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '前端状态总线与手势重构', en: 'Workspace store & gesture state machine' },
        detail: {
          'zh-CN': '拔除工作区循环绑定，纯函数手势状态机大幅收敛复杂度',
          en: 'Removed cyclic workspace bindings and replaced ad-hoc handlers with a pure gesture state machine',
        },
        ref: '#264',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '首屏极速拆包与样式清债', en: 'Entry bundle splitting & style debt cleanup' },
        detail: {
          'zh-CN': '首屏入口压降超九成，样式边界违例与源码脆测全部归零',
          en: 'Cut initial entry bundle by over 90% and cleared style boundary violations and brittle source tests',
        },
        ref: '#265',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全屏与连线显隐快捷键拆分', en: 'Split fullscreen & overlay shortcuts' },
        detail: {
          'zh-CN': 'Tab 专管画布全屏评审，Cmd+. 同步显隐连线与标注气泡',
          en: 'Tab toggles fullscreen canvas review while Cmd+. toggles connectors and annotation bubbles together',
        },
        ref: '#281',
      },
    ],
  },
  ...ARCHIVE_CURATED_RELEASES,
};

function parseRootChangelog(markdown: string): ChangelogRelease[] {
  const lines = markdown.split(/\r?\n/);
  const releases: ChangelogRelease[] = [];
  let current: { version: string; date: string; entries: ChangelogEntry[] } | null = null;
  let currentKind: 'feature' | 'fix' = 'feature';

  const headingRe = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[^\s\]]+)?)\]?(?:\s*(?:[-–—]\s*|\()(\d{4}-\d{2}-\d{2})\)?)?\s*$/;
  const sectionRe = /^###\s+(.+?)\s*$/;
  const bulletRe = /^-\s+(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = line.match(headingRe);
    if (headingMatch) {
      current = {
        version: `v${headingMatch[1]}`,
        date: headingMatch[2] ?? '',
        entries: [],
      };
      releases.push({
        version: current.version,
        date: current.date,
        headline: { 'zh-CN': '', en: '' },
        entries: current.entries,
      });
      currentKind = 'feature';
      continue;
    }

    if (!current) continue;

    const sectionMatch = line.match(sectionRe);
    if (sectionMatch) {
      currentKind = /新增/.test(sectionMatch[1]) ? 'feature' : 'fix';
      continue;
    }

    const bulletMatch = line.match(bulletRe);
    if (bulletMatch) {
      const cleaned = stripTrailingZhPeriod(bulletMatch[1]);
      const refMatch = cleaned.match(/[（(]\s*(#\d+)(?:[、,，\s]+#\d+)*\s*[）)]\s*$/);
      const withoutRef = refMatch ? cleaned.slice(0, refMatch.index).trim() : cleaned;
      const boldMatch = withoutRef.match(/^\*\*([^*]+)\*\*[：:]\s*(.*)$/);
      const title = boldMatch ? boldMatch[1].trim() : withoutRef;
      const detail = boldMatch ? stripTrailingZhPeriod(boldMatch[2]) : '';
      current.entries.push({
        kind: currentKind,
        title: { 'zh-CN': title, en: title },
        detail: { 'zh-CN': detail, en: detail },
        ...(refMatch ? { ref: refMatch[1] } : {}),
      });
    }
  }

  return releases.map(parsed => {
    const curated = CURATED_RELEASES[parsed.version];
    if (curated) {
      return { ...curated, date: parsed.date || curated.date };
    }
    const firstTitle = parsed.entries[0]?.title['zh-CN'] ?? parsed.version;
    return {
      ...parsed,
      headline: { 'zh-CN': firstTitle, en: firstTitle },
    };
  });
}

const ALL_PARSED_RELEASES = parseRootChangelog(rawChangelog);

// Show curated releases plus any newer version automatically parsed from CHANGELOG.md
export const CHANGELOG_RELEASES: ChangelogRelease[] = ALL_PARSED_RELEASES.filter(
  (release, index) => index === 0 || Object.hasOwn(CURATED_RELEASES, release.version),
);
