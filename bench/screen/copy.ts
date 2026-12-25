/** Bouton « copier » : pose dans le presse-papiers le texte porté par data-copy, et montre une coche le temps de le dire. */
const DONE = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8"/></svg>';

async function write(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
  }
}

document.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-copy]') : null;
  if (!button) return;
  event.preventDefault();
  const before = button.innerHTML;
  void write(button.dataset.copy || '').then((done) => {
    if (!done) return;
    button.innerHTML = DONE;
    button.classList.add('copied');
    setTimeout(() => {
      button.innerHTML = before;
      button.classList.remove('copied');
    }, 1400);
  });
});
