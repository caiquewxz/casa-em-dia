'use strict';

// O fuso da casa é fixo por padrão, independentemente de onde o servidor
// estiver hospedado (a Alwaysdata, por exemplo, roda em Paris).
process.env.TZ = process.env.APP_TZ || 'America/Sao_Paulo';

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
 * Node.js com web-push para notificações. Dados em data/db.json.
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
const {
  reminderStageFor,
  stageLabel,
  formatTime,
  formatDeadlineLabel,
} = require('./lib/notifications');

let webpush = null;
try {
  webpush = require('web-push');
} catch {
  console.warn('[push] Pacote web-push não instalado; notificações desativadas.');
}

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
  "worker-src 'self'",
  "manifest-src 'self'",
  "connect-src 'self'",
].join('; ');

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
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
const emptyDb = () => ({
  version: 1,
  users: [],
  sessions: [],
  tasks: [],
  justifications: [],
  pushSubscriptions: [],
  notificationLog: {},
});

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

function isStoredSubscription(value) {
  if (!value || typeof value !== 'object') return false;
  const keys = value.keys;
  return (
    typeof value.endpoint === 'string' &&
    value.endpoint.startsWith('https://') &&
    value.endpoint.length <= 2048 &&
    typeof value.userId === 'string' &&
    value.userId &&
    keys &&
    typeof keys.p256dh === 'string' &&
    typeof keys.auth === 'string'
  );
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

function normalizeStoredJustifications(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const records = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const taskId = text(item.taskId);
    const userId = text(item.userId);
    const date = text(item.date);
    const reason = text(item.reason).slice(0, 500);
    if (!taskId || !userId || !reason) continue;
    if (date !== 'once' && !isValidDateKey(date)) continue;
    const key = `${taskId}:${userId}:${date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    records.push({
      id: item.id || uid(),
      taskId,
      userId,
      date,
      reason,
      createdAt: item.createdAt || nowIso(),
      updatedAt: item.updatedAt || item.createdAt || nowIso(),
    });
  }
  return records;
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
      justifications: normalizeStoredJustifications(parsed.justifications),
      pushSubscriptions: Array.isArray(parsed.pushSubscriptions)
        ? parsed.pushSubscriptions.filter(isStoredSubscription)
        : [],
      notificationLog:
        parsed.notificationLog &&
        typeof parsed.notificationLog === 'object' &&
        !Array.isArray(parsed.notificationLog)
          ? parsed.notificationLog
          : {},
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

// ─────────────────────────────────────────────────────────────
// Notificações push (VAPID)
// ─────────────────────────────────────────────────────────────
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const VAPID_SUBJECT =
  process.env.VAPID_SUBJECT || 'https://github.com/caiquewxz/casa-em-dia';

function loadVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateKey: process.env.VAPID_PRIVATE_KEY,
    };
  }

  try {
    if (fs.existsSync(VAPID_FILE)) {
      const saved = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
      if (saved && saved.publicKey && saved.privateKey) return saved;
    }
  } catch (error) {
    console.warn('[push] Não foi possível ler as chaves VAPID:', error.message);
  }

  const generated = webpush.generateVAPIDKeys();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(VAPID_FILE, `${JSON.stringify(generated, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    console.warn('[push] Não foi possível salvar as chaves VAPID:', error.message);
  }
  return generated;
}

const vapid = webpush ? loadVapidKeys() : null;
if (webpush) {
  webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);
}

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

function findJustification(taskId, userId, dateKey) {
  return (db.justifications || []).find(
    (item) =>
      item.taskId === taskId && item.userId === userId && item.date === dateKey,
  );
}

function justificationEligibility(task, userId, dateKey) {
  const assignment = (task.assignments || []).find((item) => item.userId === userId);
  if (!assignment) {
    return { ok: false, message: 'Essa tarefa não é sua.' };
  }

  const nowMs = Date.now();
  if (!task.recurrence) {
    if (dateKey && dateKey !== 'once') {
      return { ok: false, message: 'Ocorrência inválida para esta tarefa.' };
    }
    const deadlineMs = Date.parse(task.deadline);
    if (!Number.isFinite(deadlineMs)) {
      return { ok: false, message: 'Esta tarefa ainda não tem prazo definido.' };
    }
    if (assignment.completedAt) {
      const doneMs = Date.parse(assignment.completedAt);
      if (doneMs > deadlineMs) {
        return { ok: true, kind: 'late', deadline: task.deadline, date: 'once' };
      }
      return { ok: false, message: 'Esta tarefa foi concluída dentro do prazo.' };
    }
    if (nowMs >= deadlineMs) {
      return { ok: true, kind: 'overdue', deadline: task.deadline, date: 'once' };
    }
    return { ok: false, message: 'Esta tarefa ainda está dentro do prazo.' };
  }

  if (!isValidDateKey(dateKey)) {
    return { ok: false, message: 'Escolha a ocorrência que deseja justificar.' };
  }

  const todayKey = localDateKey();
  if (dateKey === todayKey) {
    const occurrence = occurrenceFor(task, todayKey);
    if (!occurrence || occurrence.state !== 'active') {
      return { ok: false, message: 'Esta tarefa fixa não está ativa hoje.' };
    }
    const deadlineMs = Date.parse(occurrence.deadline);
    const completedAt = completionFor(task, todayKey, userId);
    if (completedAt) {
      if (Date.parse(completedAt) > deadlineMs) {
        return { ok: true, kind: 'late', deadline: occurrence.deadline, date: dateKey };
      }
      return { ok: false, message: 'Esta tarefa foi concluída dentro do prazo.' };
    }
    if (nowMs >= deadlineMs) {
      return { ok: true, kind: 'overdue', deadline: occurrence.deadline, date: dateKey };
    }
    return { ok: false, message: 'Esta tarefa ainda está dentro do prazo.' };
  }

  const missed = missedOccurrencesFor(task, todayKey).find((entry) => entry.date === dateKey);
  if (missed && (missed.userIds || []).includes(userId)) {
    return { ok: true, kind: 'missed', deadline: missed.deadline, date: dateKey };
  }

  return { ok: false, message: 'Esta ocorrência não está disponível para justificativa.' };
}

function taskView(task, todayKey = localDateKey(), viewer = null) {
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
    justifications:
      viewer && Array.isArray(db.justifications)
        ? db.justifications
            .filter(
              (item) =>
                item.taskId === task.id &&
                (viewer.role === 'admin' || item.userId === viewer.id),
            )
            .sort(
              (a, b) =>
                String(b.date).localeCompare(String(a.date)) ||
                String(b.updatedAt).localeCompare(String(a.updatedAt)),
            )
            .map((item) => ({
              id: item.id,
              taskId: item.taskId,
              userId: item.userId,
              userName: userName(item.userId),
              date: item.date,
              reason: item.reason,
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
            }))
        : [],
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
// Notificações
// ─────────────────────────────────────────────────────────────
function userName(userId) {
  const user = db.users.find((item) => item.id === userId);
  return user ? user.displayName || user.username : 'Conta removida';
}

function userUrl(userId) {
  const user = db.users.find((item) => item.id === userId);
  return user && user.role === 'admin' ? '/admin/' : '/usuario/';
}

function wasNotified(key) {
  return Boolean(db.notificationLog && db.notificationLog[key]);
}

function markNotified(key) {
  if (!db.notificationLog || typeof db.notificationLog !== 'object') {
    db.notificationLog = {};
  }
  db.notificationLog[key] = nowIso();
}

function pruneNotificationLog() {
  const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
  let changed = false;
  for (const [key, at] of Object.entries(db.notificationLog || {})) {
    if (!Number.isFinite(Date.parse(at)) || Date.parse(at) < cutoff) {
      delete db.notificationLog[key];
      changed = true;
    }
  }
  if (changed) save();
}

async function sendPushToUser(userId, payload) {
  if (!webpush || !vapid) return 0;
  const subscriptions = db.pushSubscriptions.filter((item) => item.userId === userId);
  if (subscriptions.length === 0) return 0;

  let removed = false;
  let delivered = 0;
  await Promise.all(
    subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(
          { endpoint: subscription.endpoint, keys: subscription.keys },
          JSON.stringify(payload),
          {
            TTL: 24 * 60 * 60,
            urgency: payload.urgency || 'normal',
          },
        );
        delivered += 1;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          db.pushSubscriptions = db.pushSubscriptions.filter(
            (item) => item.id !== subscription.id,
          );
          removed = true;
        } else {
          console.warn(
            `[push] Falha ao enviar para ${userId}:`,
            error.statusCode || error.message,
          );
        }
      }
    }),
  );

  if (removed) save();
  return delivered;
}

