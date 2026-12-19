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
    if (target?.closest('[data-back]')) history.back();
  });
})();
