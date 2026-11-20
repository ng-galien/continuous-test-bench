const { escapeHtml, sendHtml } = require('./http');
const features = require('./features');

function nav(slot, params) {
  const found = features.links(slot, params);
  if (!found.length) return '';
  return `<nav>${found.map((link) => `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`).join('\n')}</nav>`;
}

function page({ name, title, body, script }) {
  const styles = ['/static/style.css', ...features.styles()];
  const scripts = [script, ...features.pageScripts(name)].filter(Boolean);
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${styles.map((href) => `<link rel="stylesheet" href="${href}">`).join('\n')}
</head>
<body>
<main>
${body}
</main>
${scripts.map((src) => `<script type="module" src="${src}"></script>`).join('\n')}
</body>
</html>`;
}

function render(res, options) {
  sendHtml(res, page(options));
}

module.exports = { nav, render };
