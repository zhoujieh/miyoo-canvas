const { publish } = window.s1dBridge;
const params = new URLSearchParams(location.search);
const path = location.pathname;
if (params.has('cleanup')) {
  publish('cleanup', true);
} else {
  // Ordinary S0-b write versus an explicit app-side opt-in.
  const marker = path.split('/')[2];
  document.cookie = 'pref=' + marker + '; Path=' + path + (params.has('explicit') ? '; SameSite=None; Secure' : '');
  const docNames = document.cookie.split(';').map(pair => pair.trim().split('='))
    .filter(([name, value]) => (name === 'sid' || name === 'pref') && value === marker)
    .map(([name]) => name).sort();
  const network = await (await fetch('whoami')).json();
  publish('cookie', { docNames, network, navigationSite: window.s1dSite, secure: isSecureContext });
}
