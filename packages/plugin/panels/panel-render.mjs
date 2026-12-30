// @ts-check

export const CONNECT_AI_PROMPT =
  '请调用 miyoo-canvas 的 miyoo_guide，帮我把当前项目连接到 MiYoo 画板（未初始化则先初始化），并告知当前画板状态。';

export const INSTALL_PLUGIN_PROMPT =
  '请帮我安装 MiYoo Canvas 插件：1) 先检查 Orca 版本（需 ≥ 1.4.276）与 Node 版本（需 ≥ 22.13）；2) 执行 `orca plugin install zhoujieh/miyoo-canvas`；3) 若返回 `approval_required` 授权确认提示，必须先用大白话向我解释所需权限并征得我同意，得到同意后再带 `--approve` 重跑，绝不要静默通过授权；4) 执行 `orca plugin list` 核对安装状态；5) 安装成功后提醒我新开 Agent 会话以加载 MiYoo 工具，并告诉我下一句可直接发：「用 MiYoo 画布看看我的项目」。若失败请按以下常见原因自查并告知我：Node 版本低于 22.13、端口 47631 被占用、或尚未完成授权确认。';

export const PREPARE_SURFACES_PROMPT =
  '请帮我整备本机多端画布环境（严格遵守三档安全红线，绝不静默修改我的业务代码）：1) 先调用 miyoo_doctor({ action: "diagnose" }) 体检 Web/小程序/iOS/Android/鸿蒙工具链；2) 零风险事项（自动寻路、拉起已安装模拟器、采集完立刻单端关闭释放内存）直接替我完成；3) 若需要补装本机工具，先用大白话说明内容与体积并征得我同意，再带 confirm: true 和匹配 planHash 执行；若为运行模拟器需要微调业务项目文件，必须先用 miyoo_ask_user 列清改哪几个文件、改几行、是否影响正式逻辑与还原方式，我不同意就退回我手动打开页面、你只无侵入抓图；4) 若缺少系统权限、手机 USB 信任弹窗、VPN 或私有凭证，请按 manualGuides 用大白话告诉我点哪几步，绝不伪造登录态或绕过鉴权。';

export const WEBSITE_URL = 'https://canvas.miyoox.com';
export const CHANGELOG_URL = 'https://canvas.miyoox.com/changelog';

export const SURFACE_LABELS = [
  ['web', 'Web'],
  ['miniapp', '小程序'],
  ['ios', 'iOS'],
  ['android', 'Android'],
  ['harmony', '鸿蒙'],
];

const ICON_ARROW_UP_RIGHT =
  '<svg class="miyoo-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"></path><path d="M8 7h9v9"></path></svg>';

const ICON_REFRESH =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path></svg>';

const ICON_ZAP =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"></path></svg>';

const ICON_COPY =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>';

const ICON_CHECK =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';

/**
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Split service label and port for clean typography: name + muted mono port.
 * @param {{ id?: string, name?: string, label?: string, origin?: string | null, proxyOrigin?: string | null }} svc
 * @returns {{ name: string, port: string | null }}
 */
export function splitServiceLabelAndPort(svc) {
  const raw = String(svc?.label || svc?.name || svc?.id || '').trim();
  const parenMatch = raw.match(/^(.*?)\s*[（(](\d{2,5})[）)]\s*$/);
  if (parenMatch) {
    return { name: parenMatch[1].trim() || raw, port: `:${parenMatch[2]}` };
  }
  for (const candidate of [svc?.origin, svc?.proxyOrigin]) {
    if (typeof candidate === 'string' && candidate) {
      try {
        const parsed = new URL(candidate);
        if (parsed.port && parsed.port !== '47631') {
          return { name: raw, port: `:${parsed.port}` };
        }
      } catch {
        // Ignore malformed URLs
      }
    }
  }
  return { name: raw, port: null };
}

/**
 * @param {any} report
 * @returns {string}
 */
export function countReadySurfaces(report) {
  if (!report?.surfaces) return '待体检';
  let ready = 0;
  for (const [key] of SURFACE_LABELS) {
    if (report.surfaces[key]?.status === 'ready') ready += 1;
  }
  return `${ready}/${SURFACE_LABELS.length}`;
}