async function sendPushToUsers(userIds, payloadFor) {
  const unique = [...new Set(userIds.filter(Boolean))];
  await Promise.all(unique.map((userId) => sendPushToUser(userId, payloadFor(userId))));
}

function notificationDeadlineFor(task, todayKey = localDateKey()) {
  if (!task.recurrence) {
    if (!task.deadline) return null;
    return {
      deadline: task.deadline,
      date: localDateKey(new Date(task.deadline)),
    };
  }

  const occurrence = occurrenceFor(task, todayKey);
  if (!occurrence) return null;
  if (occurrence.state === 'active') {
    return { deadline: occurrence.deadline, date: occurrence.date };
  }
  if (occurrence.nextDeadline) {
    return { deadline: occurrence.nextDeadline, date: occurrence.nextDate };
  }
  return null;
}

async function notifyNewAssignees(task, userIds, actor) {
  if (!webpush) return;
  const info = notificationDeadlineFor(task);
  const deadlineLabel = info
    ? formatDeadlineLabel(info.deadline)
    : 'sem prazo definido';
  let changed = false;

  for (const userId of new Set(userIds)) {
    if (!userId || userId === actor.id) continue;
    if (!db.users.some((item) => item.id === userId)) continue;
    const key = `new:${task.id}:${userId}`;
    if (wasNotified(key)) continue;
    markNotified(key);
    changed = true;
    void sendPushToUser(userId, {
      title: 'Nova tarefa na casa',
      body: `Nova tarefa para você: "${task.title}". Prazo: ${deadlineLabel}.`,
      url: userUrl(userId),
      tag: `new-${task.id}`,
      data: { taskId: task.id, kind: 'new' },
    });
  }

  if (changed) save();
}

