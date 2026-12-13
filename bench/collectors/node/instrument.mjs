/**
 * Instrumente un fichier JavaScript/ESM pour tracer les lignes exécutées sans décaler les numéros de lignes.
 * Aucun retour à la ligne n'est ajouté : la correspondance ligne instrumentée ↔ ligne source reste 1 pour 1.
 */
const acorn = await import('./acorn.mjs').catch(() => import('acorn'));

const SKIP_STATEMENT_TYPES = new Set([
  'EmptyStatement',
  'FunctionDeclaration',
  'ClassDeclaration',
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportDefaultDeclaration',
  'ExportAllDeclaration',
]);

function walkChildren(node, visit) {
  if (!node || typeof node !== 'object') return;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') visit(item);
      }
    } else if (val && typeof val.type === 'string') {
      visit(val);
    }
  }
}

/**
 * Retourne le code source instrumenté appelant `globalThis.__ctbCov(fileId, line)` sur chaque instruction/branche.
 * Si le fichier ne peut pas être parsé par Acorn, retourne `null`.
 */
export function instrumentSource(source, fileId, sourceType = 'module') {
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true });
  } catch {
    try {
      ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType: sourceType === 'module' ? 'script' : 'module',
        locations: true,
        allowHashBang: true,
      });
    } catch {
      return null;
    }
  }

  /** @type {{ pos: number; kind: 'open' | 'close'; spanLen: number; seq: number; text: string }[]} */
  const edits = [];
  let seq = 0;

  const probe = (line) => `globalThis.__ctbCov(${fileId},${line})`;

  const addPrefix = (node, line) => {
    edits.push({ pos: node.start, kind: 'open', spanLen: node.end - node.start, seq: seq++, text: `${probe(line)};` });
  };

  const wrapBlock = (node, line) => {
    const spanLen = node.end - node.start;
    const s = seq++;
    edits.push({ pos: node.start, kind: 'open', spanLen, seq: s, text: `{${probe(line)};` });
    edits.push({ pos: node.end, kind: 'close', spanLen, seq: s, text: '}' });
  };

  const wrapExpr = (node, line) => {
    const spanLen = node.end - node.start;
    const s = seq++;
    edits.push({ pos: node.start, kind: 'open', spanLen, seq: s, text: `(${probe(line)},(` });
    edits.push({ pos: node.end, kind: 'close', spanLen, seq: s, text: '))' });
  };

  const wrappedSingle = new WeakSet();

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'Program' || node.type === 'BlockStatement') {
      for (const stmt of node.body) {
        if (!SKIP_STATEMENT_TYPES.has(stmt.type) && !wrappedSingle.has(stmt)) {
          addPrefix(stmt, stmt.loc.start.line);
        }
        visit(stmt);
      }
      return;
    }

    if (node.type === 'SwitchCase') {
      for (const stmt of node.consequent) {
        if (!SKIP_STATEMENT_TYPES.has(stmt.type) && !wrappedSingle.has(stmt)) {
          addPrefix(stmt, stmt.loc.start.line);
        }
        visit(stmt);
      }
      if (node.test) visit(node.test);
      return;
    }

    if (node.type === 'IfStatement') {
      visit(node.test);
      if (node.consequent.type !== 'BlockStatement' && node.consequent.type !== 'EmptyStatement') {
        wrappedSingle.add(node.consequent);
        wrapBlock(node.consequent, node.consequent.loc.start.line);
      }
      visit(node.consequent);
      if (node.alternate) {
        if (node.alternate.type !== 'BlockStatement' && node.alternate.type !== 'EmptyStatement') {
          wrappedSingle.add(node.alternate);
          wrapBlock(node.alternate, node.alternate.loc.start.line);
        }
        visit(node.alternate);
      }
      return;
    }

    if (
      node.type === 'ForStatement' ||
      node.type === 'ForInStatement' ||
      node.type === 'ForOfStatement' ||
      node.type === 'WhileStatement' ||
      node.type === 'DoWhileStatement'
    ) {
      if (node.init) visit(node.init);
      if (node.left) visit(node.left);
      if (node.right) visit(node.right);
      if (node.test) visit(node.test);
      if (node.update) visit(node.update);
      if (node.body && node.body.type !== 'BlockStatement' && node.body.type !== 'EmptyStatement') {
        wrappedSingle.add(node.body);
        wrapBlock(node.body, node.body.loc.start.line);
      }
      visit(node.body);
      return;
    }

    if (node.type === 'ArrowFunctionExpression' && node.expression && node.body) {
      wrapExpr(node.body, node.body.loc.start.line);
      visit(node.body);
      return;
    }

    if (node.type === 'ConditionalExpression') {
      visit(node.test);
      wrapExpr(node.consequent, node.consequent.loc.start.line);
      visit(node.consequent);
      wrapExpr(node.alternate, node.alternate.loc.start.line);
      visit(node.alternate);
      return;
    }

    walkChildren(node, visit);
  };

  visit(ast);
  if (!edits.length) return source;

  // Tri déterministe pour appliquer les insertions en un seul passage de la fin vers le début.
  // À une même position :
  // - en ordre gauche→droite : les fermetures (`close`) précèdent les ouvertures (`open`),
  // - parmi les fermetures : la portée la plus courte (interne) ferme en premier,
  // - parmi les ouvertures : la portée la plus longue (externe) ouvre en premier.
  edits.sort((a, b) => {
    if (a.pos !== b.pos) return a.pos - b.pos;
    if (a.kind !== b.kind) return a.kind === 'close' ? -1 : 1;
    if (a.kind === 'close') return a.spanLen - b.spanLen || b.seq - a.seq;
    return b.spanLen - a.spanLen || a.seq - b.seq;
  });

  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.pos > cursor) {
      out += source.slice(cursor, edit.pos);
      cursor = edit.pos;
    }
    out += edit.text;
  }
  out += source.slice(cursor);
  return out;
}
