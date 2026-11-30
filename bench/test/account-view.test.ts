import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountLine, accountLogin } from '../src/account-view.ts';

test('ligne d\'un compte : façon de connexion et adresse réduite, sans aucune valeur secrète', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-accounts-'));
  const accounts = path.join(dir, 'accounts.json');
  fs.writeFileSync(
    accounts,
    JSON.stringify({
      admin: { oauth: { grant: 'password', token: 'https://u:p@127.0.0.1:1/token?k=v#f', client: 'c', secret: '${SECRET}' } },
      nav: { browser: [{ goto: '/connexion?token=abc' }, { fill: { label: 'Mot de passe', value: 'pw' } }] },
      cle: { token: '${CLE}', header: 'X-Api-Key' },
    }),
  );
  const contract = { accounts };
  const admin = accountLine('admin', accountLogin(contract, 'admin'));
  const nav = accountLine('nav', accountLogin(contract, 'nav'));
  const cle = accountLine('cle', accountLogin(contract, 'cle'));
  assert.equal(admin, 'admin, OAuth 2, password, https://127.0.0.1:1/token, paramètres masqués');
  assert.equal(nav, 'nav, connexion de navigateur, /connexion, paramètres masqués');
  assert.equal(cle, 'cle, jeton fixe, en-tête X-Api-Key');
  for (const secret of [':p@', 'k=v', '#f', 'abc', 'pw', 'SECRET', 'CLE']) assert.ok(![admin, nav, cle].some((l) => l.includes(secret)), secret);
  assert.equal(accountLine('x', accountLogin(null, 'x')), 'x');
  fs.rmSync(dir, { recursive: true, force: true });
});