async function notifyCompletion(task, assignment, actor, completedAt) {
  if (!webpush) return;
  const todayKey = localDateKey();
  const occurrence = task.recurrence ? occurrenceFor(task, todayKey) : null;
  const deadline = task.recurrence ? occurrence && occurrence.deadline : task.deadline;
  const late = Boolean(deadline && Date.parse(completedAt) > Date.parse(deadline));
  const occurrenceDate = task.recurrence
    ? (occurrence && occurrence.date) || todayKey
    : localDateKey(new Date(completedAt));
  const key = `done:${task.id}:${occurrenceDate}:${assignment.userId}:${completedAt}`;
  if (wasNotified(key)) return;
  markNotified(key);
  save();

  const recipients = new Set();
  if (task.createdBy) recipients.add(task.createdBy);
  for (const user of db.users) {
    if (user.role === 'admin') recipients.add(user.id);
  }
  recipients.delete(actor.id);

  const time = formatTime(completedAt);
  const title = late ? 'Tarefa concluída com atraso' : 'Tarefa concluída';
  const body = `${actor.displayName} concluiu "${task.title}" às ${time}${late ? ' · Atrasada' : ''}.`;

  for (const userId of recipients) {
    void sendPushToUser(userId, {
      title,
      body,
      url: userUrl(userId),
      tag: `done-${task.id}-${assignment.userId}`,
      data: { taskId: task.id, kind: 'done' },
    });
  }
}

