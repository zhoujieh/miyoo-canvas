import { useEffect, useState } from 'react';
import { CopyCheckIcon, TerminalIcon } from '@zhoujieh/miyoo-design/icons';
import { useLocale } from '../i18n/LocaleContext';
import { useScrollNavigator } from '../components/SmoothScrollProvider';
import { CLI_COMMANDS, MCP_TOOLS, SHORTCUT_GROUPS } from '../data/siteData';

const DOC_SECTIONS = [
  { id: 'quick-start', zh: '快速开始与插件接入', en: 'Quick Start & Plugin' },
  { id: 'cli', zh: 'CLI 与常用命令', en: 'CLI Commands' },
  { id: 'mcp', zh: 'MCP 工具速查', en: 'MCP Tools' },
  { id: 'shortcuts', zh: '快捷键表', en: 'Shortcuts' },
  { id: 'deploy', zh: '公网评审部署指引', en: 'Public Review Deploy' },
] as const;

const INSTALL_SNIPPET = `orca plugin install zhoujieh/miyoo-canvas\norca plugin list`;

const CADDY_SNIPPET = `canvas.example.com, *.canvas.example.com {\n  encode zstd gzip\n  request_body {\n    max_size 60MB\n  }\n  reverse_proxy 127.0.0.1:47631 {\n    header_up Host {host}\n    header_up X-Forwarded-Proto {scheme}\n    header_up X-Real-IP {remote_host}\n  }\n}`;

