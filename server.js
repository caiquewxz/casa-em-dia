'use strict';

/**
 * Casa em Dia — servidor.
 *
 * Páginas:
 *   /                  login
 *   /admin/            painel do administrador
 *   /usuario/          painel do usuário comum
 *   /criar-admin/      cadastro de administrador (oculto, sem link no site)
 *   /criar-usuario/    cadastro de usuário comum (oculto, sem link no site)
 *
 * As duas páginas de cadastro respondem 404 para quem não tem permissão.
 * /criar-admin/ funciona sem login apenas enquanto não existe nenhum usuário
 * (primeiro acesso). Depois disso, exige sessão de administrador.
 *
 * Node.js puro, sem dependências. Dados em data/db.json.
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  localDateKey,
  isValidDateKey,
  parseTime,
  deadlineFor,
  nextMidnight,
  isExcluded,
  startDateFor,
  occurrenceFor,
  completionFor,
  previousOccurrenceFor,
  missedOccurrencesFor,
} = require('./lib/recurrence');

// ─────────────────────────────────────────────────────────────
// Configuração
// ─────────────────────────────────────────────────────────────
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const VIEWS_DIR = path.join(ROOT, 'views');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const LOCK_FILE = path.join(DATA_DIR, '.server.pid');
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || process.env.IP || '0.0.0.0';
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1_000_000;
const MIN_PASSWORD_LENGTH = 6;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_LOCK_MS = 5 * 60 * 1000;

const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
].join('; ');

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.webmanifest', 'application/manifest+json'],
  ['.woff2', 'font/woff2'],
]);

// ─────────────────────────────────────────────────────────────
// Utilidades
// ─────────────────────────────────────────────────────────────
const nowIso = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const text = (value) => String(value == null ? '' : value).trim();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new HttpError(status, message);
}

// ─────────────────────────────────────────────────────────────
// Banco de dados (JSON + escrita atômica)
// ─────────────────────────────────────────────────────────────
const emptyDb = () => ({ version: 1, users: [], sessions: [], tasks: [] });

function normalizeStoredRecurrence(raw, createdAt) {
  if (!raw || typeof raw !== 'object') return null;
  const time = parseTime(raw.time);
  if (!time) return null;

  const weekdays = Array.isArray(raw.excludedWeekdays) ? raw.excludedWeekdays : [];
  const excludedWeekdays = [
    ...new Set(
      weekdays
        .map(Number)
        .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6),
    ),
  ].sort((a, b) => a - b);

  const dates = Array.isArray(raw.excludedDates) ? raw.excludedDates : [];
  const excludedDates = [
    ...new Set(dates.filter((value) => isValidDateKey(String(value)))),
  ].sort();

  let startDate = isValidDateKey(raw.startDate) ? raw.startDate : null;
  if (!startDate) {
    const base = createdAt ? new Date(createdAt) : new Date();
    startDate = localDateKey(Number.isNaN(base.getTime()) ? new Date() : base) || localDateKey();
  }

  return {
    time: time.text,
    excludedWeekdays,
    excludedDates,
    startDate,
  };
}

function normalizeStoredCompletions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (entry) =>
        entry &&
        isValidDateKey(entry.date) &&
        typeof entry.userId === 'string' &&
        entry.userId,
    )
    .map((entry) => ({
      date: entry.date,
      userId: entry.userId,
      completedAt: entry.completedAt || null,
    }));
}

function normalizeStoredTask(task) {
  const createdAt = task.createdAt || nowIso();
  const recurrence = normalizeStoredRecurrence(task.recurrence, createdAt);

  return {
    id: task.id || uid(),
    title: String(task.title || 'Tarefa'),
    description: String(task.description || ''),
    deadline: recurrence ? null : task.deadline || nowIso(),
    createdBy: task.createdBy || null,
    createdAt,
    assignments: Array.isArray(task.assignments)
      ? task.assignments
          .filter((assignment) => assignment && assignment.userId)
          .map((assignment) => ({
            userId: assignment.userId,
            completedAt: assignment.completedAt || null,
            assignedAt: assignment.assignedAt || createdAt,
          }))
      : [],
    recurrence,
    completions: recurrence ? normalizeStoredCompletions(task.completions) : [],
  };
}

function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('formato inesperado');
    return {
      version: 1,
      users: Array.isArray(parsed.users) ? parsed.users : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks.map(normalizeStoredTask) : [],
    };
  } catch (error) {
    if (error.code === 'ENOENT') return emptyDb();
    const backup = `${DB_FILE}.corrompido-${Date.now()}`;
    try {
      fs.renameSync(DB_FILE, backup);
    } catch {
      /* ignora */
    }
    console.warn(`[dados] Não foi possível ler ${DB_FILE}: ${error.message}`);
    console.warn(`[dados] Cópia preservada em ${backup}. Começando com base vazia.`);
    return emptyDb();
  }
}