async function notifyMissedForDate(dateKey) {
  if (!webpush) return;
  const todayKey = localDateKey();
  const admins = db.users.filter((user) => user.role === 'admin');
  let changed = false;

  const notifyMissedUser = (task, userId, deadline, personalBody) => {
    const key = `miss:${task.id}:${dateKey}:${userId}`;
    if (wasNotified(key)) return;
    markNotified(key);
    changed = true;
    void sendPushToUser(userId, {
      title: 'Tarefa não concluída',
      body: personalBody,
      url: userUrl(userId),
      tag: `miss-${task.id}-${dateKey}`,
      data: { taskId: task.id, kind: 'missed', date: dateKey },
    });
  };

  const notifyAdmins = (task, names, deadline) => {
    const time = formatTime(deadline);
    const summary = names.length
      ? `"${task.title}" não foi concluída por ${names.join(', ')}. O prazo era ${time}.`
      : `"${task.title}" não foi concluída. O prazo era ${time}.`;

    for (const admin of admins) {
      const key = `missadmin:${task.id}:${dateKey}:${admin.id}`;
      if (wasNotified(key)) continue;
      markNotified(key);
      changed = true;
      void sendPushToUser(admin.id, {
        title: 'Tarefa não concluída',
        body: summary,
        url: '/admin/',
        tag: `missadmin-${task.id}-${dateKey}`,
        data: { taskId: task.id, kind: 'missed', date: dateKey },
      });
    }
  };

  for (const task of db.tasks) {
    if (task.recurrence) {
      const missed = missedOccurrencesFor(task, todayKey).find(
        (entry) => entry.date === dateKey,
      );
      if (!missed) continue;
      const names = missed.userIds.map(userName).filter(Boolean);
      for (const userId of missed.userIds) {
        notifyMissedUser(
          task,
          userId,
          missed.deadline,
          `Você não concluiu "${task.title}". O prazo era ${formatTime(missed.deadline)}.`,
        );
      }
      notifyAdmins(task, names, missed.deadline);
      continue;
    }

    if (!task.deadline) continue;
    if (localDateKey(new Date(task.deadline)) !== dateKey) continue;
    const deadlineMs = Date.parse(task.deadline);
    const pending = task.assignments.filter((assignment) => {
      if (assignment.completedAt) return false;
      const assignedAt = Date.parse(assignment.assignedAt);
      return !Number.isFinite(assignedAt) || assignedAt <= deadlineMs;
    });
    if (pending.length === 0) continue;
    const names = pending.map((assignment) => userName(assignment.userId)).filter(Boolean);
    const time = formatTime(task.deadline);

    for (const assignment of pending) {
      notifyMissedUser(
        task,
        assignment.userId,
        task.deadline,
        `Você não concluiu "${task.title}". O prazo era ${time}.`,
      );
    }
    notifyAdmins(task, names, task.deadline);
  }

  if (changed) save();
}

async function sendDueReminders() {
  if (!webpush) return;
  const todayKey = localDateKey();
  const now = Date.now();
  let changed = false;

  const remind = (task, userId, dateKey, stage, deadline) => {
    const key = `rem:${task.id}:${dateKey}:${userId}:${stage}`;
    if (wasNotified(key)) return;
    if (!db.users.some((item) => item.id === userId)) return;
    markNotified(key);
    changed = true;
    void sendPushToUser(userId, {
      title: `Lembrete: ${stageLabel(stage)} para o prazo`,
      body: `"${task.title}" vence ${formatDeadlineLabel(deadline)}.`,
      url: userUrl(userId),
      tag: `rem-${task.id}-${stage}`,
      urgency: stage === '5m' ? 'high' : 'normal',
      data: { taskId: task.id, kind: 'reminder', stage },
    });
  };

  for (const task of db.tasks) {
    if (task.recurrence) {
      const occurrence = occurrenceFor(task, todayKey);
      if (!occurrence || occurrence.state !== 'active') continue;
      const deadlineMs = Date.parse(occurrence.deadline);
      const stage = reminderStageFor(deadlineMs - now);
      if (!stage) continue;

      for (const assignment of task.assignments) {
        if (completionFor(task, occurrence.date, assignment.userId)) continue;
        if (Date.parse(assignment.assignedAt) > deadlineMs) continue;
        remind(task, assignment.userId, occurrence.date, stage, occurrence.deadline);
      }
      continue;
    }

    if (!task.deadline) continue;
    const deadlineMs = Date.parse(task.deadline);
    const stage = reminderStageFor(deadlineMs - now);
    if (!stage) continue;
    const dateKey = localDateKey(new Date(task.deadline));

    for (const assignment of task.assignments) {
      if (assignment.completedAt) continue;
      if (Date.parse(assignment.assignedAt) > deadlineMs) continue;
      remind(task, assignment.userId, dateKey, stage, task.deadline);
    }
  }

  if (changed) save();
}