/**
 * @param {string} status
 * @returns {'success' | 'warning' | 'neutral'}
 */
function surfacePillVariant(status) {
  if (status === 'ready') return 'success';
  if (status === 'needs_consent' || status === 'manual_required') return 'warning';
  return 'neutral';
}

/**
 * @param {any} notes
 * @param {{ showTips?: boolean }} [opts]
 * @returns {string}
 */
function renderCategorizedNotes(notes, { showTips = true } = {}) {
  const features = Array.isArray(notes?.features) ? notes.features : [];
  const fixes = Array.isArray(notes?.fixes) ? notes.fixes : [];
  const tips = showTips && Array.isArray(notes?.upgradeTips) ? notes.upgradeTips : [];
  if (!features.length && !fixes.length && !tips.length) {
    return '<p class="miyoo-muted-note">暂无更新条目说明</p>';
  }
  const parts = ['<div class="miyoo-notes">'];
  if (features.length) {
    parts.push(
      '<div class="miyoo-notes-group">',
      '<div class="miyoo-notes-title">新增功能</div>',
      '<ul class="miyoo-bullets">',
      ...features.map((item) => `<li>${escapeHtml(item)}</li>`),
      '</ul></div>',
    );
  }
  if (fixes.length) {
    parts.push(
      '<div class="miyoo-notes-group">',
      '<div class="miyoo-notes-title">优化与修复</div>',
      '<ul class="miyoo-bullets">',
      ...fixes.map((item) => `<li>${escapeHtml(item)}</li>`),
      '</ul></div>',
    );
  }
  if (tips.length) {
    parts.push(`<p class="miyoo-muted-note">提示：${escapeHtml(tips.join(' '))}</p>`);
  }
  parts.push('</div>');
  return parts.join('');
}

/**
 * @param {any} vm
 * @returns {string}
 */
function renderStatusCallouts(vm) {
  const { state, receipt, hasUpdate, isUpdating, busy, actionError } = vm;
  const remote = state.remote;
  const blocks = [];

  if (hasUpdate && !isUpdating) {
    const desc = state.isDev ? '开发态插件请在源码工作区更新' : '升级后自动重载侧边栏';
    const actionBtn = !state.isDev
      ? `<button type="button" class="miyoo-btn miyoo-btn--primary" data-action="run-update"${busy || state.updating ? ' disabled' : ''}>立即升级</button>`
      : '';
    blocks.push(
      `<div class="miyoo-callout miyoo-callout--warning">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">发现新版本 v${escapeHtml(remote.latestVersion)}</span>
          ${actionBtn}
        </div>
        <p class="miyoo-callout-text">${escapeHtml(desc)}</p>
      </div>`,
    );
  }

  if (isUpdating) {
    blocks.push(
      `<div class="miyoo-callout">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">正在升级插件</span>
          <span class="miyoo-spinner" aria-hidden="true"></span>
        </div>
        <p class="miyoo-callout-text">完成后自动同步状态</p>
      </div>`,
    );
  }

  if (receipt?.status === 'approval_required') {
    const msg = (receipt.message || '新版本需要批准权限后才能完成升级').replace(/。+$/, '');
    const cmd = receipt.approval?.command || `orca plugin update ${state.pluginKey} --approve <fingerprint>`;
    blocks.push(
      `<div class="miyoo-callout miyoo-callout--warning">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">需要授权确认</span>
        </div>
        <p class="miyoo-callout-text">${escapeHtml(msg)}</p>
        <pre class="miyoo-code">${escapeHtml(cmd)}</pre>
      </div>`,
    );
  }

  if (vm.localReceipt?.status === 'succeeded') {
    const msg = (vm.localReceipt.message || '插件已更新到最新版本').replace(/。+$/, '');
    blocks.push(
      `<div class="miyoo-callout miyoo-callout--success">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">升级完成</span>
        </div>
        <p class="miyoo-callout-text">${escapeHtml(msg)}</p>
      </div>`,
    );
  }

  if (receipt?.status === 'failed' || receipt?.status === 'dev_plugin') {
    const title = receipt.status === 'dev_plugin' ? '开发态插件' : '升级未完成';
    const msg = (receipt.message || (receipt.status === 'dev_plugin' ? '开发态插件请在源码工作区构建更新' : '请稍后重试')).replace(/。+$/, '');
    const retryBtn = receipt.status === 'failed' && !state.isDev && hasUpdate
      ? `<button type="button" class="miyoo-btn miyoo-btn--ghost" data-action="run-update"${busy ? ' disabled' : ''}>重试升级</button>`
      : '';
    blocks.push(
      `<div class="miyoo-callout miyoo-callout--warning">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">${escapeHtml(title)}</span>
          ${retryBtn}
        </div>
        <p class="miyoo-callout-text">${escapeHtml(msg)}</p>
      </div>`,
    );
  }

  if (actionError) {
    blocks.push(
      `<div class="miyoo-callout miyoo-callout--danger">
        <div class="miyoo-callout-head">
          <span class="miyoo-callout-title">操作未完成</span>
          <button type="button" class="miyoo-btn miyoo-btn--ghost" data-action="refresh"${busy ? ' disabled' : ''}>重试</button>
        </div>
        <p class="miyoo-callout-text">${escapeHtml(actionError)}</p>
      </div>`,
    );
  }

  return blocks.join('');
}