const db = loadDb();

let saveQueue = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db, null, 2);
  saveQueue = saveQueue
    .then(async () => {
      await fsp.mkdir(DATA_DIR, { recursive: true });
      const temp = `${DB_FILE}.${process.pid}.tmp`;
      await fsp.writeFile(temp, snapshot, 'utf8');
      await fsp.rename(temp, DB_FILE);
    })
    .catch((error) => console.error('[dados] Falha ao salvar:', error.message));
  return saveQueue;
}

function pruneSessions() {
  const now = Date.now();
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((session) => Date.parse(session.expiresAt) > now);
  if (db.sessions.length !== before) save();
}

// ─────────────────────────────────────────────────────────────
// Senhas e sessões
// ─────────────────────────────────────────────────────────────
function makePasswordHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function checkPassword(user, password) {
  if (!user || !user.salt || !user.hash) return false;
  const attempt = crypto.scryptSync(password, user.salt, 64);
  const stored = Buffer.from(user.hash, 'hex');
  if (stored.length !== attempt.length) return false;
  return crypto.timingSafeEqual(attempt, stored);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions.push({
    id: uid(),
    tokenHash: sha256(token),
    userId,
    createdAt: nowIso(),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  });
  return token;
}

function parseCookies(header) {
  const result = {};
  if (!header) return result;
  for (const chunk of header.split(';')) {
    const index = chunk.indexOf('=');
    if (index < 0) continue;
    const key = chunk.slice(0, index).trim();
    let value = chunk.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      /* mantém o valor bruto */
    }
    if (key) result[key] = value;
  }
  return result;
}

function sessionCookie(token, maxAgeSeconds) {
  const parts = [
    `sid=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (SECURE_COOKIE) parts.push('Secure');
  return parts.join('; ');
}

function findSession(req) {
  const token = parseCookies(req.headers.cookie).sid;
  if (!token) return null;
  const tokenHash = sha256(token);
  const session = db.sessions.find((item) => item.tokenHash === tokenHash);
  if (!session) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) {
    db.sessions = db.sessions.filter((item) => item !== session);
    save();
    return null;
  }
  return session;
}

function currentUser(req) {
  const session = findSession(req);
  if (!session) return null;
  return db.users.find((user) => user.id === session.userId) || null;
}

function requireUser(user) {
  if (!user) fail(401, 'Faça login para continuar.');
  return user;
}

function requireAdmin(user) {
  requireUser(user);
  if (user.role !== 'admin') fail(403, 'Apenas administradores podem fazer isso.');
  return user;
}

function countAdmins() {
  return db.users.filter((user) => user.role === 'admin').length;
}

// ─────────────────────────────────────────────────────────────
// Validação
// ─────────────────────────────────────────────────────────────
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,24}$/;

function validateUsername(raw) {
  const username = text(raw);
  if (!USERNAME_PATTERN.test(username)) {
    fail(400, 'Use de 3 a 24 caracteres no usuário (letras, números, ponto, hífen ou sublinhado).');
  }
  return username;
}

function validatePassword(raw) {
  const password = String(raw == null ? '' : raw);
  if (password.length < MIN_PASSWORD_LENGTH) {
    fail(400, `A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  }
  if (password.length > 200) fail(400, 'A senha é longa demais.');
  return password;
}

function normalizeDeadline(value, { allowPast = false } = {}) {
  if (!value) fail(400, 'Informe o horário limite.');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(400, 'Horário limite inválido.');
  if (!allowPast && date.getTime() < Date.now() - 60_000) {
    fail(400, 'O horário limite precisa estar no futuro.');
  }
  return date.toISOString();
}

function validateTaskTitle(raw) {
  const title = text(raw);
  if (!title) fail(400, 'Dê um nome para a tarefa.');
  if (title.length > 120) fail(400, 'O título pode ter no máximo 120 caracteres.');
  return title;
}

const WEEKDAY_SET = new Set([0, 1, 2, 3, 4, 5, 6]);