export function DocsPage() {
  const { isZh, pick } = useLocale();
  const { scrollToTarget } = useScrollNavigator();
  const [activeId, setActiveId] = useState<string>(DOC_SECTIONS[0].id);
  const [copiedKey, setCopiedKey] = useState<'install' | 'caddy' | null>(null);

  useEffect(() => {
    const onScroll = () => {
      let current: string = DOC_SECTIONS[0].id;
      for (const sec of DOC_SECTIONS) {
        const el = document.getElementById(sec.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= 148) {
          current = sec.id;
        }
      }
      setActiveId(current);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const jumpTo = (id: string) => {
    setActiveId(id);
    scrollToTarget(`#${id}`, -96);
  };

  const handleCopySnippet = async (key: 'install' | 'caddy', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <main className="subpage-shell">
      <div className="site-container docs-layout">
        {/* Sticky left TOC */}
        <aside className="docs-sidebar" aria-label={isZh ? '文档目录' : 'Documentation outline'}>
          <div className="docs-sidebar-title">{isZh ? '使用文档' : 'Documentation'}</div>
          <nav className="docs-toc">
            {DOC_SECTIONS.map(sec => (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                className="docs-toc-link"
                data-active={activeId === sec.id}
                aria-current={activeId === sec.id ? 'location' : undefined}
                onClick={event => {
                  event.preventDefault();
                  jumpTo(sec.id);
                }}
              >
                {isZh ? sec.zh : sec.en}
              </a>
            ))}
          </nav>
        </aside>

        {/* Main doc content */}
        <article className="docs-content">
          <header className="subpage-header">
            <span className="subpage-eyebrow">{isZh ? '文档中心' : 'Documentation'}</span>
            <h1>{isZh ? '米由设计使用指南' : 'MiYoo Canvas Guide'}</h1>
            <p>
              {isZh
                ? '涵盖 Orca 插件安装、本地与多项目运行、MCP 工具协议、快捷键映射及公网评审台部署指引'
                : 'Everything needed to install the Orca plugin, run multi-project canvases, invoke MCP tools, master shortcuts, and deploy public review.'}
            </p>
          </header>

          {/* 1. Quick Start */}
          <section id="quick-start" className="docs-section">
            <h2>{isZh ? '1. 快速开始与 Orca 插件接入' : '1. Quick Start & Orca Plugin'}</h2>
            <p>
              {isZh
                ? '前置要求：Node.js >= 22.13.0，Orca >= 1.4.276。只需「装 → 说 → 点」三步即可将当前项目铺上画布'
                : 'Requirements: Node.js >= 22.13.0 and Orca >= 1.4.276. Get running in three steps: Install, Prompt, Review.'}
            </p>

            <div className="docs-code-block">
              <div className="docs-code-head">
                <div className="docs-code-head-label">
                  <TerminalIcon size={13} />
                  <span>{isZh ? '安装插件' : 'Install plugin'}</span>
                </div>
                <button
                  type="button"
                  className="docs-copy-btn"
                  onClick={() => handleCopySnippet('install', INSTALL_SNIPPET)}
                  aria-label={isZh ? '复制安装命令' : 'Copy install commands'}
                >
                  <CopyCheckIcon copied={copiedKey === 'install'} size={12} />
                  <span>{copiedKey === 'install' ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制' : 'Copy')}</span>
                </button>
              </div>
              <pre><code>{INSTALL_SNIPPET}</code></pre>
            </div>

            <ol className="docs-steps">
              <li>
                <strong>{isZh ? '装：' : 'Install: '}</strong>
                {isZh
                  ? '执行上述命令安装插件，若触发权限确认，核对权限说明后带 --approve 重跑'
                  : 'Run the install command above and approve requested permissions when prompted.'}
              </li>
              <li>
                <strong>{isZh ? '说：' : 'Prompt: '}</strong>
                {isZh
                  ? '新开一个 Orca Agent 会话加载 MCP 工具，直接发送「用米由设计看看我的项目」'
                  : 'Open a fresh Orca Agent session to load MCP tools and ask it to inspect your project with MiYoo Canvas.'}
              </li>
              <li>
                <strong>{isZh ? '点：' : 'Review: '}</strong>
                {isZh
                  ? '在浏览器打开本地画布地址，按 V 点选改样式、按 C 落钉留评并直发当前会话'
                  : 'Open the local canvas URL in your browser, press V to tweak styles or C to pin notes straight back to the session.'}
              </li>
            </ol>
          </section>

          {/* 2. CLI */}
          <section id="cli" className="docs-section">
            <h2>{isZh ? '2. CLI 与常用命令' : '2. CLI & Common Commands'}</h2>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th>{isZh ? '命令' : 'Command'}</th>
                    <th>{isZh ? '说明' : 'Description'}</th>
                  </tr>
                </thead>
                <tbody>
                  {CLI_COMMANDS.map(item => (
                    <tr key={item.command}>
                      <td><code>{item.command}</code></td>
                      <td>{pick(item.description)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 3. MCP Tools */}
          <section id="mcp" className="docs-section">
            <h2>{isZh ? '3. MCP 工具速查' : '3. MCP Tools Reference'}</h2>
            <p>
              {isZh
                ? '常用工具按协作阶段分组。共享进程或多项目会话下可传 project 参数精准路由到目标项目目录'
                : 'Core tools grouped by workflow stage. Pass the project parameter in shared MCP processes to route cleanly.'}
            </p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th>{isZh ? '工具名' : 'Tool'}</th>
                    <th>{isZh ? '分组' : 'Group'}</th>
                    <th>{isZh ? '作用' : 'Purpose'}</th>
                  </tr>
                </thead>
                <tbody>
                  {MCP_TOOLS.map(tool => (
                    <tr key={tool.name}>
                      <td><code>{tool.name}</code></td>
                      <td className="docs-muted-cell">{pick(tool.group)}</td>
                      <td>{pick(tool.description)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 4. Shortcuts */}
          <section id="shortcuts" className="docs-section">
            <h2>{isZh ? '4. 快捷键表' : '4. Keyboard Shortcuts'}</h2>
            <div className="docs-shortcut-grid">
              {SHORTCUT_GROUPS.map(group => (
                <div key={group.title.en} className="docs-shortcut-card">
                  <h3>{pick(group.title)}</h3>
                  <div className="docs-shortcut-list">
                    {group.items.map(item => (
                      <div key={item.label.en} className="docs-shortcut-row">
                        <div className="docs-shortcut-meta">
                          <strong>{pick(item.label)}</strong>
                          <span>{pick(item.hint)}</span>
                        </div>
                        <div className="docs-kbd-group">
                          {item.keys.map(k => (
                            <kbd key={k}>{k}</kbd>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* 5. Public Review Deploy */}
          <section id="deploy" className="docs-section">
            <h2>{isZh ? '5. 公网评审部署指引' : '5. Public Review Deployment'}</h2>
            <p>
              {isZh
                ? '公网评审模式仅开放白名单快照、评论、附件与只读验收能力，严禁直接挂载本地源码或开发服务'
                : 'Public review mode serves only whitelisted snapshots, comments, and read-only verification without exposing local source or dev servers.'}
            </p>
            <div className="docs-code-block">
              <div className="docs-code-head">
                <div className="docs-code-head-label">
                  <TerminalIcon size={13} />
                  <span>{isZh ? 'Caddy 反向代理模板（示例域名）' : 'Caddy reverse proxy example'}</span>
                </div>
                <button
                  type="button"
                  className="docs-copy-btn"
                  onClick={() => handleCopySnippet('caddy', CADDY_SNIPPET)}
                  aria-label={isZh ? '复制反向代理配置' : 'Copy Caddy configuration'}
                >
                  <CopyCheckIcon copied={copiedKey === 'caddy'} size={12} />
                  <span>{copiedKey === 'caddy' ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制' : 'Copy')}</span>
                </button>
              </div>
              <pre><code>{CADDY_SNIPPET}</code></pre>
            </div>
            <p className="docs-note">
              {isZh
                ? '完整 systemd、DNS-01 通配符证书与每日备份脚本见仓库 docs/deploy/public-review.md 与 docs/deploy/templates/。本官网自身为纯静态产物，仅需托管 apps/site/dist/'
                : 'See docs/deploy/public-review.md and docs/deploy/templates/ in the repository for full systemd, DNS-01 TLS, and backup templates. This website itself is purely static under apps/site/dist/.'}
            </p>
          </section>
        </article>
      </div>
    </main>
  );
}