/**
 * @param {any} vm
 * @returns {string}
 */
function renderProjectsTab(vm) {
  const { server, activeSlug, activeProjectTitle, listedProjects, projectsCardTitle, services, copiedPrompt, busy } = vm;
  const parts = [];

  if (server.ok) {
    const serviceRows = services.map((svc) => {
      const { name, port } = splitServiceLabelAndPort(svc);
      const isProxied = svc.proxy !== false;
      const isStopped = svc.status === 'stopped' || svc.status === 'error';
      const dotClass = isStopped ? 'miyoo-dot--warning' : (isProxied ? 'miyoo-dot--success' : 'miyoo-dot--neutral');
      const statusText = isStopped ? '未运行' : (isProxied ? '代理中' : '直连');
      return `<div class="miyoo-service-row">
        <div class="miyoo-service-left">
          <span class="miyoo-service-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
          ${port ? `<span class="miyoo-service-port">${escapeHtml(port)}</span>` : ''}
        </div>
        <span class="miyoo-status-inline">
          <span class="miyoo-dot ${dotClass}" aria-hidden="true"></span>
          <span>${escapeHtml(statusText)}</span>
        </span>
      </div>`;
    }).join('');

    const servicesSection = services.length > 0
      ? `<div class="miyoo-divider"></div>
         <div class="miyoo-subhead">挂载服务</div>
         <div class="miyoo-service-list">${serviceRows}</div>`
      : '';

    const urlCopied = copiedPrompt === 'url';
    const connectCopied = copiedPrompt === 'connect';
    parts.push(
      `<section class="miyoo-card">
        <div class="miyoo-card-head">
          <span class="miyoo-eyebrow">当前项目</span>
          <span class="miyoo-pill miyoo-pill--success">
            <span class="miyoo-dot miyoo-dot--success" aria-hidden="true"></span>
            <span>已连接</span>
          </span>
        </div>
        <div class="miyoo-project-title">${escapeHtml(activeProjectTitle || '当前画布项目')}</div>
        <div class="miyoo-project-slug">${escapeHtml(activeSlug ? `/${activeSlug}/` : server.origin)}</div>
        ${servicesSection}
        <div class="miyoo-divider"></div>
        <div class="miyoo-btn-row">
          <button type="button" class="miyoo-btn${urlCopied ? ' miyoo-btn--copied' : ''}" data-action="copy" data-target="url">
            ${urlCopied ? ICON_CHECK : ICON_COPY}
            <span>${urlCopied ? '已复制' : '复制地址'}</span>
          </button>
          <button type="button" class="miyoo-btn${connectCopied ? ' miyoo-btn--copied' : ''}" data-action="copy" data-target="connect">
            ${connectCopied ? ICON_CHECK : ICON_COPY}
            <span>${connectCopied ? '已复制' : '复制连接词'}</span>
          </button>
        </div>
      </section>`,
    );
  } else {
    const connectCopied = copiedPrompt === 'connect';
    const installCopied = copiedPrompt === 'install';
    parts.push(
      `<section class="miyoo-card">
        <div class="miyoo-card-head">
          <span class="miyoo-eyebrow">本地画布按需待机</span>
        </div>
        <p class="miyoo-muted-note">点击上方「在 Orca 中打开画布」会自动拉起服务，也可复制下方指令交给 Agent 接入</p>
        <div class="miyoo-divider"></div>
        <div class="miyoo-btn-row">
          <button type="button" class="miyoo-btn${connectCopied ? ' miyoo-btn--copied' : ''}" data-action="copy" data-target="connect">
            ${connectCopied ? ICON_CHECK : ICON_COPY}
            <span>${connectCopied ? '已复制' : '复制连接画布指令'}</span>
          </button>
          <button type="button" class="miyoo-btn${installCopied ? ' miyoo-btn--copied' : ''}" data-action="copy" data-target="install">
            ${installCopied ? ICON_CHECK : ICON_COPY}
            <span>${installCopied ? '已复制' : '复制安装引导'}</span>
          </button>
        </div>
      </section>`,
    );
  }

  if (listedProjects.length > 0) {
    const projectRows = listedProjects.map((proj, idx) => {
      const label = proj.title || proj.slug || '未命名项目';
      return `<button type="button" class="miyoo-row-btn" data-action="open-project" data-project-index="${idx}"${busy ? ' disabled' : ''}>
        <span class="miyoo-row-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
        ${ICON_ARROW_UP_RIGHT}
      </button>`;
    }).join('');
    parts.push(
      `<section class="miyoo-card">
        <div class="miyoo-card-head">
          <span class="miyoo-eyebrow">${escapeHtml(projectsCardTitle)}</span>
          <span class="miyoo-pill">${escapeHtml(`${listedProjects.length} 个`)}</span>
        </div>
        <div class="miyoo-list">${projectRows}</div>
      </section>`,
    );
  }

  const promptItems = [
    ['连接当前项目到画布', 'connect'],
    ['整备本机多端环境', 'prepare'],
    ['新机安装插件引导', 'install'],
  ];
  const promptRows = promptItems.map(([label, target]) => {
    const copied = copiedPrompt === target;
    return `<button type="button" class="miyoo-row-btn" data-action="copy" data-target="${target}">
      <span class="miyoo-row-label miyoo-row-label--regular">${escapeHtml(label)}</span>
      <span class="miyoo-copy-tag${copied ? ' miyoo-copy-tag--copied' : ''}">
        ${copied ? ICON_CHECK : ICON_COPY}
        <span>${copied ? '已复制' : '复制'}</span>
      </span>
    </button>`;
  }).join('');

  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">AI 协作指令</span>
      </div>
      <div class="miyoo-list">${promptRows}</div>
    </section>`,
  );

  return parts.join('');
}

/**
 * @param {any} vm
 * @returns {string}
 */
function renderEnvTab(vm) {
  const { server, envReport, envChecking, copiedPrompt, busy, projects, diagnostics } = vm;
  const parts = [];
  const prepareCopied = copiedPrompt === 'prepare';

  let bodyHtml = '<p class="miyoo-muted-note">尚未执行体检，点击「重新体检」检测 Web / 小程序 / iOS / Android / 鸿蒙工具链</p>';
  if (envReport?.surfaces) {
    const rows = SURFACE_LABELS.map(([key, name]) => {
      const item = envReport.surfaces[key];
      if (!item) return '';
      const variant = surfacePillVariant(item.status);
      const pillClass = variant === 'neutral' ? 'miyoo-pill' : `miyoo-pill miyoo-pill--${variant}`;
      return `<div class="miyoo-surface-row">
        <div class="miyoo-surface-info">
          <span class="miyoo-surface-name">${escapeHtml(name)}</span>
          <span class="miyoo-surface-summary">${escapeHtml(item.summary || '')}</span>
        </div>
        <span class="${pillClass}">${escapeHtml(item.badge || '')}</span>
      </div>`;
    }).join('');
    bodyHtml = `<div class="miyoo-surface-list">${rows}</div>`;
  }

  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">五端采集环境</span>
        <div class="miyoo-card-actions">
          <button type="button" class="miyoo-btn miyoo-btn--ghost" data-action="check-env"${busy || envChecking ? ' disabled' : ''}>${envChecking ? '体检中…' : '重新体检'}</button>
          <button type="button" class="miyoo-btn miyoo-btn--ghost${prepareCopied ? ' miyoo-btn--copied' : ''}" data-action="copy" data-target="prepare">${prepareCopied ? '已复制' : '复制整备'}</button>
        </div>
      </div>
      ${bodyHtml}
    </section>`,
  );

  if (envReport?.manualGuides?.length > 0) {
    const guidesHtml = envReport.manualGuides.map((guide) => `
      <div class="miyoo-history-item">
        <div class="miyoo-notes-title">${escapeHtml(guide.title)}</div>
        <p class="miyoo-muted-note" style="margin:3px 0 5px">${escapeHtml(guide.why || '')}</p>
        <ul class="miyoo-bullets">${(guide.steps || []).map((step) => `<li>${escapeHtml(step)}</li>`).join('')}</ul>
      </div>
    `).join('');
    parts.push(
      `<section class="miyoo-card">
        <div class="miyoo-card-head">
          <span class="miyoo-eyebrow">需人工协助（${envReport.manualGuides.length}）</span>
        </div>
        ${guidesHtml}
      </section>`,
    );
  }

  const originText = server.origin || `http://miyoo.localhost:${server.port}`;
  const versionText = server.version ? `v${server.version}${server.pid ? ` · PID ${server.pid}` : ''}` : '未启动';
  const diagHasIssue = diagnostics.count > 0;
  const diagText = diagHasIssue
    ? `${diagnostics.count} 条${diagnostics.summary ? ` · ${diagnostics.summary}` : ''}`
    : '正常';

  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">本地服务运行态</span>
      </div>
      <div class="miyoo-kv-list">
        <div class="miyoo-kv-row"><span class="miyoo-kv-key">监听地址</span><span class="miyoo-kv-val miyoo-kv-val--mono">${escapeHtml(originText)}</span></div>
        <div class="miyoo-kv-row"><span class="miyoo-kv-key">运行版本</span><span class="miyoo-kv-val">${escapeHtml(versionText)}</span></div>
        <div class="miyoo-kv-row"><span class="miyoo-kv-key">挂载项目</span><span class="miyoo-kv-val">${escapeHtml(`${projects.length} 个`)}</span></div>
        <div class="miyoo-kv-row"><span class="miyoo-kv-key">诊断告警</span><span class="miyoo-kv-val ${diagHasIssue ? 'miyoo-kv-val--warning' : 'miyoo-kv-val--success'}">${escapeHtml(diagText)}</span></div>
      </div>
    </section>`,
  );

  return parts.join('');
}

/**
 * @param {any} vm
 * @returns {string}
 */
function renderVersionTab(vm) {
  const { state, hasUpdate, isUpdating, busy } = vm;
  const remote = state.remote;
  const currentChangelog = state.changelog?.current ?? null;
  const remoteNotes = state.changelog?.remote ?? null;
  const parts = [];

  const statusText = hasUpdate
    ? `可升级至 v${remote.latestVersion}`
    : (remote?.checking ? '检查中…' : '已是最新');
  const upgradeBtn = hasUpdate && !state.isDev && !isUpdating
    ? `<button type="button" class="miyoo-btn miyoo-btn--primary" data-action="run-update"${busy || state.updating ? ' disabled' : ''}>立即升级</button>`
    : '';

  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">版本与更新</span>
        <div class="miyoo-card-actions">
          <button type="button" class="miyoo-btn miyoo-btn--ghost" data-action="check-update"${busy || remote?.checking ? ' disabled' : ''}>${remote?.checking ? '检查中…' : '检查更新'}</button>
          ${upgradeBtn}
        </div>
      </div>
      <div class="miyoo-version-row">
        <span class="miyoo-version-num">v${escapeHtml(state.currentVersion)}</span>
        <span class="miyoo-pill${hasUpdate ? ' miyoo-pill--warning' : ''}">${escapeHtml(statusText)}</span>
      </div>
      ${hasUpdate && remoteNotes ? `<div class="miyoo-divider"></div><div class="miyoo-subhead">v${escapeHtml(remote.latestVersion)} 预览说明</div>${renderCategorizedNotes(remoteNotes)}` : ''}
    </section>`,
  );

  const changelogTitle = currentChangelog
    ? `更新日志 · v${currentChangelog.version}`
    : `更新日志 · v${state.currentVersion}`;
  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">${escapeHtml(changelogTitle)}</span>
      </div>
      ${currentChangelog ? renderCategorizedNotes(currentChangelog) : '<p class="miyoo-muted-note">暂无当前版本的更新日志</p>'}
    </section>`,
  );

  parts.push(
    `<section class="miyoo-card">
      <div class="miyoo-card-head">
        <span class="miyoo-eyebrow">历史版本</span>
      </div>
      <div class="miyoo-list">
        <button type="button" class="miyoo-row-btn" data-action="open-external" data-url="${CHANGELOG_URL}">
          <span class="miyoo-row-label miyoo-row-label--regular">查看官网更新日志</span>
          ${ICON_ARROW_UP_RIGHT}
        </button>
      </div>
    </section>`,
  );

  return parts.join('');
}

/**
 * Pure render function for the MiYoo Canvas Orca HTML sidebar panel.
 * @param {{
 *   loading: boolean,
 *   state: any,
 *   busy: boolean,
 *   actionError: string | null,
 *   localReceipt: any,
 *   copiedPrompt: string | null,
 *   envReport: any,
 *   envChecking: boolean,
 *   activeTab: 'projects' | 'env' | 'version',
 *   logoSrc?: string,
 * }} model
 * @returns {string}
 */
export function renderPanelHtml(model) {
  const {
    loading,
    state,
    busy,
    actionError,
    localReceipt,
    copiedPrompt,
    envReport,
    envChecking,
    activeTab,
    logoSrc = '/assets/icon-512.png',
  } = model;

  if (loading && !state) {
    return `<div class="miyoo-loading"><span class="miyoo-spinner" aria-hidden="true"></span><span>正在读取 MiYoo Canvas 状态…</span></div>`;
  }

  if (!state) {
    return `<div class="miyoo-callout miyoo-callout--warning" style="margin-top:12px">
      <div class="miyoo-callout-head">
        <span class="miyoo-callout-title">无法读取插件状态</span>
        <button type="button" class="miyoo-btn miyoo-btn--ghost" data-action="refresh">重试</button>
      </div>
      <p class="miyoo-callout-text">${escapeHtml(actionError || '请稍后重试或重新加载侧边栏')}</p>
    </div>`;
  }

  const server = state.server || {};
  const remote = state.remote || {};
  const receipt = localReceipt ?? state.receipt;
  const hasUpdate = Boolean(remote?.hasUpdate && remote?.latestVersion);
  const isUpdating = Boolean(state.updating || receipt?.status === 'running');
  const projects = Array.isArray(server.projects) ? server.projects : [];
  const activeSlug = server.slug || projects[0]?.slug || null;
  const activeProjectTitle = server.projectName || projects[0]?.title || null;
  const showOtherProjectsOnly = Boolean(server.ok && activeSlug);
  const listedProjects = showOtherProjectsOnly
    ? projects.filter((proj) => proj.slug !== activeSlug)
    : projects;
  const projectsCardTitle = showOtherProjectsOnly ? '其他项目' : '最近项目';
  const services = Array.isArray(server.services) ? server.services : [];
  const diagnostics = server.diagnostics ?? { count: 0, summary: null, items: [] };

  const boardMetric = typeof server.boardCount === 'number' ? String(server.boardCount) : '-';
  const changesMetric = typeof server.pendingChangesCount === 'number' ? String(server.pendingChangesCount) : '-';
  const surfacesMetric = countReadySurfaces(envReport);

  const vm = {
    state,
    server,
    receipt,
    localReceipt,
    hasUpdate,
    isUpdating,
    busy,
    actionError,
    projects,
    activeSlug,
    activeProjectTitle,
    listedProjects,
    projectsCardTitle,
    services,
    diagnostics,
    copiedPrompt,
    envReport,
    envChecking,
  };

  const kpiHtml = server.ok
    ? `<div class="miyoo-kpi-grid">
        <div class="miyoo-kpi">
          <span class="miyoo-kpi-value">${escapeHtml(boardMetric)}</span>
          <span class="miyoo-kpi-label">当前画板</span>
        </div>
        <div class="miyoo-kpi">
          <span class="miyoo-kpi-value${(server.pendingChangesCount ?? 0) > 0 ? ' miyoo-kpi-value--positive' : ''}">${escapeHtml(changesMetric)}</span>
          <span class="miyoo-kpi-label">待处理修改</span>
        </div>
        ${envReport
          ? `<div class="miyoo-kpi">
              <span class="miyoo-kpi-value">${escapeHtml(surfacesMetric)}</span>
              <span class="miyoo-kpi-label">多端就绪</span>
            </div>`
          : `<button type="button" class="miyoo-kpi miyoo-kpi--interactive" data-action="switch-tab" data-tab="env">
              <span class="miyoo-kpi-value miyoo-kpi-value--action">待体检</span>
              <span class="miyoo-kpi-label">多端就绪</span>
            </button>`}
      </div>`
    : '';

  const tabs = [
    ['projects', '项目'],
    ['env', '环境'],
    ['version', '版本'],
  ];
  const tabsHtml = tabs.map(([key, label]) => `
    <button type="button" role="tab" aria-selected="${activeTab === key ? 'true' : 'false'}" class="miyoo-tab${activeTab === key ? ' miyoo-tab--active' : ''}" data-action="switch-tab" data-tab="${key}">${label}</button>
  `).join('');

  const tabBody = activeTab === 'env'
    ? renderEnvTab(vm)
    : (activeTab === 'version' ? renderVersionTab(vm) : renderProjectsTab(vm));

  return `
    <header class="miyoo-header">
      <div class="miyoo-brand">
        <img class="miyoo-logo" src="${escapeHtml(logoSrc)}" alt="MiYoo Canvas" width="32" height="32" />
        <div class="miyoo-brand-text">
          <h1 class="miyoo-brand-title">MiYoo Canvas</h1>
          <span class="miyoo-brand-version">v${escapeHtml(state.currentVersion)}</span>
        </div>
      </div>
      <div class="miyoo-header-actions">
        <button type="button" class="miyoo-icon-btn" title="刷新本地画布状态" aria-label="刷新状态" data-action="refresh"${busy ? ' disabled' : ''}>${ICON_REFRESH}</button>
        <button type="button" class="miyoo-icon-btn" title="平滑重启 47631 本地画布服务" aria-label="平滑重启服务" data-action="restart-server"${busy ? ' disabled' : ''}>${ICON_ZAP}</button>
      </div>
    </header>

    ${renderStatusCallouts(vm)}

    <section class="miyoo-card miyoo-card--compact" aria-label="打开画布">
      <div class="miyoo-list">
        <button type="button" class="miyoo-row-btn" data-action="open-orca"${busy ? ' disabled' : ''}>
          <span class="miyoo-row-label">在 Orca 中打开画布</span>
          ${ICON_ARROW_UP_RIGHT}
        </button>
        <button type="button" class="miyoo-row-btn" data-action="open-system"${busy ? ' disabled' : ''}>
          <span class="miyoo-row-label">在浏览器中打开</span>
          ${ICON_ARROW_UP_RIGHT}
        </button>
      </div>
    </section>

    ${kpiHtml}

    <nav class="miyoo-tabs" role="tablist" aria-label="插件视图切换">
      ${tabsHtml}
    </nav>

    <div class="miyoo-tab-panel" role="tabpanel">
      ${tabBody}
    </div>

    <footer class="miyoo-footer">
      <button type="button" class="miyoo-footer-link" data-action="open-external" data-url="${WEBSITE_URL}">
        <span class="miyoo-footer-label">MiYoo Canvas 官网</span>
        <span class="miyoo-footer-right">
          <span class="miyoo-footer-domain">canvas.miyoox.com</span>
          ${ICON_ARROW_UP_RIGHT}
        </span>
      </button>
    </footer>
  `;
}