function validateRecurrenceInput(body) {
  const rawTime = body.deadlineTime !== undefined ? body.deadlineTime : body.time;
  const time = parseTime(rawTime);
  if (!time) fail(400, 'Informe o horário limite de cada dia no formato HH:MM.');

  if (body.excludedWeekdays !== undefined && !Array.isArray(body.excludedWeekdays)) {
    fail(400, 'Lista de dias de exclusão inválida.');
  }
  const weekdays = Array.isArray(body.excludedWeekdays) ? body.excludedWeekdays : [];
  const excludedWeekdays = [
    ...new Set(weekdays.map(Number).filter((value) => WEEKDAY_SET.has(value))),
  ].sort((a, b) => a - b);
  if (excludedWeekdays.length >= 7) {
    fail(400, 'Deixe pelo menos um dia da semana ativo para a tarefa fixa.');
  }

  if (body.excludedDates !== undefined && !Array.isArray(body.excludedDates)) {
    fail(400, 'Lista de datas de exclusão inválida.');
  }
  const dates = Array.isArray(body.excludedDates) ? body.excludedDates : [];
  if (dates.length > 100) fail(400, 'Use no máximo 100 datas de exclusão.');
  const excludedDates = [];
  for (const raw of dates) {
    const key = String(raw == null ? '' : raw).trim();
    if (!isValidDateKey(key)) fail(400, 'Data de exclusão inválida.');
    if (!excludedDates.includes(key)) excludedDates.push(key);
  }
  excludedDates.sort();

  return {
    time: time.text,
    excludedWeekdays,
    excludedDates,
    startDate: null,
  };
}

// ─────────────────────────────────────────────────────────────
// Visões públicas
// ─────────────────────────────────────────────────────────────
function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.displayName || user.username,
    role: user.role,
    createdAt: user.createdAt,
  };
}

function publicUserLite(user) {
  return {
    id: user.id,
    name: user.displayName || user.username,
    role: user.role,
  };
}

function taskView(task, todayKey = localDateKey()) {
  const fallback = {
    state: task.recurrence ? 'upcoming' : 'active',
    date: null,
    deadline: task.recurrence ? null : task.deadline,
    nextDate: null,
    nextDeadline: null,
  };
  const occurrence = occurrenceFor(task, todayKey) || fallback;

  return {
    id: task.id,
    title: task.title,
    description: task.description,
    deadline: occurrence.state === 'active' ? occurrence.deadline : null,
    createdBy: task.createdBy,
    createdAt: task.createdAt,
    recurring: Boolean(task.recurrence),
    recurrence: task.recurrence ? { ...task.recurrence } : null,
    occurrence,
    previousOccurrence: task.recurrence
      ? previousOccurrenceFor(task, todayKey)
      : null,
    missedOccurrences: task.recurrence
      ? missedOccurrencesFor(task, todayKey)
      : [],
    assignments: task.assignments.map((assignment) => {
      const user = db.users.find((item) => item.id === assignment.userId);
      const completedAt =
        occurrence.state === 'active'
          ? completionFor(task, occurrence.date, assignment.userId)
          : null;
      return {
        userId: assignment.userId,
        name: user ? user.displayName || user.username : 'Conta removida',
        completedAt,
      };
    }),
  };
}

function dayContext() {
  const now = new Date();
  return {
    todayKey: localDateKey(now),
    nextResetAt: nextMidnight(now),
  };
}

// ─────────────────────────────────────────────────────────────
// HTTP helpers
// ─────────────────────────────────────────────────────────────
function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    const hasBody = Boolean(req.headers['content-length'] || req.headers['transfer-encoding']);
    if (!contentType.includes('application/json')) {
      if (!hasBody) return resolve({});
      return reject(new HttpError(415, 'Envie os dados em JSON.'));
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Conteúdo grande demais.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON inválido.'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'JSON inválido.'));
      }
    });
    req.on('error', reject);
  });
}

// ─────────────────────────────────────────────────────────────
// Roteador mínimo
// ─────────────────────────────────────────────────────────────
const routes = [];

function route(method, pattern, handler) {
  const keys = [];
  const source = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\/:([A-Za-z]+)/g, (_, key) => {
      keys.push(key);
      return '/([^/]+)';
    });
  routes.push({ method, regex: new RegExp(`^${source}$`), keys, handler });
}

function matchRoute(method, pathname) {
  for (const definition of routes) {
    if (definition.method !== method) continue;
    const match = definition.regex.exec(pathname);
    if (!match) continue;
    const params = {};
    definition.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1]);
    });
    return { definition, params };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// Eventos em tempo real (SSE)
