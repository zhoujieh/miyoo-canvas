// 零依赖确定性组件舞台基座（纯原生 ESM，同进程直接驱动真实组件，零 postMessage）

const VALID_STAGE_TONES = new Set(['default', 'pure', 'soft', 'warm', 'cool', 'sage']);

function normalizeStageTone(raw) {
  return typeof raw === 'string' && VALID_STAGE_TONES.has(raw) ? raw : null;
}

function applyStageAppearance(stage, theme, tone) {
  stage.dataset.theme = theme;
  stage.dataset.tone = tone;
  if (typeof document !== 'undefined' && document.documentElement) {
    if (document.documentElement.style) {
      document.documentElement.style.colorScheme = theme;
    }
    if (document.documentElement.dataset) {
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.canvasBg = tone;
    }
  }
}

function bindStageThemeListener(stage) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onMessage = event => {
    const data = event?.data;
    if (!data || typeof data !== 'object' || data.type !== 'miyoo-stage:theme') return;
    const nextTheme = data.theme === 'dark' || data.theme === 'light'
      ? data.theme
      : (stage.dataset.theme === 'dark' ? 'dark' : 'light');
    const nextTone = normalizeStageTone(data.tone) || stage.dataset.tone || 'default';
    applyStageAppearance(stage, nextTheme, nextTone);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}

/**
 * 解析舞台 URL 查询参数：`?c=<storyId>&variant=<id>&theme=<light|dark>&tone=<default|pure|soft|warm|cool|sage>`
 * @param {string} [search]
 */
