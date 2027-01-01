// @ts-check
import { randomBytes } from 'node:crypto';
import { ADMIN_PAGE_CSS } from './public-admin-styles.mjs';

/**
 * 渲染公网评审台后台管理页 HTML（零外部依赖、双主题令牌、无边框表面层级、严格 CSP nonce）。
 */
export function renderPublicAdminHtml() {
  const nonce = randomBytes(16).toString('base64');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>公网评审台 · 管理控制台</title>
<style nonce="${nonce}">${ADMIN_PAGE_CSS}</style>
</head>
<body>
  <section id="login-view" class="login-wrap hidden" aria-label="管理员登录">
    <form id="login-form" class="login-card" autocomplete="off">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">M</div>
        <div>
          <h1 class="brand-title">公网评审台</h1>
          <p class="brand-sub">请输入管理员口令进入控制台</p>
        </div>
      </div>
      <div id="login-error" class="error-banner hidden" role="alert"></div>
      <div class="field">
        <label for="admin-token-input">管理员口令</label>
        <input id="admin-token-input" class="input" type="password" autocomplete="current-password" placeholder="输入管理口令" required>
      </div>
      <button id="login-submit" class="btn btn-primary" type="submit">登录</button>
    </form>
  </section>

  <main id="console-view" class="shell hidden">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">M</div>
        <div>
          <h1 class="brand-title">公网评审台</h1>
          <p class="brand-sub" id="updated-at">正在加载运行状态…</p>
        </div>
      </div>
      <div class="topbar-actions">
        <button id="theme-btn" class="btn btn-sm" type="button">深浅主题</button>
        <button id="refresh-btn" class="btn btn-sm" type="button">刷新状态</button>
        <button id="logout-btn" class="btn btn-sm" type="button">退出登录</button>
      </div>
    </header>

    <div id="console-warn" class="warn-banner hidden" role="status"></div>

    <section class="health-grid" aria-label="服务运行健康">
      <article class="stat-card">
        <span class="stat-label">运行版本</span>
        <strong class="stat-value" id="stat-version">--</strong>
        <span class="stat-meta" id="stat-started">--</span>
      </article>
      <article class="stat-card">
        <span class="stat-label">运行时长</span>
        <strong class="stat-value" id="stat-uptime">--</strong>
        <span class="stat-meta" id="stat-project-count">--</span>
      </article>
      <article class="stat-card">
        <span class="stat-label">内存占用</span>
        <strong class="stat-value" id="stat-memory">--</strong>
        <span class="stat-meta" id="stat-heap">--</span>
      </article>
      <article class="stat-card">
        <span class="stat-label">媒体与备份</span>
        <strong class="stat-value" id="stat-storage">--</strong>
        <span class="stat-meta" id="stat-backup">--</span>
      </article>
    </section>

    <section aria-label="已发布评审项目">
      <div class="section-head">
        <h2 class="section-title">已发布项目</h2>
        <span class="chip" id="summary-open-comments">0 条未解决评论</span>
      </div>
      <div id="project-list" class="project-list"></div>
    </section>
  </main>

  <div id="reset-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="reset-modal-title">
    <div class="modal">
      <h3 id="reset-modal-title">重置项目分享口令</h3>
      <p id="reset-modal-desc">重置后，对应的旧口令与已登录访客会话将立即失效。</p>
      <div class="choice-list" role="radiogroup" aria-label="选择重置范围">
        <div class="choice-item" data-target="view" data-selected="false" role="radio" aria-checked="false" tabindex="0">
          <div>
            <div class="choice-title">仅重置只读口令</div>
            <div class="choice-desc">影响 viewToken 与只读访客会话</div>
          </div>
        </div>
        <div class="choice-item" data-target="review" data-selected="false" role="radio" aria-checked="false" tabindex="0">
          <div>
            <div class="choice-title">仅重置评论口令</div>
            <div class="choice-desc">影响 reviewToken 与评论访客会话</div>
          </div>
        </div>
        <div class="choice-item" data-target="both" data-selected="true" role="radio" aria-checked="true" tabindex="0">
          <div>
            <div class="choice-title">全部重置</div>
            <div class="choice-desc">同时轮换只读与评论口令</div>
          </div>
        </div>
      </div>
      <div class="modal-actions">
        <button id="reset-cancel" class="btn btn-sm" type="button">取消</button>
        <button id="reset-confirm" class="btn btn-sm btn-danger" type="button">确认重置</button>
      </div>
    </div>
  </div>

  <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>

<script nonce="${nonce}">
(function () {
  var loginView = document.getElementById('login-view');
  var consoleView = document.getElementById('console-view');
  var loginForm = document.getElementById('login-form');
  var tokenInput = document.getElementById('admin-token-input');
  var loginError = document.getElementById('login-error');
  var loginSubmit = document.getElementById('login-submit');
  var consoleWarn = document.getElementById('console-warn');
  var projectList = document.getElementById('project-list');
  var refreshBtn = document.getElementById('refresh-btn');
  var logoutBtn = document.getElementById('logout-btn');
  var themeBtn = document.getElementById('theme-btn');
  var resetModal = document.getElementById('reset-modal');
  var resetTitle = document.getElementById('reset-modal-title');
  var resetCancel = document.getElementById('reset-cancel');
  var resetConfirm = document.getElementById('reset-confirm');
  var toastEl = document.getElementById('toast');
  var toastTimer = null;
  var resetState = { slug: null, title: '', target: 'both' };

  var savedTheme = null;
  try { savedTheme = localStorage.getItem('miyoo_admin_theme'); } catch (e) {}
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  themeBtn.addEventListener('click', function () {
    var current = document.documentElement.getAttribute('data-theme');
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var next = current ? (current === 'dark' ? 'light' : 'dark') : (prefersDark ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('miyoo_admin_theme', next); } catch (e) {}
  });

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.add('hidden'); }, 2200);
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '--';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + ' MB';
    return (bytes / 1073741824).toFixed(2) + ' GB';
  }

  function formatUptime(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '--';
    var d = Math.floor(sec / 86400);
    var h = Math.floor((sec % 86400) / 3600);
    var m = Math.floor((sec % 3600) / 60);
    if (d > 0) return d + '天 ' + h + '小时';
    if (h > 0) return h + '小时 ' + m + '分';
    return Math.max(1, m) + '分钟';
  }

  function formatTime(iso) {
    if (!iso) return '暂无记录';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '暂无记录' : d.toLocaleString('zh-CN', { hour12: false });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function showLogin(errorText) {
    consoleView.classList.add('hidden');
    loginView.classList.remove('hidden');
    if (errorText) {
      loginError.textContent = errorText;
      loginError.classList.remove('hidden');
    } else {
      loginError.classList.add('hidden');
    }
    tokenInput.focus();
  }

  function showConsole() {
    loginView.classList.add('hidden');
    consoleView.classList.remove('hidden');
    loginError.classList.add('hidden');
  }

  function fallbackCopy(text, label) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('已复制' + label);
    } catch (e) {
      showToast('复制失败，请手动复制');
    }
    document.body.removeChild(ta);
  }

  function copyText(text, label) {
    if (!text) { showToast('当前未配置该分享链接'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast('已复制' + label); })
        .catch(function () { fallbackCopy(text, label); });
    } else {
      fallbackCopy(text, label);
    }
  }

  function upstreamChip(u) {
    var cls = 'chip';
    var suffix = ' · 静态托管';
    if (u.status === 'ok') { cls += ' chip-ok'; suffix = u.latencyMs !== null ? ' · ' + u.latencyMs + 'ms' : ' · 正常'; }
    else if (u.status === 'degraded') { cls += ' chip-warn'; suffix = u.statusCode ? ' · HTTP ' + u.statusCode : ' · 异常'; }
    else if (u.status === 'unreachable') { cls += ' chip-err'; suffix = ' · 不可达'; }
    else { cls += ' chip-info'; }
    var chip = el('span', cls);
    chip.appendChild(el('span', 'dot'));
    chip.appendChild(document.createTextNode((u.label || u.id) + suffix));
    return chip;
  }

  function renderProjects(projects) {
    projectList.innerHTML = '';
    if (!Array.isArray(projects) || projects.length === 0) {
      projectList.appendChild(el('div', 'empty-state', '当前暂无已发布的公网评审项目'));
      document.getElementById('summary-open-comments').textContent = '0 条未解决评论';
      return;
    }
    var totalOpen = 0;
    projects.forEach(function (proj) {
      totalOpen += proj.openCommentCount || 0;
      var card = el('article', 'project-card');
      var head = el('div', 'project-head');
      var left = el('div');
      var titleRow = el('div', 'project-title-row');
      titleRow.appendChild(el('h3', 'project-title', proj.title || proj.slug));
      titleRow.appendChild(el('span', 'chip chip-mono', proj.slug));
      if (typeof proj.boardCount === 'number' && proj.boardCount > 0) {
        titleRow.appendChild(el('span', 'chip', proj.boardCount + ' 个画板'));
      }
      left.appendChild(titleRow);

      var metaRow = el('div', 'project-meta-row');
      metaRow.appendChild(proj.openCommentCount > 0
        ? el('span', 'chip chip-warn', proj.openCommentCount + ' 条未解决')
        : el('span', 'chip chip-ok', '无未解决评论'));
      (proj.upstreams || []).forEach(function (u) { metaRow.appendChild(upstreamChip(u)); });
      left.appendChild(metaRow);
      head.appendChild(left);
      card.appendChild(head);

      if (proj.latestComment) {
        var box = el('div', 'comment-box');
        var cMeta = el('div', 'comment-meta');
        cMeta.appendChild(el('span', '', proj.latestComment.author || '匿名访客'));
        cMeta.appendChild(el('span', '', formatTime(proj.latestComment.createdAt)));
        box.appendChild(cMeta);
        box.appendChild(el('div', 'comment-text', proj.latestComment.text || '（无文本内容）'));
        card.appendChild(box);
      }

      var actionsRow = el('div', 'actions-row');
      var leftActions = el('div', 'actions-group');
      var openLink = el('a', 'btn btn-sm', '打开评审页');
      openLink.href = (proj.shareUrls && proj.shareUrls.openUrl) || ('/' + proj.slug + '/');
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      leftActions.appendChild(openLink);

      var copyViewBtn = el('button', 'btn btn-sm', '复制只读链接');
      copyViewBtn.type = 'button';
      copyViewBtn.disabled = !(proj.shareUrls && proj.shareUrls.viewUrl);
      copyViewBtn.addEventListener('click', function () { copyText(proj.shareUrls && proj.shareUrls.viewUrl, '只读分享链接'); });
      leftActions.appendChild(copyViewBtn);

      var copyReviewBtn = el('button', 'btn btn-sm', '复制评论链接');
      copyReviewBtn.type = 'button';
      copyReviewBtn.disabled = !(proj.shareUrls && proj.shareUrls.reviewUrl);
      copyReviewBtn.addEventListener('click', function () { copyText(proj.shareUrls && proj.shareUrls.reviewUrl, '评论分享链接'); });
      leftActions.appendChild(copyReviewBtn);
      actionsRow.appendChild(leftActions);

      var resetBtn = el('button', 'btn btn-sm btn-danger', '重置口令');
      resetBtn.type = 'button';
      var projTokens = proj.tokens || {};
      resetBtn.disabled = !(projTokens.hasViewToken || projTokens.hasReviewToken);
      resetBtn.addEventListener('click', function () { openResetModal(proj); });
      actionsRow.appendChild(resetBtn);
      card.appendChild(actionsRow);
      projectList.appendChild(card);
    });
    document.getElementById('summary-open-comments').textContent = totalOpen + ' 条未解决评论';
  }

  function renderOverview(data) {
    showConsole();
    document.getElementById('updated-at').textContent = '更新于 ' + formatTime(new Date().toISOString());
    document.getElementById('stat-version').textContent = 'v' + (data.version || '--');
    document.getElementById('stat-started').textContent = '启动于 ' + formatTime(data.startedAt);
    document.getElementById('stat-uptime').textContent = formatUptime(data.uptimeSec);
    document.getElementById('stat-project-count').textContent = (data.projects ? data.projects.length : 0) + ' 个已发布项目';
    document.getElementById('stat-memory').textContent = formatBytes(data.memory && data.memory.rssBytes);
    document.getElementById('stat-heap').textContent = '堆占用 ' + formatBytes(data.memory && data.memory.heapUsedBytes);
    var storage = data.storage || {};
    document.getElementById('stat-storage').textContent = (storage.mediaFileCount || 0) + ' 个附件 · ' + formatBytes(storage.mediaTotalBytes || 0);
    document.getElementById('stat-backup').textContent = storage.lastBackupAt ? ('最近同步 ' + formatTime(storage.lastBackupAt)) : '暂无同步记录';
    if (data.configPersisted === false) {
      consoleWarn.textContent = '当前未绑定持久化 cloud-config.json 文件，口令重置仅在本次进程运行期间生效。';
      consoleWarn.classList.remove('hidden');
    } else {
      consoleWarn.classList.add('hidden');
    }
    renderProjects(data.projects || []);
  }

  async function loadOverview() {
    refreshBtn.disabled = true;
    try {
      var res = await fetch('/api/admin/overview', { credentials: 'same-origin' });
      if (res.status === 401 || res.status === 403) { showLogin(''); return; }
      if (!res.ok) { showToast('加载状态失败（HTTP ' + res.status + '）'); return; }
      renderOverview(await res.json());
    } catch (e) {
      showToast('网络异常，无法连接评审台');
    } finally {
      refreshBtn.disabled = false;
    }
  }

  loginForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var token = tokenInput.value.trim();
    if (!token) return;
    loginSubmit.disabled = true;
    loginError.classList.add('hidden');
    try {
      var res = await fetch('/api/admin/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token }),
      });
      if (res.status === 429) { showLogin('请求过于频繁，请稍后再试'); return; }
      if (!res.ok) { showLogin('管理员口令无效'); return; }
      tokenInput.value = '';
      await loadOverview();
    } catch (err) {
      showLogin('网络异常，请重试');
    } finally {
      loginSubmit.disabled = false;
    }
  });

  logoutBtn.addEventListener('click', async function () {
    logoutBtn.disabled = true;
    try { await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) {}
    logoutBtn.disabled = false;
    showLogin('');
  });

  refreshBtn.addEventListener('click', loadOverview);

  function setModalTarget(target) {
    resetState.target = target;
    resetModal.querySelectorAll('.choice-item').forEach(function (item) {
      var active = item.getAttribute('data-target') === target;
      item.setAttribute('data-selected', active ? 'true' : 'false');
      item.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }

  resetModal.querySelectorAll('.choice-item').forEach(function (item) {
    item.addEventListener('click', function () {
      if (item.classList.contains('hidden')) return;
      setModalTarget(item.getAttribute('data-target'));
    });
    item.addEventListener('keydown', function (e) {
      if (item.classList.contains('hidden')) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setModalTarget(item.getAttribute('data-target')); }
    });
  });

  function openResetModal(proj) {
    var tokens = proj.tokens || {};
    var hasView = Boolean(tokens.hasViewToken);
    var hasReview = Boolean(tokens.hasReviewToken);
    if (!hasView && !hasReview) {
      showToast('该项目未配置可重置的分享口令');
      return;
    }
    resetState.slug = proj.slug;
    resetState.title = proj.title || proj.slug;
    resetTitle.textContent = '重置「' + resetState.title + '」分享口令';
    resetModal.querySelectorAll('.choice-item').forEach(function (item) {
      var t = item.getAttribute('data-target');
      var show = (t === 'view' && hasView) || (t === 'review' && hasReview) || (t === 'both' && hasView && hasReview);
      item.classList.toggle('hidden', !show);
    });
    setModalTarget(hasView && hasReview ? 'both' : (hasView ? 'view' : 'review'));
    resetModal.classList.remove('hidden');
  }

  function closeResetModal() {
    resetModal.classList.add('hidden');
    resetState.slug = null;
  }

  resetCancel.addEventListener('click', closeResetModal);
  resetModal.addEventListener('click', function (e) { if (e.target === resetModal) closeResetModal(); });

  resetConfirm.addEventListener('click', async function () {
    if (!resetState.slug) return;
    resetConfirm.disabled = true;
    try {
      var res = await fetch('/api/admin/projects/' + encodeURIComponent(resetState.slug) + '/reset-token', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: resetState.target }),
      });
      if (res.status === 401 || res.status === 403) { closeResetModal(); showLogin('登录已过期，请重新登录'); return; }
      if (!res.ok) { showToast('重置失败（HTTP ' + res.status + '）'); return; }
      closeResetModal();
      showToast('口令已重置，旧链接已即时失效');
      await loadOverview();
    } catch (e) {
      showToast('重置请求失败，请重试');
    } finally {
      resetConfirm.disabled = false;
    }
  });

  loadOverview();
})();
</script>
</body>
</html>`;
  return {
    html,
    csp: `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
  };
}
