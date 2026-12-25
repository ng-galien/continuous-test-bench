/** Thème de l'écran : clair, sombre, ou celui du système tant que rien n'est choisi. */
const KEY = 'ctb.theme';
const SUN = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="3.4"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"/></svg>';
const MOON = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 11.6A6.6 6.6 0 0 1 8.4 4a6.6 6.6 0 1 0 7.6 7.6z"/></svg>';

const root = document.documentElement;
const dark = () => root.dataset.theme === 'dark' || (root.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);

function paint(button: HTMLElement) {
  const on = dark();
  button.innerHTML = on ? SUN : MOON;
  button.setAttribute('aria-label', on ? 'Thème clair' : 'Thème sombre');
  button.setAttribute('aria-pressed', String(on));
}

const button = document.getElementById('theme-toggle');
if (button) {
  paint(button);
  button.addEventListener('click', () => {
    const next = dark() ? 'light' : 'dark';
    root.dataset.theme = next;
    try { localStorage.setItem(KEY, next); } catch { /* stockage fermé : le choix vaut pour la page */ }
    paint(button);
    window.dispatchEvent(new Event('ctb:theme'));
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => paint(button));
}