let lastNotificationDay = localDateKey();
let notificationTickRunning = false;

async function runNotificationTick() {
  if (!webpush || notificationTickRunning) return;
  notificationTickRunning = true;
  try {
    const current = localDateKey();
    if (current !== lastNotificationDay) {
      const previous = lastNotificationDay;
      lastNotificationDay = current;
      await notifyMissedForDate(previous);
    }
    await sendDueReminders();
    pruneNotificationLog();
  } catch (error) {
    console.error('[push] Falha no ciclo de notificações:', error.message);
  } finally {
    notificationTickRunning = false;
  }
}

function startNotificationScheduler() {
  if (!webpush) return;
  const previousDay = localDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
  setTimeout(() => {
    void notifyMissedForDate(previousDay);
    void runNotificationTick();
  }, 5000).unref?.();
  setInterval(() => void runNotificationTick(), 30 * 1000).unref?.();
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
// Rotas — notificações push
// ─────────────────────────────────────────────────────────────
function parsePushSubscription(raw) {
  if (!raw || typeof raw !== 'object') {
    fail(400, 'Assinatura de notificação inválida.');
  }

  const endpoint = text(raw.endpoint);
  if (!endpoint.startsWith('https://') || endpoint.length > 2048) {
    fail(400, 'Endereço de notificação inválido.');
  }
  try {
    new URL(endpoint);
  } catch {
    fail(400, 'Endereço de notificação inválido.');
  }

  const keys = raw.keys && typeof raw.keys === 'object' ? raw.keys : {};
  const p256dh = text(keys.p256dh);
  const auth = text(keys.auth);
  let publicKey;
  let authSecret;
  try {
    publicKey = Buffer.from(p256dh, 'base64url');
    authSecret = Buffer.from(auth, 'base64url');
  } catch {
    fail(400, 'Chaves de notificação inválidas.');
  }
  if (publicKey.length !== 65 || authSecret.length !== 16) {
    fail(400, 'Chaves de notificação inválidas.');
  }

  return { endpoint, keys: { p256dh, auth } };
}

route('GET', '/api/push/config', ({ res }) => {
  sendJson(res, 200, {
    enabled: Boolean(webpush && vapid),
    publicKey: vapid ? vapid.publicKey : null,
  });
});

route('GET', '/api/push/status', ({ req, res, user }) => {
  requireUser(user);
  const endpoint = text(
    new URL(req.url || '/', 'http://localhost').searchParams.get('endpoint') || '',
  ).slice(0, 2048);
  sendJson(res, 200, {
    enabled: Boolean(webpush && vapid),
    subscribed: db.pushSubscriptions.some(
      (item) => item.userId === user.id && item.endpoint === endpoint,
    ),
    devices: db.pushSubscriptions.filter((item) => item.userId === user.id).length,
  });
});

route('POST', '/api/push/subscribe', ({ req, res, body, user }) => {
  requireUser(user);
  if (!webpush || !vapid) fail(503, 'Notificações estão desativadas no servidor.');

  const parsed = parsePushSubscription(body.subscription);
  db.pushSubscriptions = db.pushSubscriptions.filter(
    (item) => item.endpoint !== parsed.endpoint,
  );

  const own = db.pushSubscriptions.filter((item) => item.userId === user.id);
  if (own.length >= 8) {
    const oldest = own
      .slice()
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, own.length - 7);
    const removeIds = new Set(oldest.map((item) => item.id));
    db.pushSubscriptions = db.pushSubscriptions.filter(
      (item) => !removeIds.has(item.id),
    );
  }

  db.pushSubscriptions.push({
    id: uid(),
    userId: user.id,
    endpoint: parsed.endpoint,
    keys: parsed.keys,
    createdAt: nowIso(),
    userAgent: text(req.headers['user-agent']).slice(0, 300),
  });
  save();
  sendJson(res, 201, {
    ok: true,
    serverNow: nowIso(),
    devices: db.pushSubscriptions.filter((item) => item.userId === user.id).length,
  });
});

