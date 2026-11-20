const fs = require('node:fs');
const path = require('node:path');
const { pool } = require('../db');

const featuresDir = path.join(__dirname, '..', 'features');
const publicDir = path.join(__dirname, '..', 'public');

const schemas = new Map();
let state = { features: [], routes: [] };
let syncing = Promise.resolve();

function featureNames() {
  if (!fs.existsSync(featuresDir)) return [];
  return fs
    .readdirSync(featuresDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

async function applySchema(name) {
  const file = path.join(featuresDir, name, 'schema.sql');
  if (!fs.existsSync(file)) return;
  const sql = fs.readFileSync(file, 'utf8');
  if (schemas.get(name) === sql) return;
  await pool.query(sql);
  schemas.set(name, sql);
}

function compileRoute(feature, key, handler) {
  const [method, pattern] = key.trim().split(/\s+/);
  const segments = pattern.split('/').filter(Boolean);
  return { feature, key: `${method} ${pattern}`, method, segments, handler };
}

function moreSpecific(a, b) {
  for (let i = 0; i < Math.min(a.segments.length, b.segments.length); i++) {
    const aParam = a.segments[i].startsWith(':');
    const bParam = b.segments[i].startsWith(':');
    if (aParam !== bParam) return aParam ? 1 : -1;
  }
  return 0;
}

async function load() {
  const features = [];
  const routes = [];
  for (const name of featureNames()) {
    await applySchema(name);
    const file = path.join(featuresDir, name, 'routes.js');
    const definition = fs.existsSync(file) ? require(file) : {};
    features.push({ name, ...definition });
    for (const [key, handler] of Object.entries(definition.routes || {})) {
      const route = compileRoute(name, key, handler);
      const taken = routes.find((other) => other.key === route.key);
      if (taken) throw new Error(`Route ${route.key} déclarée par ${taken.feature} et par ${name}.`);
      routes.push(route);
    }
  }
  routes.sort(moreSpecific);
  state = { features, routes };
}

function sync() {
  syncing = syncing.catch(() => {}).then(load);
  return syncing;
}

function match(method, pathname) {
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  for (const route of state.routes) {
    if (route.method !== method || route.segments.length !== parts.length) continue;
    const params = {};
    const ok = route.segments.every((segment, i) => {
      if (segment.startsWith(':')) {
        params[segment.slice(1)] = parts[i];
        return true;
      }
      return segment === parts[i];
    });
    if (ok) return { route, params };
  }
  return undefined;
}

function links(slot, params) {
  return state.features.flatMap((feature) =>
    (feature.links || []).filter((link) => link.slot === slot).map((link) => ({ label: link.label, href: link.href(params) })),
  );
}

function pageScripts(pageName) {
  return state.features.flatMap((feature) =>
    (feature.scripts || []).filter((script) => script.page === pageName).map((script) => `/static/${feature.name}/${script.src}`),
  );
}

function styles() {
  return featureNames().flatMap((name) => {
    const dir = path.join(publicDir, name);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((file) => file.endsWith('.css') && !file.startsWith('.'))
      .sort()
      .map((file) => `/static/${name}/${file}`);
  });
}

module.exports = { sync, match, links, pageScripts, styles };
