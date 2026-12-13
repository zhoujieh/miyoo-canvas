(() => {
  const theme = new URLSearchParams(location.search).get('theme');
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  window.addEventListener('miyoo:theme', event => {
    document.documentElement.dataset.theme = event.detail?.theme === 'dark' ? 'dark' : 'light';
  });
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('[data-back]')) history.back();
    const step = target.closest('[data-step]');
    if (step) {
      const output = step.parentElement.querySelector('output');
      const next = Math.max(1, Number(output.textContent) + Number(step.dataset.step));
      output.textContent = String(next);
    }
    const chip = target.closest('.chips .chip');
    if (chip) {
      chip.parentElement.querySelectorAll('.chip').forEach(item => item.classList.toggle('on', item === chip));
    }
  });
})();