route('POST', '/api/push/unsubscribe', ({ res, body, user }) => {
  requireUser(user);
  const endpoint = text(body.endpoint).slice(0, 2048);
  if (!endpoint) fail(400, 'Endereço de notificação ausente.');

  const before = db.pushSubscriptions.length;
  db.pushSubscriptions = db.pushSubscriptions.filter(
    (item) => !(item.userId === user.id && item.endpoint === endpoint),
  );
  if (db.pushSubscriptions.length !== before) save();
  sendJson(res, 200, { ok: true, serverNow: nowIso() });
});

route('POST', '/api/push/test', async ({ res, user }) => {
  requireUser(user);
  if (!webpush || !vapid) fail(503, 'Notificações estão desativadas no servidor.');

  const devices = await sendPushToUser(user.id, {
    title: 'Notificações ativadas',
    body: 'A partir de agora você recebe os avisos do Casa em Dia neste dispositivo.',
    url: userUrl(user.id),
    tag: 'push-test',
    data: { kind: 'test' },
  });
  sendJson(res, 200, { ok: true, serverNow: nowIso(), devices });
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
    tasks: visibleTasks.map((task) => taskView(task, todayKey, user)),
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
  void notifyNewAssignees(task, assigneeIds, user);
  const { todayKey, nextResetAt } = dayContext();
  sendJson(res, 201, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey, user),
  });
});

route('PATCH', '/api/tasks/:id', ({ res, params, body, user }) => {
  requireAdmin(user);
  const task = db.tasks.find((item) => item.id === params.id);
  if (!task) fail(404, 'Tarefa não encontrada.');
  const previousAssigneeIds = new Set(task.assignments.map((assignment) => assignment.userId));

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
    db.justifications = (db.justifications || []).filter(
      (item) => item.taskId !== task.id || requested.includes(item.userId),
    );
  }

  const changingType = body.recurring !== undefined && wantsRecurring !== wasRecurring;

  if (changingType) {
    db.justifications = (db.justifications || []).filter((item) => item.taskId !== task.id);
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
  const added = task.assignments
    .filter((assignment) => !previousAssigneeIds.has(assignment.userId))
    .map((assignment) => assignment.userId);
  if (added.length > 0) void notifyNewAssignees(task, added, user);
  const { todayKey, nextResetAt } = dayContext();
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey, user),
  });
});

route('DELETE', '/api/tasks/:id', ({ res, params, user }) => {
  requireAdmin(user);
  const exists = db.tasks.some((task) => task.id === params.id);
  if (!exists) fail(404, 'Tarefa não encontrada.');
  db.tasks = db.tasks.filter((task) => task.id !== params.id);
  db.justifications = (db.justifications || []).filter((item) => item.taskId !== params.id);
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
  const completedAt = nowIso();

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
      completedAt,
    });
  } else {
    if (assignment.completedAt) fail(409, 'Essa tarefa já foi marcada como concluída.');
    assignment.completedAt = completedAt;
  }

  save();
  broadcast();
  void notifyCompletion(task, assignment, user, completedAt);
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    task: taskView(task, todayKey, user),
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
    task: taskView(task, todayKey, user),
  });
});

