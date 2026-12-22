#!/usr/bin/env node
'use strict';
/*
 * Manage back-office logins.
 *   node scripts/users.js list
 *   node scripts/users.js add <username> [--name "Full Name"] [--role backoffice|admin]
 *   node scripts/users.js passwd <username>
 *   node scripts/users.js role <username> <backoffice|admin>
 *   node scripts/users.js disable <username> | enable <username> | remove <username>
 * Passwords are typed at a hidden prompt (or piped in with --password-stdin).
 * Admin accounts can also do all of this from the "Manage users" screen in the app itself.
 */
const readline = require('readline');
const auth = require('../lib/auth');

const [cmd, user, ...rest] = process.argv.slice(2);
const opt = (name) => { const i = rest.indexOf('--' + name); return i >= 0 ? rest[i + 1] : undefined; };
const flag = (name) => rest.includes('--' + name);

function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { rl.output.write(s.includes(question) ? question : s === '\r\n' || s === '\n' ? s : ''); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}
async function readStdin() { let s = ''; for await (const c of process.stdin) s += c; return s.replace(/\r?\n$/, ''); }
async function newPassword(username) {
  if (flag('password-stdin')) return readStdin();
  for (;;) {
    const a = await ask(`New password for ${username}: `, true);
    const prob = auth.passwordProblem(a, username);
    if (prob) { console.log('  ' + prob); continue; }
    const b = await ask('Repeat password: ', true);
    if (a !== b) { console.log('  Passwords did not match.'); continue; }
    return a;
  }
}

(async () => {
  try {
    switch (cmd) {
      case 'list': {
        const users = auth.loadUsers();
        const rows = Object.entries(users);
        if (!rows.length) console.log('No users yet. Add one with: node scripts/users.js add <username>');
        for (const [u, v] of rows) console.log(`${u.padEnd(20)} ${v.role.padEnd(11)} ${v.disabled ? 'DISABLED ' : 'active   '} ${v.name}`);
        break;
      }
      case 'add': {
        if (!user) throw new Error('Usage: node scripts/users.js add <username> [--name "Full Name"] [--role backoffice|admin]');
        const pw = await newPassword(user);
        auth.addUser(user, pw, opt('role') || 'backoffice', opt('name') || '');
        console.log(`Created ${user.toLowerCase()}.`);
        break;
      }
      case 'passwd': {
        if (!user) throw new Error('Usage: node scripts/users.js passwd <username>');
        if (!auth.loadUsers()[user]) throw new Error(`No user "${user}".`);
        auth.setPassword(user, await newPassword(user));
        console.log(`Password changed for ${user}. Any open sessions for this user are signed out.`);
        break;
      }
      case 'role': {
        const newRole = rest[0];
        if (!user || !newRole) throw new Error('Usage: node scripts/users.js role <username> <backoffice|admin>');
        auth.setRole(user, newRole);
        console.log(`Set ${user} to role ${newRole}.`);
        break;
      }
      case 'disable': auth.setDisabled(user, true); console.log(`Disabled ${user}.`); break;
      case 'enable': auth.setDisabled(user, false); console.log(`Enabled ${user}.`); break;
      case 'remove': auth.removeUser(user); console.log(`Removed ${user}.`); break;
      default:
        console.log('Commands: list | add <user> [--name "Full Name"] [--role backoffice|admin] | passwd <user> | role <user> <backoffice|admin> | disable <user> | enable <user> | remove <user>');
    }
  } catch (e) { console.error('Error: ' + e.message); process.exit(1); }
})();
