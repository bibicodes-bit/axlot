// Runs before the page is drawn, so a dark page never flashes white first.
(() => {
  const root = document.documentElement, device = matchMedia('(prefers-color-scheme: dark)');
  const read = () => { try { const v = localStorage.getItem('axlot-theme'); return v === 'light' || v === 'dark' ? v : 'device'; } catch { return 'device'; } };
  const apply = () => {
    const choice = read(), dark = choice === 'dark' || (choice === 'device' && device.matches);
    root.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name=theme-color]').content = dark ? '#0d1a1d' : '#edf4f3';
    const b = document.getElementById('theme'), label = dark ? 'Switch to light mode' : 'Switch to dark mode';
    if (b) { b.setAttribute('aria-label', label); b.title = label; }
    for (const x of document.querySelectorAll('.themes [data-theme-set]')) x.setAttribute('aria-pressed', String(x.dataset.themeSet === choice));
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('#theme,[data-theme-set]');
    if (!b) return;
    const v = b.id === 'theme' ? (root.dataset.theme === 'dark' ? 'light' : 'dark') : b.dataset.themeSet;
    try { if (v === 'device') localStorage.removeItem('axlot-theme'); else localStorage.setItem('axlot-theme', v); } catch { root.dataset.theme = v; return; }
    apply();
  });
  device.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', apply);
  addEventListener('axlot:render', apply);
  apply();
})();