route('POST', '/api/justifications', ({ res, body, user }) => {
  requireUser(user);
  const taskId = text(body.taskId);
  const task = db.tasks.find((item) => item.id === taskId);
  if (!task) fail(404, 'Tarefa não encontrada.');

  const assignment = (task.assignments || []).find((item) => item.userId === user.id);
  if (!assignment) fail(403, 'Você só pode justificar as tarefas designadas a você.');

  const dateKey = task.recurrence ? text(body.date) : 'once';
  const reason = text(body.reason);
  if (reason.length < 3) {
    fail(400, 'Escreva uma justificativa com pelo menos 3 caracteres.');
  }
  if (reason.length > 500) {
    fail(400, 'A justificativa pode ter no máximo 500 caracteres.');
  }

  const eligibility = justificationEligibility(task, user.id, dateKey);
  if (!eligibility.ok) fail(409, eligibility.message);

  const now = nowIso();
  let record = findJustification(task.id, user.id, dateKey);
  if (record) {
    record.reason = reason;
    record.updatedAt = now;
  } else {
    if (!Array.isArray(db.justifications)) db.justifications = [];
    record = {
      id: uid(),
      taskId: task.id,
      userId: user.id,
      date: dateKey,
      reason,
      createdAt: now,
      updatedAt: now,
    };
    db.justifications.push(record);
  }

  save();
  broadcast();
  const { todayKey, nextResetAt } = dayContext();
  sendJson(res, 200, {
    serverNow: nowIso(),
    serverDay: todayKey,
    nextResetAt,
    justification: record,
    task: taskView(task, todayKey, user),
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
  db.pushSubscriptions = db.pushSubscriptions.filter((item) => item.userId !== target.id);
  for (const task of db.tasks) {
    task.assignments = task.assignments.filter((assignment) => assignment.userId !== target.id);
    if (task.recurrence) {
      task.completions = (task.completions || []).filter((entry) => entry.userId !== target.id);
    }
  }
  const removedTaskIds = new Set(
    db.tasks
      .filter((task) => task.assignments.length === 0)
      .map((task) => task.id),
  );
  db.tasks = db.tasks.filter((task) => task.assignments.length > 0);
  db.justifications = (db.justifications || []).filter(
    (item) => item.userId !== target.id && !removedTaskIds.has(item.taskId),
  );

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
      "worker-src 'self'",
      "manifest-src 'self'",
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

// Manutenções únicas: marcadores em DATA_DIR são processados no boot.
// .complete-all-once conclui tarefas de hoje e únicas; .clear-missed-once
// reinicia o histórico de não concluídas das tarefas fixas.
function completeAllTasksForToday() {
  const completedAt = nowIso();
  const { todayKey } = dayContext();
  for (const task of db.tasks) {
    if (task.recurrence) {
      const occurrence = occurrenceFor(task, todayKey);
      if (!occurrence || occurrence.state !== 'active') continue;
      task.completions = Array.isArray(task.completions) ? task.completions : [];
      for (const assignment of task.assignments) {
        if (completionFor(task, occurrence.date, assignment.userId)) continue;
        task.completions.push({
          date: occurrence.date,
          userId: assignment.userId,
          completedAt,
        });
      }
      continue;
    }
    for (const assignment of task.assignments) {
      if (!assignment.completedAt) assignment.completedAt = completedAt;
    }
  }
}

function clearMissedHistoryForToday() {
  const { todayKey } = dayContext();
  for (const task of db.tasks) {
    if (!task.recurrence) continue;
    if (missedOccurrencesFor(task, todayKey).length === 0) continue;
    task.recurrence.startDate = todayKey;
  }
}

function applyOneTimeMaintenance() {
  const completeFlag = path.join(DATA_DIR, '.complete-all-once');
  if (fs.existsSync(completeFlag)) {
    completeAllTasksForToday();
    try {
      fs.unlinkSync(completeFlag);
    } catch (error) {
      console.warn('[manutenção] Não foi possível remover o marcador:', error.message);
    }
    save();
    console.log('  [manutenção] Tarefas de hoje concluídas.');
  }

  const clearFlag = path.join(DATA_DIR, '.clear-missed-once');
  if (fs.existsSync(clearFlag)) {
    clearMissedHistoryForToday();
    try {
      fs.unlinkSync(clearFlag);
    } catch (error) {
      console.warn('[manutenção] Não foi possível remover o marcador:', error.message);
    }
    save();
    console.log('  [manutenção] Histórico de não concluídas limpo.');
  }
}

applyOneTimeMaintenance();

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
startNotificationScheduler();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\nEncerrando e salvando dados...');
    save().finally(() => process.exit(0));
  });
}

process.on('exit', removeLock);