// ─────────────────────────────────────────────────────────────
const sseClients = new Set();

function broadcast() {
  const payload = `event: update\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 25_000).unref();

// ─────────────────────────────────────────────────────────────
// Limite de tentativas de login (memória)
// ─────────────────────────────────────────────────────────────
const loginAttempts = new Map();

function loginKey(req, username) {
  const ip = req.socket.remoteAddress || 'local';
  return `${ip}|${String(username || '').toLowerCase()}`;
}

function isLoginLocked(key) {
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= MAX_LOGIN_FAILURES;
}

function registerLoginFailure(key) {
  const entry = loginAttempts.get(key) || { count: 0, until: 0 };
  entry.count += 1;
  entry.until = Date.now() + LOGIN_LOCK_MS;
  loginAttempts.set(key, entry);
  if (loginAttempts.size > 5_000) loginAttempts.clear();
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

// ─────────────────────────────────────────────────────────────
// Rotas — autenticação
// ─────────────────────────────────────────────────────────────
route('POST', '/api/auth/login', ({ req, res, body }) => {
  const username = text(body.username);
  const password = String(body.password == null ? '' : body.password);
  const key = loginKey(req, username);

  if (isLoginLocked(key)) {
    fail(429, 'Muitas tentativas. Aguarde alguns minutos e tente novamente.');
  }

  const user = db.users.find((item) => item.username.toLowerCase() === username.toLowerCase());
  if (!user || !checkPassword(user, password)) {
    registerLoginFailure(key);
    fail(401, 'Usuário ou senha inválidos.');
  }

  clearLoginFailures(key);
  const token = createSession(user.id);
  save();
  sendJson(
    res,
    200,
    { serverNow: nowIso(), me: publicUser(user) },
    { 'Set-Cookie': sessionCookie(token, SESSION_TTL_MS / 1000) },
  );
});

route('POST', '/api/auth/logout', ({ req, res }) => {
  const session = findSession(req);
  if (session) {
    db.sessions = db.sessions.filter((item) => item !== session);
    save();
  }
  sendJson(
    res,
    200,
    { ok: true, serverNow: nowIso() },
    { 'Set-Cookie': sessionCookie('', 0) },
  );
});

// ─────────────────────────────────────────────────────────────
// Rotas — estado do painel
// ─────────────────────────────────────────────────────────────
route('GET', '/api/state', ({ res, user }) => {
  requireUser(user);
  const isAdmin = user.role === 'admin';
  const visibleTasks = isAdmin
    ? db.tasks
    : db.tasks.filter((task) => task.assignments.some((assignment) => assignment.userId === user.id));
  const { todayKey, nextResetAt } = dayContext();

  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    me: publicUser(user),
    users: db.users.map((item) => (isAdmin ? publicUser(item) : publicUserLite(item))),
    tasks: visibleTasks.map((task) => taskView(task, todayKey)),
  });
});

route('GET', '/api/events', ({ req, res, user }) => {
  requireUser(user);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 4000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// ─────────────────────────────────────────────────────────────
// Rotas — criação de contas (usadas pelas páginas ocultas)
// ─────────────────────────────────────────────────────────────
route('POST', '/api/contas/admin', ({ res, body, user }) => {
  // Sem nenhum usuário, esta é a criação do primeiro administrador.
  const bootstrap = db.users.length === 0;
  if (!bootstrap) requireAdmin(user);

  const username = validateUsername(body.username);
  const password = validatePassword(body.password);
  const displayName = text(body.name).slice(0, 40) || username;

  if (db.users.some((item) => item.username.toLowerCase() === username.toLowerCase())) {
    fail(409, 'Já existe alguém com esse usuário.');
  }

  const { salt, hash } = makePasswordHash(password);
  const created = {
    id: uid(),
    username,
    displayName,
    role: 'admin',
    salt,
    hash,
    createdAt: nowIso(),
  };
  db.users.push(created);

  const token = bootstrap ? createSession(created.id) : null;
  save();
  broadcast();

  const payload = { serverNow: nowIso(), user: publicUser(created) };
  if (bootstrap) payload.me = publicUser(created);
  sendJson(
    res,
    201,
    payload,
    token ? { 'Set-Cookie': sessionCookie(token, SESSION_TTL_MS / 1000) } : {},
  );
});

route('POST', '/api/contas/usuario', ({ res, body, user }) => {
  requireAdmin(user);
  const username = validateUsername(body.username);
  const password = validatePassword(body.password);
  const displayName = text(body.name).slice(0, 40) || username;

  if (db.users.some((item) => item.username.toLowerCase() === username.toLowerCase())) {
    fail(409, 'Já existe alguém com esse usuário.');
  }

  const { salt, hash } = makePasswordHash(password);
  const created = {
    id: uid(),
    username,
    displayName,
    role: 'user',
    salt,
    hash,
    createdAt: nowIso(),
  };
  db.users.push(created);
  save();
  broadcast();
  sendJson(res, 201, { serverNow: nowIso(), user: publicUser(created) });
});

// ─────────────────────────────────────────────────────────────
// Rotas — tarefas
// ─────────────────────────────────────────────────────────────
route('POST', '/api/tasks', ({ res, body, user }) => {
  requireAdmin(user);
  const title = validateTaskTitle(body.title);
  const description = text(body.description).slice(0, 1000);
  const recurring = body.recurring === true;

  let deadline = null;
  let recurrence = null;
  if (recurring) {
    recurrence = validateRecurrenceInput(body);
    const startDate = startDateFor(recurrence);
    if (!startDate) fail(400, 'Não foi possível encontrar um próximo dia para a tarefa fixa.');
    recurrence.startDate = startDate;
  } else {
    deadline = normalizeDeadline(body.deadline);
  }

  const requested = Array.isArray(body.assigneeIds) ? body.assigneeIds : [];
  const assigneeIds = [...new Set(requested.map(String))].filter((id) =>
    db.users.some((item) => item.id === id),
  );
  if (assigneeIds.length === 0) fail(400, 'Escolha pelo menos uma pessoa responsável.');

  const task = {
    id: uid(),
    title,
    description,
    deadline,
    createdBy: user.id,
    createdAt: nowIso(),
    assignments: assigneeIds.map((userId) => ({
      userId,
      completedAt: null,
      assignedAt: nowIso(),
    })),
    recurrence,
    completions: [],
  };
  db.tasks.push(task);
  save();
  broadcast();
  const { todayKey, nextResetAt } = dayContext();
  sendJson(res, 201, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey),
  });
});

route('PATCH', '/api/tasks/:id', ({ res, params, body, user }) => {
  requireAdmin(user);
  const task = db.tasks.find((item) => item.id === params.id);
  if (!task) fail(404, 'Tarefa não encontrada.');

  if (body.title !== undefined) task.title = validateTaskTitle(body.title);
  if (body.description !== undefined) task.description = text(body.description).slice(0, 1000);

  const wasRecurring = Boolean(task.recurrence);
  const wantsRecurring = body.recurring === true;

  if (body.assigneeIds !== undefined) {
    if (!Array.isArray(body.assigneeIds)) fail(400, 'Lista de responsáveis inválida.');
    const requested = [...new Set(body.assigneeIds.map(String))].filter((id) =>
      db.users.some((item) => item.id === id),
    );
    if (requested.length === 0) fail(400, 'Escolha pelo menos uma pessoa responsável.');
    const previous = new Map(task.assignments.map((assignment) => [assignment.userId, assignment]));
    const assignedAt = nowIso();
    task.assignments = requested.map(
      (userId) => previous.get(userId) || { userId, completedAt: null, assignedAt },
    );
    if (task.recurrence) {
      const validIds = new Set(requested);
      task.completions = (task.completions || []).filter((entry) => validIds.has(entry.userId));
    }
  }

  const changingType = body.recurring !== undefined && wantsRecurring !== wasRecurring;

  if (changingType) {
    if (wantsRecurring) {
      const recurrence = validateRecurrenceInput(body);
      const startDate = startDateFor(recurrence);
      if (!startDate) fail(400, 'Não foi possível encontrar um próximo dia para a tarefa fixa.');
      recurrence.startDate = startDate;
      task.recurrence = recurrence;
      task.deadline = null;
      task.completions = [];
      for (const assignment of task.assignments) assignment.completedAt = null;
    } else {
      task.deadline = normalizeDeadline(body.deadline, { allowPast: true });
      task.recurrence = null;
      task.completions = [];
      for (const assignment of task.assignments) assignment.completedAt = null;
    }
  } else if (task.recurrence) {
    const recurrenceChanged =
      body.deadlineTime !== undefined ||
      body.excludedWeekdays !== undefined ||
      body.excludedDates !== undefined;

    if (recurrenceChanged) {
      const recurrence = validateRecurrenceInput({
        deadlineTime:
          body.deadlineTime !== undefined ? body.deadlineTime : task.recurrence.time,
        excludedWeekdays:
          body.excludedWeekdays !== undefined
            ? body.excludedWeekdays
            : task.recurrence.excludedWeekdays,
        excludedDates:
          body.excludedDates !== undefined
            ? body.excludedDates
            : task.recurrence.excludedDates,
      });

      const todayKey = localDateKey();
      let startDate = task.recurrence.startDate;
      const todayDeadline = deadlineFor(todayKey, recurrence.time);
      if (
        startDate > todayKey &&
        !isExcluded(recurrence, todayKey) &&
        todayDeadline &&
        Date.now() < Date.parse(todayDeadline)
      ) {
        startDate = todayKey;
      }
      recurrence.startDate = startDate;
      task.recurrence = recurrence;
    }
  } else if (body.deadline !== undefined) {
    task.deadline = normalizeDeadline(body.deadline, { allowPast: true });
  }

  save();
  broadcast();
  const { todayKey, nextResetAt } = dayContext();
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey),
  });
});

route('DELETE', '/api/tasks/:id', ({ res, params, user }) => {
  requireAdmin(user);
  const exists = db.tasks.some((task) => task.id === params.id);
  if (!exists) fail(404, 'Tarefa não encontrada.');
  db.tasks = db.tasks.filter((task) => task.id !== params.id);
  save();
  broadcast();
  sendJson(res, 200, { ok: true, serverNow: nowIso() });
});

route('POST', '/api/tasks/:id/assignments/:userId/complete', ({ res, params, user }) => {
  requireUser(user);
  const task = db.tasks.find((item) => item.id === params.id);
  if (!task) fail(404, 'Tarefa não encontrada.');

  const assignment = task.assignments.find((item) => item.userId === params.userId);
  if (!assignment) fail(404, 'Essa pessoa não está designada para a tarefa.');
  if (user.role !== 'admin' && user.id !== assignment.userId) {
    fail(403, 'Você só pode concluir as tarefas designadas a você.');
  }

  const { todayKey, nextResetAt } = dayContext();
  const occurrence = occurrenceFor(task, todayKey);

  if (task.recurrence) {
    if (!occurrence || occurrence.state !== 'active') {
      fail(409, 'Esta tarefa fixa não se aplica hoje.');
    }
    if (completionFor(task, occurrence.date, assignment.userId)) {
      fail(409, 'Essa tarefa já foi marcada como concluída hoje.');
    }
    task.completions = Array.isArray(task.completions) ? task.completions : [];
    task.completions.push({
      date: occurrence.date,
      userId: assignment.userId,
      completedAt: nowIso(),
    });
  } else {
    if (assignment.completedAt) fail(409, 'Essa tarefa já foi marcada como concluída.');
    assignment.completedAt = nowIso();
  }

  save();
  broadcast();
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey),
  });
});

route('POST', '/api/tasks/:id/assignments/:userId/reopen', ({ res, params, user }) => {
  requireUser(user);
  const task = db.tasks.find((item) => item.id === params.id);
  if (!task) fail(404, 'Tarefa não encontrada.');

  const assignment = task.assignments.find((item) => item.userId === params.userId);
  if (!assignment) fail(404, 'Essa pessoa não está designada para a tarefa.');
  if (user.role !== 'admin' && user.id !== assignment.userId) {
    fail(403, 'Você só pode reabrir as tarefas designadas a você.');
  }

  const { todayKey, nextResetAt } = dayContext();
  const occurrence = occurrenceFor(task, todayKey);

  if (task.recurrence) {
    if (!occurrence || occurrence.state !== 'active') {
      fail(409, 'Esta tarefa fixa não se aplica hoje.');
    }
    if (!completionFor(task, occurrence.date, assignment.userId)) {
      fail(409, 'Essa tarefa já está em aberto hoje.');
    }
    task.completions = (task.completions || []).filter(
      (entry) => !(entry.date === occurrence.date && entry.userId === assignment.userId),
    );
  } else {
    if (!assignment.completedAt) fail(409, 'Essa tarefa já está em aberto.');
    assignment.completedAt = null;
  }

  save();
  broadcast();
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey),
  });
});

// ─────────────────────────────────────────────────────────────
// Rotas — gestão de pessoas (sem criação de contas)
// ─────────────────────────────────────────────────────────────
route('PATCH', '/api/users/:id', ({ req, res, params, body, user }) => {
  requireAdmin(user);
  const target = db.users.find((item) => item.id === params.id);
  if (!target) fail(404, 'Pessoa não encontrada.');

  if (body.name !== undefined) {
    target.displayName = text(body.name).slice(0, 40) || target.username;
  }

  if (body.role !== undefined) {
    const role = body.role === 'admin' ? 'admin' : 'user';
    if (role !== 'admin' && target.role === 'admin' && countAdmins() <= 1) {
      fail(400, 'A casa precisa de pelo menos um administrador.');
    }
    target.role = role;
  }

  if (body.password !== undefined && body.password !== '') {
    const password = validatePassword(body.password);
    const { salt, hash } = makePasswordHash(password);
    target.salt = salt;
    target.hash = hash;
    const currentSession = findSession(req);
    db.sessions = db.sessions.filter(
      (session) => session.userId !== target.id || session === currentSession,
    );
  }

  save();
  broadcast();
  sendJson(res, 200, { serverNow: nowIso(), user: publicUser(target) });
});

route('DELETE', '/api/users/:id', ({ res, params, user }) => {
  requireAdmin(user);
  const target = db.users.find((item) => item.id === params.id);
  if (!target) fail(404, 'Pessoa não encontrada.');
  if (target.id === user.id) fail(400, 'Você não pode remover a própria conta.');
  if (target.role === 'admin' && countAdmins() <= 1) {
    fail(400, 'A casa precisa de pelo menos um administrador.');
  }

  db.users = db.users.filter((item) => item.id !== target.id);
  db.sessions = db.sessions.filter((session) => session.userId !== target.id);
  for (const task of db.tasks) {
    task.assignments = task.assignments.filter((assignment) => assignment.userId !== target.id);
    if (task.recurrence) {
      task.completions = (task.completions || []).filter((entry) => entry.userId !== target.id);
    }
  }
  db.tasks = db.tasks.filter((task) => task.assignments.length > 0);

  save();
  broadcast();
  sendJson(res, 200, { ok: true, serverNow: nowIso() });
});

// ─────────────────────────────────────────────────────────────
// Páginas
// ─────────────────────────────────────────────────────────────
function pageName(pathname) {
  switch (pathname) {
    case '/':
      return 'login';
    case '/admin':
    case '/admin/':
      return 'admin';
    case '/usuario':
    case '/usuario/':
      return 'usuario';
    case '/criar-admin':
    case '/criar-admin/':
      return 'criar-admin';
    case '/criar-usuario':
    case '/criar-usuario/':
      return 'criar-usuario';
    default:
      return null;
  }
}

async function sendView(req, res, filename, { inline = false } = {}) {
  let html;
  try {
    html = await fsp.readFile(path.join(VIEWS_DIR, filename), 'utf8');
  } catch (error) {
    console.error(`[views] Falha ao ler ${filename}:`, error.message);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Erro ao carregar a página.');
    return;
  }

  let csp = CSP;
  if (inline) {
    const nonce = crypto.randomBytes(18).toString('base64');
    html = html.split('__CSP_NONCE__').join(nonce);
    csp = [
      "default-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "img-src 'self' data:",
      `style-src 'self' 'nonce-${nonce}'`,
      `script-src 'self' 'nonce-${nonce}'`,
      "connect-src 'self'",
    ].join('; ');
  }

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp,
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}

function redirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
  });
  res.end();
}

async function handlePage(req, res, pathname, user) {
  const page = pageName(pathname);
  if (!page) return false;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Método não permitido.');
    return true;
  }

  if (page === 'login') {
    if (user) {
      redirect(res, user.role === 'admin' ? '/admin/' : '/usuario/');
      return true;
    }
    await sendView(req, res, 'login.html');
    return true;
  }

  if (page === 'admin') {
    if (!user) {
      redirect(res, '/');
      return true;
    }
    if (user.role !== 'admin') {
      redirect(res, '/usuario/');
      return true;
    }
    await sendView(req, res, 'admin.html');
    return true;
  }

  if (page === 'usuario') {
    if (!user) {
      redirect(res, '/');
      return true;
    }
    if (user.role === 'admin') {
      redirect(res, '/admin/');
      return true;
    }
    await sendView(req, res, 'usuario.html');
    return true;
  }

  if (page === 'criar-admin') {
    const allowed = db.users.length === 0 || (user && user.role === 'admin');
    if (!allowed) {
      notFound(res);
      return true;
    }
    await sendView(req, res, 'criar-admin.html', { inline: true });
    return true;
  }

  if (page === 'criar-usuario') {
    if (!user || user.role !== 'admin') {
      notFound(res);
      return true;
    }
    await sendView(req, res, 'criar-usuario.html', { inline: true });
    return true;
  }

  return false;
}

// ─────────────────────────────────────────────────────────────
// API dispatcher
// ─────────────────────────────────────────────────────────────
async function handleApi(req, res, pathname, user) {
  const method = (req.method || 'GET').toUpperCase();
  const match = matchRoute(method, pathname);
  if (!match) return sendJson(res, 404, { error: 'Rota não encontrada.' });

  const isMutation = method !== 'GET' && method !== 'HEAD';

  if (isMutation) {
    const requestedWith = req.headers['x-requested-with'];
    if (requestedWith !== 'casa-em-dia') {
      return sendJson(res, 403, { error: 'Requisição não autorizada.' });
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        /* origem inválida */
      }
      if (originHost && req.headers.host && originHost !== req.headers.host) {
        return sendJson(res, 403, { error: 'Origem não permitida.' });
      }
    }
  }

  const body = isMutation ? await readJsonBody(req) : {};

  await match.definition.handler({
    req,
    res,
    url: req.url,
    params: match.params,
    body,
    user,
  });
}

// ─────────────────────────────────────────────────────────────
// Arquivos estáticos
// ─────────────────────────────────────────────────────────────
function notFound(res) {
  if (res.writableEnded) return;
  const body = 'Página não encontrada.';
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end('Método não permitido.');
  }

  const relative = pathname.replace(/^\/+/, '');
  let filePath = path.resolve(PUBLIC_DIR, relative);

  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return notFound(res);
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return notFound(res);
  }

  if (stat.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return notFound(res);
    }
  }

  const extension = path.extname(filePath).toLowerCase();
  const type = MIME_TYPES.get(extension) || 'application/octet-stream';
  const content = await fsp.readFile(filePath);

  const headers = {
    'Content-Type': type,
    'Content-Length': content.length,
    'Cache-Control': extension === '.html' ? 'no-store' : 'no-cache',
  };
  if (extension === '.html') headers['Content-Security-Policy'] = CSP;

  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else res.end(content);
}

// ─────────────────────────────────────────────────────────────
// Servidor
// ─────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');

  try {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'Endereço inválido.');
    }

    const user = currentUser(req);

    if (pathname === '/healthz') {
      sendJson(res, 200, { ok: true, serverNow: nowIso() });
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname, user);
    } else if (await handlePage(req, res, pathname, user)) {
      return;
    } else {
      await serveStatic(req, res, pathname);
    }
  } catch (error) {
    if (error instanceof HttpError) {
      if (!res.headersSent) sendJson(res, error.status, { error: error.message });
      else res.end();
      return;
    }
    console.error('[erro]', error);
    if (!res.headersSent) sendJson(res, 500, { error: 'Erro interno. Tente novamente.' });
    else {
      try {
        res.end();
      } catch {
        /* ignora */
      }
    }
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`\nA porta ${PORT} já está em uso.`);
    console.error('Rode com outra porta, por exemplo:  PORT=3001 node server.js\n');
    process.exit(1);
  }
  throw error;
});

function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

function writeLock() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf8');
  } catch (error) {
    console.warn(`[dados] Não foi possível criar o arquivo de bloqueio: ${error.message}`);
  }
}

function removeLock() {
  try {
    const current = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (current === String(process.pid)) fs.unlinkSync(LOCK_FILE);
  } catch {
    /* arquivo ausente ou sem permissão */
  }
}

server.listen(PORT, HOST, () => {
  writeLock();
  console.log('');
  console.log('  🏠  Casa em Dia — painel de tarefas');
  console.log('  ─────────────────────────────────────────');
  console.log(`  Site:      http://localhost:${PORT}`);
  for (const address of lanAddresses()) {
    console.log(`  Rede:      http://${address}:${PORT}`);
  }
  console.log(`  Admin:     http://localhost:${PORT}/admin/`);
  console.log(`  Usuário:   http://localhost:${PORT}/usuario/`);
  console.log(`  Dados:     ${DB_FILE}`);
  console.log('');
  if (db.users.length === 0) {
    console.log('  Primeiro acesso: crie o administrador pela página de cadastro.');
    console.log('  O endereço está no README (ele não aparece dentro do site).');
    console.log('');
  }
  console.log('  Pare com Ctrl+C.');
  console.log('');
});

pruneSessions();
setInterval(pruneSessions, 60 * 60 * 1000).unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\nEncerrando e salvando dados...');
    save().finally(() => process.exit(0));
  });
}

process.on('exit', removeLock);
