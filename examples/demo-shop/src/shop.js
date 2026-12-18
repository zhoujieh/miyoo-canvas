(() => {
  const params = new URLSearchParams(location.search);
  const theme = params.get('theme');
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme;
  }
  window.addEventListener('miyoo:theme', event => {
    document.documentElement.dataset.theme = event.detail?.theme === 'dark' ? 'dark' : 'light';
  });

  document.addEventListener('DOMContentLoaded', () => {
    const next = document.querySelector('[data-testid="next-layer"]');
    if (next) {
      const level = Math.max(2, Number(params.get('level')) || 2);
      const token = params.get('token');
      next.href = '/product.html?level=' + (level + 1) + (token ? '&token=' + encodeURIComponent(token) : '');
    }
  });

  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    if (target.closest('[data-back]')) {
      history.back();
      return;
    }

    const step = target.closest('[data-step]');
    if (step) {
      const output = step.parentElement?.querySelector('output');
      if (output) {
        const next = Math.max(1, Number(output.textContent) + Number(step.dataset.step));
        output.textContent = String(next);
      }
      return;
    }

    const toggle = target.closest('[data-chip-group] [aria-pressed]');
    if (toggle) {
      const group = toggle.closest('[data-chip-group]');
      group?.querySelectorAll('[aria-pressed]').forEach(btn => {
        btn.setAttribute('aria-pressed', btn === toggle ? 'true' : 'false');
      });
      return;
    }

    const radio = target.closest('[data-radio-group] [role="radio"]');
    if (radio) {
      const group = radio.closest('[data-radio-group]');
      group?.querySelectorAll('[role="radio"]').forEach(item => {
        item.setAttribute('aria-checked', item === radio ? 'true' : 'false');
      });
    }
  });
})();
