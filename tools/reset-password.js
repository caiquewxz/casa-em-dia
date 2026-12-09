'use strict';

/**
 * Redefine a senha de uma pessoa direto no banco JSON.
 *
 * Uso:
 *   node tools/reset-password.js <usuario> <nova-senha>
 *
 * Útil quando o administrador esquece a senha e não há outro admin ativo.
 * Todas as sessões abertas daquela pessoa são encerradas.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
const username = args[0];
const password = args[1];

if (!username || !password) {
  console.error('Uso: node tools/reset-password.js <usuario> <nova-senha>');
  process.exit(1);
}

if (password.length < 6) {
  console.error('A nova senha precisa ter pelo menos 6 caracteres.');
  process.exit(1);
}

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const LOCK_FILE = path.join(DATA_DIR, '.server.pid');

// O servidor mantém o banco em memória e regrava o arquivo. Se ele estiver
// rodando, a alteração seria perdida — então exigimos que esteja parado.
if (fs.existsSync(LOCK_FILE)) {
  const raw = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  const pid = Number.parseInt(raw, 10);
  let running = false;

  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      running = true;
    } catch (error) {
      running = error.code === 'EPERM';
    }
  }

  if (running) {
    console.error(`O servidor do Casa em Dia está rodando${pid ? ` (PID ${pid})` : ''}.`);
    console.error('Pare o servidor com Ctrl+C e rode este script de novo.');
    process.exit(1);
  }

  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {
    /* bloqueio antigo, segue em frente */
  }
}

if (!fs.existsSync(DB_FILE)) {
  console.error(`Banco não encontrado em ${DB_FILE}.`);
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const user = (db.users || []).find(
  (item) => String(item.username).toLowerCase() === String(username).toLowerCase(),
);

if (!user) {
  console.error(`Usuário "${username}" não encontrado.`);
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(password, salt, 64).toString('hex');
user.salt = salt;
user.hash = hash;

const before = (db.sessions || []).length;
db.sessions = (db.sessions || []).filter((session) => session.userId !== user.id);

const temp = `${DB_FILE}.tmp`;
fs.writeFileSync(temp, JSON.stringify(db, null, 2), 'utf8');
fs.renameSync(temp, DB_FILE);

console.log(`Senha de "${user.displayName || user.username}" (@${user.username}) redefinida.`);
console.log(`Sessões encerradas: ${before - db.sessions.length}.`);