export function parseStageParams(search = '') {
  const query = typeof search === 'string'
    ? search
    : (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  const rawTheme = params.get('theme');
  return {
    storyId: (params.get('c') || '').trim() || null,
    variant: (params.get('variant') || '').trim() || null,
    theme: rawTheme === 'dark' || rawTheme === 'light' ? rawTheme : null,
    tone: normalizeStageTone(params.get('tone')),
  };
}

function normalizeStories(stories) {
  if (Array.isArray(stories)) {
    return new Map(stories.filter(s => s && s.id).map(s => [s.id, s]));
  }
  if (stories && typeof stories === 'object') {
    return new Map(Object.entries(stories).filter(([, s]) => Boolean(s)).map(([id, s]) => [id, { id, ...s }]));
  }
  return new Map();
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  }
  const ta = createEl('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  return ok;
}

function isEmbeddedStage(search = '') {
  const query = typeof search === 'string' && search.startsWith('?') ? search.slice(1) : (search || '');
  const params = new URLSearchParams(query);
  if (params.get('embed') === '1') return true;
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

function buildStageControls(controls, state, onTrigger) {
  const controlSyncers = [];
  const bar = createEl('div', 'miyoo-stage-controls');
  for (const ctrl of controls) {
    if (!ctrl || !ctrl.type) continue;
    const group = createEl('div', 'miyoo-stage-control');
    if (ctrl.label && ctrl.type !== 'action') {
      group.appendChild(createEl('span', 'miyoo-stage-label', ctrl.label));
    }
    if (ctrl.type === 'enum' && Array.isArray(ctrl.options)) {
      const seg = createEl('div', 'miyoo-stage-seg');
      const syncSeg = () => {
        for (const btn of seg.querySelectorAll('button')) {
          btn.dataset.active = btn.dataset.value === String(state[ctrl.key]) ? 'true' : 'false';
        }
      };
      for (const opt of ctrl.options) {
        const value = typeof opt === 'object' ? opt.value : opt;
        const label = typeof opt === 'object' ? (opt.label ?? opt.value) : opt;
        const btn = createEl('button', 'miyoo-stage-seg-btn', label);
        btn.type = 'button';
        btn.dataset.value = String(value);
        btn.addEventListener('click', () => {
          state[ctrl.key] = value;
          syncSeg();
          onTrigger(ctrl.key);
        });
        seg.appendChild(btn);
      }
      syncSeg();
      controlSyncers.push(syncSeg);
      group.appendChild(seg);
    } else if (ctrl.type === 'boolean') {
      const btn = createEl('button', 'miyoo-stage-toggle');
      btn.type = 'button';
      const syncBool = () => {
        const on = Boolean(state[ctrl.key]);
        btn.dataset.active = on ? 'true' : 'false';
        btn.textContent = on ? (ctrl.onLabel || '开') : (ctrl.offLabel || '关');
      };
      btn.addEventListener('click', () => {
        state[ctrl.key] = !state[ctrl.key];
        syncBool();
        onTrigger(ctrl.key);
      });
      syncBool();
      controlSyncers.push(syncBool);
      group.appendChild(btn);
    } else if (ctrl.type === 'text') {
      const input = createEl('input', 'miyoo-stage-input');
      input.type = 'text';
      const syncText = () => {
        input.value = state[ctrl.key] == null ? '' : String(state[ctrl.key]);
      };
      syncText();
      controlSyncers.push(syncText);
      if (ctrl.placeholder) input.placeholder = ctrl.placeholder;
      input.addEventListener('input', () => {
        state[ctrl.key] = input.value;
        onTrigger(ctrl.key);
      });
      group.appendChild(input);
    } else if (ctrl.type === 'action') {
      const btn = createEl('button', 'miyoo-stage-action', ctrl.label || '触发');
      btn.type = 'button';
      btn.addEventListener('click', () => onTrigger(ctrl.key || ctrl.id || ctrl.label || 'action'));
      group.appendChild(btn);
    }
    bar.appendChild(group);
  }
  return {
    bar,
    syncControls() {
      for (const sync of controlSyncers) sync();
    },
  };
}

/**
 * 挂载极简居中展示舞台与底部核心旋钮条（建议 ≤ 5 个旋钮，零顶部导航栏、零调试日志）
 * @param {{ root: HTMLElement, stories: any, defaultStory?: string }} options
 */
export function mountMiyooStage({ root, stories, defaultStory = '' }) {
  if (!root) throw new Error('mountMiyooStage: root 不能为空');
  const storyMap = normalizeStories(stories);
  const params = parseStageParams(typeof window !== 'undefined' ? window.location.search : '');
  const activeId = (params.storyId && storyMap.has(params.storyId))
    ? params.storyId
    : (defaultStory && storyMap.has(defaultStory) ? defaultStory : storyMap.keys().next().value);
  const story = activeId ? storyMap.get(activeId) : null;

  root.innerHTML = '';
  const stage = createEl('div', 'miyoo-stage');
  const theme = params.theme || 'light';
  const tone = params.tone || 'default';
  applyStageAppearance(stage, theme, tone);
  const unbindTheme = bindStageThemeListener(stage);
  if (isEmbeddedStage(typeof window !== 'undefined' ? window.location.search : '')) {
    stage.dataset.embed = 'true';
  }

  if (!story) {
    const empty = createEl('div', 'miyoo-stage-empty', '未找到对应组件舞台');
    stage.appendChild(empty);
    root.appendChild(stage);
    return {
      destroy: () => {
        unbindTheme();
        root.innerHTML = '';
      },
    };
  }

  const canvas = createEl('main', 'miyoo-stage-canvas');
  const mountEl = createEl('div', 'miyoo-stage-mount');
  canvas.appendChild(mountEl);
  stage.appendChild(canvas);

  const variantPatch = params.variant && story.variants?.[params.variant] ? story.variants[params.variant] : {};
  const state = { ...(story.defaultState || {}), ...variantPatch };
  const controls = Array.isArray(story.controls) ? story.controls.slice(0, 5) : [];

  const codeTextEl = createEl('code', 'miyoo-stage-code-text');
  const codeWrap = createEl('div', 'miyoo-stage-code');
  const copyBtn = createEl('button', 'miyoo-stage-copy-btn', '复制');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    const text = codeTextEl.textContent || '';
    if (!text) return;
    await copyText(text);
    copyBtn.textContent = '已复制';
    setTimeout(() => { copyBtn.textContent = '复制'; }, 1400);
  });
  codeWrap.append(codeTextEl, copyBtn);

  let resizeObserver = null;
  let lastNotifiedHeight = 0;
  const shouldNotifyParent = stage.dataset.embed === 'true'
    && typeof window !== 'undefined'
    && window.parent
    && window.parent !== window;

  function notifyHeight() {
    if (!shouldNotifyParent || typeof stage.getBoundingClientRect !== 'function') return;
    const rawHeight = stage.getBoundingClientRect().height;
    if (!Number.isFinite(rawHeight) || rawHeight <= 0) return;
    const height = Math.ceil(rawHeight);
    if (height <= 0 || height === lastNotifiedHeight) return;
    lastNotifiedHeight = height;
    window.parent.postMessage({ type: 'miyoo-stage:resize', height }, '*');
  }

  function renderStory(trigger = null) {
    if (typeof story.render === 'function') {
      try {
        story.render(mountEl, { ...state }, { trigger });
      } catch (err) {
        mountEl.innerHTML = '';
        const message = err instanceof Error ? (err.message || err.name) : String(err ?? '未知错误');
        const errorEl = createEl('div', 'miyoo-stage-error', `组件渲染异常：${message}`);
        errorEl.setAttribute('role', 'alert');
        mountEl.appendChild(errorEl);
      }
    }
    if (typeof story.code === 'function') {
      try {
        const snippet = String(story.code({ ...state }) || '').trim();
        codeTextEl.textContent = snippet;
        codeWrap.hidden = !snippet;
      } catch {
        codeTextEl.textContent = '';
        codeWrap.hidden = true;
      }
    } else {
      codeWrap.hidden = true;
    }
    notifyHeight();
  }

  let syncControls = () => {};
  const dock = createEl('footer', 'miyoo-stage-dock');
  if (controls.length > 0) {
    const built = buildStageControls(controls, state, renderStory);
    syncControls = built.syncControls;
    dock.appendChild(built.bar);
  }
  dock.appendChild(codeWrap);
  if (controls.length > 0 || typeof story.code === 'function') stage.appendChild(dock);

  root.appendChild(stage);
  renderStory(null);
  if (shouldNotifyParent) {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => notifyHeight());
    } else {
      notifyHeight();
    }
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => notifyHeight());
      resizeObserver.observe(stage);
    }
  }
  return {
    setState(patch = {}) {
      Object.assign(state, patch);
      syncControls();
      renderStory(null);
    },
    destroy() {
      unbindTheme();
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      root.innerHTML = '';
    },
  };
}
