'use strict';

/* ============================================================
   Casa em Dia — painel do administrador
   ============================================================ */

const state = {
  me: null,
  users: [],
  tasks: [],
  view: 'tarefas',
  filter: 'todas',
  search: '',
  modal: null,
  justify: null,
  offset: 0,
  serverDay: null,
  nextResetAt: null,
  rolloverPending: false,
};

let lastSignature = '';
let toastTimer = null;
let events = null;
let syncing = false;
let rolloverTimer = null;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const pad = (value) => String(value).padStart(2, '0');
const now = () => Date.now() + state.offset;

/* ── Utilidades ──────────────────────────────────────────── */
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ESCAPES[char]);

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function tone(id) {
  let hash = 0;
  const value = String(id || '');
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash % 6;
}

function startOfDay(timestamp) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

const timeFormatter = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dayFormatter = new Intl.DateTimeFormat('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
const fullDayFormatter = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });

function formatDeadline(iso) {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '—';
  const date = new Date(timestamp);
  const today = new Date(now());
  const diffDays = Math.round((startOfDay(timestamp) - startOfDay(today.getTime())) / 86_400_000);
  const time = timeFormatter.format(date);

  if (diffDays === 0) return `hoje, ${time}`;
  if (diffDays === 1) return `amanhã, ${time}`;
  if (diffDays === -1) return `ontem, ${time}`;

  if (date.getFullYear() !== today.getFullYear()) {
    return `${new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(date)}, ${time}`;
  }
  return `${dayFormatter.format(date)}, ${time}`;
}

function formatLongDate(timestamp) {
  const value = fullDayFormatter.format(new Date(timestamp));
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function toLocalInput(value) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dateKey(value = now()) {
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value || '');
}

function humanGap(milliseconds) {
  const total = Math.max(0, Math.floor(Math.abs(milliseconds) / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;

  if (days > 0) return `${days}d ${pad(hours)}h`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}

function countdownLabel(deadlineTimestamp) {
  const diff = deadlineTimestamp - now();
  if (diff <= 0) return `atrasada há ${humanGap(diff)}`;
  return `faltam ${humanGap(diff)}`;
}

function urgency(deadlineTimestamp) {
  const diff = deadlineTimestamp - now();
  if (diff <= 0) return 'late';
  if (diff <= 30 * 60 * 1000) return 'crit';
  if (diff <= 2 * 60 * 60 * 1000) return 'warn';
  return 'ok';
}

function isToday(iso) {
  const date = new Date(iso);
  const reference = new Date(now());
  return (
    date.getFullYear() === reference.getFullYear() &&
    date.getMonth() === reference.getMonth() &&
    date.getDate() === reference.getDate()
  );
}

/* ── Ícones ──────────────────────────────────────────────── */
function svg(inner) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

const icons = {
  check: svg('<path d="m5 12.5 4.2 4.2L19 6.8"/>'),
  clock: svg('<circle cx="12" cy="12" r="8.2"/><path d="M12 7.4V12l3.2 2"/>'),
  edit: svg('<path d="M4 20h4.1L18.3 9.8l-4.1-4.1L4 15.9V20Z"/><path d="m13.2 6.7 4.1 4.1"/>'),
  trash: svg('<path d="M4.6 7h14.8"/><path d="M9.6 7V4.7h4.8V7"/><path d="m6.6 7 .9 12.3h9L17.4 7"/><path d="M10.3 10.6v5.5M13.7 10.6v5.5"/>'),
  undo: svg('<path d="M9 7.2 4.8 11.4 9 15.6"/><path d="M5.2 11.4h8.1a5.1 5.1 0 0 1 0 10.2h-2.4"/>'),
  x: svg('<path d="m6 6 12 12"/><path d="M18 6 6 18"/>'),
  plus: svg('<path d="M12 5.6v12.8"/><path d="M5.6 12h12.8"/>'),
  alert: svg('<path d="M12 4.6 21 19.4H3L12 4.6Z"/><path d="M12 9.9v4.2"/><path d="M12 17.1h.01"/>'),
  list: svg('<path d="M8.6 6.6h10.8"/><path d="M8.6 12h10.8"/><path d="M8.6 17.4h10.8"/><path d="M4.7 6.6h.01"/><path d="M4.7 12h.01"/><path d="M4.7 17.4h.01"/>'),
  users: svg('<circle cx="9" cy="8.4" r="3.2"/><path d="M3.6 19.3c.5-3 2.7-4.9 5.4-4.9s4.9 1.9 5.4 4.9"/><path d="M15.6 6.1a3 3 0 0 1 0 5.9"/><path d="M16.9 14.6c2 .5 3.4 2.2 3.8 4.6"/>'),
  repeat: svg('<path d="M17.6 4.8v4.2h-4.2"/><path d="M6.4 19.2v-4.2h4.2"/><path d="M17.2 9.1A6.7 6.7 0 0 0 5.8 6.4L4.7 7.5"/><path d="M6.8 14.9a6.7 6.7 0 0 0 11.4 2.7l1.1-1.1"/>'),
  missed: svg('<circle cx="12" cy="12" r="8.2"/><path d="m9 9 6 6"/><path d="m15 9-6 6"/>'),
  note: svg('<path d="M6.3 4.7h9.2l3.2 3.2v11.4H6.3V4.7Z"/><path d="M15.2 4.7v3.5h3.5"/><path d="M9 11.4h6M9 15h4.4"/>'),
  search: svg('<circle cx="11" cy="11" r="6.2"/><path d="m19 19-4.2-4.2"/>'),
};

/* ── API ─────────────────────────────────────────────────── */
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'X-Requested-With': 'casa-em-dia' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('Sem conexão com o servidor. Verifique se ele está rodando.');
  }

  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }

  if (data && data.serverNow) {
    state.offset = Date.parse(data.serverNow) - Date.now();
  }

  if (!response.ok) {
    const error = new Error(data.error || 'Não foi possível concluir a ação.');
    error.status = response.status;
    throw error;
  }

  return data;
}

function applyState(data) {
  if (!data || !data.me) return;
  state.me = data.me;
  state.users = Array.isArray(data.users) ? data.users : [];
  state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
  if (data.serverNow) state.offset = Date.parse(data.serverNow) - Date.now();
  if (data.serverDay) state.serverDay = data.serverDay;
  if (data.nextResetAt) state.nextResetAt = data.nextResetAt;
  scheduleRollover();
}

function scheduleRollover() {
  if (rolloverTimer) clearTimeout(rolloverTimer);
  rolloverTimer = null;
  if (!state.nextResetAt) return;

  const target = Date.parse(state.nextResetAt);
  if (!Number.isFinite(target)) return;

  const delay = Math.max(1000, target - now() + 800);
  rolloverTimer = setTimeout(() => {
    rolloverTimer = null;
    syncFromServer();
  }, delay);
}

async function refresh() {
  const data = await api('/api/state');
  if (data.me.role !== 'admin') {
    window.location.replace('/usuario/');
    return;
  }
  applyState(data);
  render();
}

async function syncFromServer() {
  if (!state.me || syncing) return;
  syncing = true;
  try {
    const data = await api('/api/state');
    if (data.me.role !== 'admin') {
      window.location.replace('/usuario/');
      return;
    }
    applyState(data);
    if (!state.modal) render();
  } catch (error) {
    if (error.status === 401) window.location.replace('/');
  } finally {
    syncing = false;
  }
}

/* ── Tempo real ──────────────────────────────────────────── */
function startEvents() {
  if (events) return;
  events = new EventSource('/api/events');
  events.addEventListener('update', () => syncFromServer());
}

function statusSignature() {
  const parts = [];
  for (const task of state.tasks) {
    parts.push(
      `${task.id}:${task.occurrence ? task.occurrence.state : ''}:${task.occurrence ? task.occurrence.date || '' : ''}`,
    );
    for (const assignment of task.assignments) {
      parts.push(`${task.id}:${assignment.userId}:${assignmentStatus(task, assignment)}`);
    }
    parts.push(
      `${task.id}:just:${(task.justifications || [])
        .map((item) => `${item.userId}:${item.date}:${item.updatedAt || ''}`)
        .join(',')}`,
    );
  }
  return parts.join('|');
}

function paintClock() {
  const nodes = $$('[data-clock]');
  if (nodes.length === 0) return;
  const date = new Date(now());
  const value = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  for (const node of nodes) node.textContent = value;
}

function tick() {
  if (!state.me) return;
  paintClock();

  if (state.nextResetAt) {
    const resetAt = Date.parse(state.nextResetAt);
    if (Number.isFinite(resetAt) && now() >= resetAt && !state.rolloverPending) {
      state.rolloverPending = true;
      syncFromServer().finally(() => {
        state.rolloverPending = false;
      });
    }
  }

  if (statusSignature() !== lastSignature && !state.modal) {
    render();
    return;
  }

  for (const node of $$('[data-deadline]')) {
    const deadline = Number(node.dataset.deadline);
    if (!Number.isFinite(deadline)) continue;
    node.textContent = countdownLabel(deadline);
    node.className = `countdown ${urgency(deadline)}`;
  }
}

/* ── Regras de status ────────────────────────────────────── */
function isActiveTask(task) {
  return !task.recurring || Boolean(task.occurrence && task.occurrence.state === 'active');
}

function assignmentStatus(task, assignment) {
  if (!isActiveTask(task)) return 'rest';
  const deadline = Date.parse(task.deadline);
  if (assignment.completedAt) {
    return Date.parse(assignment.completedAt) <= deadline ? 'done' : 'late-done';
  }
  return deadline <= now() ? 'overdue' : 'pending';
}

function justificationFor(task, date, userId) {
  return (
    (task.justifications || []).find(
      (item) => item.userId === userId && item.date === date,
    ) || null
  );
}

function currentJustifyDate(task) {
  if (!task.recurrence) return 'once';
  return task.occurrence && task.occurrence.date ? task.occurrence.date : null;
}

function currentJustificationsForTask(task) {
  if (!isActiveTask(task)) return [];
  const date = currentJustifyDate(task);
  if (!date) return [];
  return (task.justifications || []).filter((item) => {
    if (item.date !== date) return false;
    const assignment = task.assignments.find((entry) => entry.userId === item.userId);
    if (!assignment) return false;
    const status = assignmentStatus(task, assignment);
    return status === 'overdue' || status === 'late-done';
  });
}

function currentJustificationFor(task, userId) {
  const date = currentJustifyDate(task);
  if (!date) return null;
  return justificationFor(task, date, userId);
}

function taskSummary(task) {
  const summary = {
    total: task.assignments.length,
    pending: 0,
    overdue: 0,
    overdueUnjustified: 0,
    done: 0,
    lateDone: 0,
    justified: 0,
    active: isActiveTask(task),
  };
  if (!summary.active) return summary;

  for (const assignment of task.assignments) {
    const status = assignmentStatus(task, assignment);
    if (status === 'pending') summary.pending += 1;
    else if (status === 'overdue') {
      summary.overdue += 1;
      if (!currentJustificationFor(task, assignment.userId)) {
        summary.overdueUnjustified += 1;
      }
    } else if (status === 'done') summary.done += 1;
    else summary.lateDone += 1;
  }
  summary.justified = currentJustificationsForTask(task).length;
  return summary;
}

function taskRank(task) {
  if (!isActiveTask(task)) return 3;
  const summary = taskSummary(task);
  if (summary.overdue > 0) return 0;
  if (summary.pending > 0) return 1;
  return 2;
}

function lastCompletion(task) {
  let latest = 0;
  for (const assignment of task.assignments) {
    if (assignment.completedAt) latest = Math.max(latest, Date.parse(assignment.completedAt));
  }
  return latest;
}

function compareTasks(a, b) {
  const rankA = taskRank(a);
  const rankB = taskRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === 3) return 0;
  if (rankA === 2) return lastCompletion(b) - lastCompletion(a);
  return Date.parse(a.deadline) - Date.parse(b.deadline);
}

function matchesFilter(task) {
  if (state.filter === 'todas') return true;
  if (!isActiveTask(task)) return false;
  const summary = taskSummary(task);
  if (state.filter === 'pendentes') return summary.pending > 0 || summary.overdue > 0;
  if (state.filter === 'atrasadas') return summary.overdueUnjustified > 0;
  if (state.filter === 'justificadas') return summary.justified > 0;
  if (state.filter === 'concluidas') {
    return summary.total > 0 && summary.pending === 0 && summary.overdue === 0;
  }
  return true;
}

function matchesSearch(task) {
  const query = state.search.trim().toLowerCase();
  if (!query) return true;
  if (task.title.toLowerCase().includes(query)) return true;
  if (task.description.toLowerCase().includes(query)) return true;
  return task.assignments.some((assignment) => assignment.name.toLowerCase().includes(query));
}

function filterCounts() {
  const counts = {
    todas: state.tasks.length,
    pendentes: 0,
    atrasadas: 0,
    justificadas: 0,
    concluidas: 0,
  };
  for (const task of state.tasks) {
    if (!isActiveTask(task)) continue;
    const summary = taskSummary(task);
    if (summary.pending > 0 || summary.overdue > 0) counts.pendentes += 1;
    if (summary.overdueUnjustified > 0) counts.atrasadas += 1;
    if (summary.justified > 0) counts.justificadas += 1;
    if (summary.total > 0 && summary.pending === 0 && summary.overdue === 0) counts.concluidas += 1;
  }
  return counts;
}

function missedRecords() {
  const records = [];
  for (const task of state.tasks) {
    if (!task.recurring || !Array.isArray(task.missedOccurrences)) continue;
    const names = new Map(task.assignments.map((assignment) => [assignment.userId, assignment.name]));
    for (const entry of task.missedOccurrences) {
      const userIds = entry.userIds || [];
      const missedIds = userIds.filter(
        (userId) => !justificationFor(task, entry.date, userId),
      );
      if (missedIds.length === 0) continue;
      const missed = missedIds.map((userId) => names.get(userId)).filter(Boolean);
      if (missed.length === 0) continue;
      const justified = userIds
        .filter((userId) => justificationFor(task, entry.date, userId))
        .map((userId) => names.get(userId))
        .filter(Boolean);
      records.push({ task, entry, missed, justified });
    }
  }

  return records.sort(
    (a, b) =>
      b.entry.date.localeCompare(a.entry.date) ||
      a.task.title.localeCompare(b.task.title, 'pt-BR'),
  );
}

function justificationRecords() {
  const records = [];
  for (const task of state.tasks) {
    for (const item of task.justifications || []) {
      const assignment = task.assignments.find((entry) => entry.userId === item.userId);
      if (!assignment) continue;
      let kind = 'past';
      let label = 'Justificativa';
      let tone = 'open';
      let deadline = null;
      let dateLabel = formatDateKey(item.date);
      let timeLabel = '';

      if (!task.recurrence) {
        deadline = task.deadline;
        dateLabel = formatDateKey(dateKey(Date.parse(task.deadline)));
        timeLabel = timeFormatter.format(new Date(task.deadline));
        const status = assignmentStatus(task, assignment);
        if (status === 'late-done') {
          kind = 'late';
          label = 'Concluída com atraso';
          tone = 'amber';
        } else if (status === 'overdue') {
          kind = 'overdue';
          label = 'Atrasada';
          tone = 'late';
        } else if (status === 'done') {
          kind = 'done';
          label = 'Concluída no prazo';
          tone = 'done';
        } else {
          label = 'Em aberto';
        }
      } else if (isActiveTask(task) && task.occurrence && task.occurrence.date === item.date) {
        deadline = task.occurrence.deadline;
        timeLabel = deadline ? timeFormatter.format(new Date(deadline)) : '';
        const status = assignmentStatus(task, assignment);
        if (status === 'late-done') {
          kind = 'late';
          label = 'Concluída com atraso';
          tone = 'amber';
        } else if (status === 'overdue') {
          kind = 'overdue';
          label = 'Atrasada';
          tone = 'late';
        } else if (status === 'done') {
          kind = 'done';
          label = 'Concluída no prazo';
          tone = 'done';
        } else {
          label = 'Em aberto';
        }
      } else {
        const missed = (task.missedOccurrences || []).find((entry) => entry.date === item.date);
        if (missed) {
          kind = 'missed';
          label = 'Não concluída';
          tone = 'missed';
          deadline = missed.deadline;
          timeLabel = timeFormatter.format(new Date(deadline));
        }
      }

      records.push({ task, item, assignment, kind, label, tone, deadline, dateLabel, timeLabel });
    }
  }

  return records.sort(
    (a, b) =>
      String(b.item.updatedAt || '').localeCompare(String(a.item.updatedAt || '')) ||
      String(b.item.date || '').localeCompare(String(a.item.date || '')),
  );
}

function missedCount() {
  return missedRecords().length;
}

function adminStats() {
  let active = 0;
  let overdue = 0;
  let doneToday = 0;

  for (const task of state.tasks) {
    if (!isActiveTask(task)) continue;
    const summary = taskSummary(task);
    if (summary.pending > 0 || summary.overdue > 0) active += 1;
    if (summary.overdue > 0) overdue += 1;
    for (const assignment of task.assignments) {
      if (assignment.completedAt && isToday(assignment.completedAt)) doneToday += 1;
    }
  }

  return {
    active,
    overdue,
    missed: missedCount(),
    justified: justificationRecords().length,
    doneToday,
    people: state.users.length,
  };
}

/* ── Renderização ────────────────────────────────────────── */
function paintChrome() {
  const avatar = $('[data-me-avatar]');
  if (!avatar || !state.me) return;

  avatar.textContent = initials(state.me.name);
  avatar.className = `avatar tone-${tone(state.me.id)}`;
  $('[data-me-name]').textContent = state.me.name;
  $('[data-count-tasks]').textContent = String(state.tasks.length);
  $('[data-count-users]').textContent = String(state.users.length);
  $('[data-count-missed]').textContent = String(missedCount());
  $('[data-count-justified]').textContent = String(justificationRecords().length);

  for (const button of $$('.nav-link')) {
    button.classList.toggle('is-active', button.dataset.view === state.view);
  }

  const titles = {
    tarefas: ['Tarefas da casa', 'Crie, distribua e acompanhe os prazos da casa.'],
    'nao-concluidas': [
      'Tarefas não concluídas',
      'Ocorrências de tarefas fixas que fecharam o dia sem conclusão nos últimos 30 dias.',
    ],
    justificativas: [
      'Justificativas',
      'Explicações enviadas para tarefas atrasadas ou que fecharam o dia sem conclusão.',
    ],
    equipe: ['Equipe da casa', 'Quem participa das tarefas e como está o ritmo de cada um.'],
  };
  const [title, subtitle] = titles[state.view] || titles.tarefas;
  $('[data-page-title]').textContent = title;
  $('[data-page-subtitle]').textContent = subtitle;
  $('[data-date]').textContent = formatLongDate(now());
  paintClock();
  document.title = `${title} — Casa em Dia`;
}

function render() {
  if (!state.me) return;
  paintChrome();
  if (state.view === 'equipe') $('#view').innerHTML = teamView();
  else if (state.view === 'nao-concluidas') $('#view').innerHTML = missedView();
  else if (state.view === 'justificativas') $('#view').innerHTML = justificationsView();
  else $('#view').innerHTML = tasksView();
  renderModal();
  renderJustifyModal();
  lastSignature = statusSignature();
}

function renderFatal(message) {
  $('#view').innerHTML = `
    <div class="fatal">
      <h2>Não foi possível carregar o painel</h2>
      <p>${esc(message || 'Tente novamente em alguns instantes.')}</p>
      <button class="btn btn-primary" type="button" data-action="retry">Tentar de novo</button>
    </div>`;
}

function statsRow(items) {
  return `<div class="stats">${items
    .map(
      (item) => `
      <div class="stat ${item.tone || ''}">
        <span class="stat-icon">${item.icon}</span>
        <span>
          <span class="stat-value">${item.value}</span>
          <span class="stat-label">${item.label}</span>
        </span>
      </div>`,
    )
    .join('')}</div>`;
}

function tasksView() {
  const stats = adminStats();
  const cards = [
    { icon: icons.list, value: stats.active, label: 'tarefas ativas', tone: '' },
    { icon: icons.alert, value: stats.overdue, label: 'tarefas em atraso', tone: 'c-red' },
    { icon: icons.missed, value: stats.missed, label: 'não concluídas', tone: 'c-amber' },
    { icon: icons.note, value: stats.justified, label: 'justificativas', tone: 'c-blue' },
    { icon: icons.check, value: stats.doneToday, label: 'conclusões hoje', tone: 'c-green' },
    { icon: icons.users, value: stats.people, label: 'pessoas na casa', tone: 'c-blue' },
  ];

  return `
    ${statsRow(cards)}
    <div class="toolbar">
      ${filterChips()}
      <label class="search">
        ${icons.search}
        <input type="search" data-search value="${esc(state.search)}" placeholder="Buscar tarefa ou pessoa" aria-label="Buscar tarefa ou pessoa">
      </label>
    </div>
    <div class="task-list" id="task-list">${taskCards()}</div>`;
}

function missedView() {
  const records = missedRecords();
  const justifiedTotal = justificationRecords().length;

  if (records.length === 0) {
    return `
      <div class="empty">
        <div class="empty-icon">${icons.check}</div>
        <h3>Nenhuma ocorrência não concluída</h3>
        <p>Nos últimos 30 dias, todas as tarefas fixas foram concluídas, marcadas como atrasadas ou justificadas.</p>
        <button class="btn btn-primary" type="button" data-action="view" data-view="tarefas">${icons.list} Ver tarefas</button>
      </div>`;
  }

  return `
    <div class="missed-summary">
      <span class="missed-total">${records.length}</span>
      <span class="missed-summary-copy">
        <strong>${records.length === 1 ? 'ocorrência não concluída' : 'ocorrências não concluídas'}</strong>
        <small>nos últimos 30 dias${justifiedTotal ? ` · ${justifiedTotal} ${justifiedTotal === 1 ? 'justificativa' : 'justificativas'} em Justificativas` : ''}</small>
      </span>
      <button class="btn btn-ghost btn-sm" type="button" data-action="view" data-view="tarefas">${icons.list} Ver tarefas</button>
    </div>
    <div class="missed-list">${records.map((record) => missedRow(record)).join('')}</div>`;
}

function missedRow(record) {
  const { task, entry, missed, justified } = record;
  const deadlineTime = timeFormatter.format(new Date(entry.deadline));
  const people = missed.join(', ');
  const ownMissed =
    (entry.userIds || []).includes(state.me.id) &&
    !justificationFor(task, entry.date, state.me.id);
  const openButton = `<button class="btn btn-ghost btn-sm" type="button" data-action="open-missed-task" data-task="${task.id}">
        ${icons.list} Abrir tarefa
      </button>`;
  const justifyButton = ownMissed
    ? `<button class="justify-trigger" type="button" data-action="open-justify" data-task="${task.id}" data-date="${entry.date}">Justificar</button>`
    : '';
  const justifiedNote = justified.length
    ? ` · ${esc(justified.join(', '))} ${justified.length === 1 ? 'justificou' : 'justificaram'}`
    : '';

  return `
    <article class="missed-row">
      <div class="missed-date">
        <strong>${formatDateKey(entry.date)}</strong>
        <span>${deadlineTime}</span>
      </div>
      <div class="missed-main">
        <div class="missed-title">
          <h3>${esc(task.title)}</h3>
          ${recurrenceBadge(task)}
        </div>
        <p class="missed-note">Não concluída por <strong>${esc(people)}</strong> · prazo era ${deadlineTime}${justifiedNote}</p>
      </div>
      <div class="missed-actions">
        ${justifyButton}
        ${openButton}
      </div>
    </article>`;
}

function justificationsView() {
  const records = justificationRecords();
  if (records.length === 0) {
    return `
      <div class="empty">
        <div class="empty-icon">${icons.note}</div>
        <h3>Nenhuma justificativa</h3>
        <p>Quando alguém justificar uma tarefa atrasada ou não concluída, a explicação aparece aqui.</p>
        <button class="btn btn-primary" type="button" data-action="view" data-view="tarefas">${icons.list} Ver tarefas</button>
      </div>`;
  }

  return `
    <div class="missed-summary">
      <span class="missed-total">${records.length}</span>
      <span class="missed-summary-copy">
        <strong>${records.length === 1 ? 'justificativa registrada' : 'justificativas registradas'}</strong>
        <small>tarefas atrasadas e não concluídas</small>
      </span>
      <button class="btn btn-ghost btn-sm" type="button" data-action="view" data-view="nao-concluidas">${icons.missed} Não concluídas</button>
    </div>
    <div class="missed-list">${records.map((record) => justificationRow(record)).join('')}</div>`;
}

function justificationRow(record) {
  const { task, item, assignment, label, tone, dateLabel, timeLabel } = record;
  const own = item.userId === state.me.id;
  const editButton = own
    ? `<button class="justify-trigger" type="button" data-action="open-justify" data-task="${task.id}" data-date="${item.date}">Editar justificativa</button>`
    : '';
  const sentAt = item.updatedAt
    ? `Atualizada em ${formatDeadline(item.updatedAt)}`
    : '';

  return `
    <article class="missed-row justified-row">
      <div class="missed-date">
        <strong>${esc(dateLabel)}</strong>
        <span>${esc(timeLabel || '—')}</span>
      </div>
      <div class="missed-main">
        <div class="missed-title">
          <h3>${esc(task.title)}</h3>
          ${recurrenceBadge(task)}
          <span class="pill ${tone}">${esc(label)}</span>
        </div>
        <p class="missed-note">Justificativa de <strong>${esc(assignment.name)}</strong>${sentAt ? ` · ${sentAt}` : ''}</p>
        <div class="justify-box">
          <p class="justify-reason">${esc(item.reason)}</p>
        </div>
      </div>
      <div class="missed-actions">
        ${editButton}
        <button class="btn btn-ghost btn-sm" type="button" data-action="open-missed-task" data-task="${task.id}">
          ${icons.list} Abrir tarefa
        </button>
      </div>
    </article>`;
}

function filterChips() {
  const counts = filterCounts();
  const options = [
    ['todas', 'Todas'],
    ['pendentes', 'Pendentes'],
    ['atrasadas', 'Atrasadas'],
    ['justificadas', 'Justificadas'],
    ['concluidas', 'Concluídas'],
  ];

  return `<div class="chips">${options
    .map(
      ([key, label]) => `
      <button class="chip ${state.filter === key ? 'is-active' : ''}" type="button" data-action="filter" data-filter="${key}">
        ${label} <span class="count">${counts[key]}</span>
      </button>`,
    )
    .join('')}</div>`;
}

function taskCards() {
  const tasks = state.tasks
    .filter((task) => matchesFilter(task) && matchesSearch(task))
    .sort(compareTasks);

  if (tasks.length === 0) return emptyState();
  return tasks.map((task) => taskCard(task)).join('');
}

function recurrenceBadge(task) {
  if (!task.recurring || !task.recurrence) return '';
  return `<span class="recur-badge" title="Tarefa fixa, todos os dias">${icons.repeat}<span>DIÁRIA · ${esc(task.recurrence.time)}</span></span>`;
}

function previousStatusInfo(task) {
  const previous = task.previousOccurrence;
  if (!previous || !Array.isArray(previous.assignments) || previous.assignments.length === 0) {
    return null;
  }

  const counts = { done: 0, late: 0, missed: 0 };
  for (const assignment of previous.assignments) {
    if (assignment.status === 'done') counts.done += 1;
    else if (assignment.status === 'late') counts.late += 1;
    else counts.missed += 1;
  }

  const parts = [];
  if (counts.missed) {
    parts.push(`${counts.missed} não ${counts.missed === 1 ? 'concluída' : 'concluídas'}`);
  }
  if (counts.late) parts.push(`${counts.late} ${counts.late === 1 ? 'atrasada' : 'atrasadas'}`);
  if (counts.done) parts.push(`${counts.done} ${counts.done === 1 ? 'concluída' : 'concluídas'}`);
  if (parts.length === 0) return null;

  const tone = counts.missed ? 'missed' : counts.late ? 'late' : 'done';
  return {
    tone,
    text: `Última: ${parts.join(' · ')}`,
    title: `Última ocorrência: ${formatDeadline(previous.deadline)}`,
  };
}

function taskCard(task) {
  const previous = previousStatusInfo(task);

  if (!isActiveTask(task)) {
    const occurrence = task.occurrence || {};
    const isExcluded = occurrence.state === 'excluded';
    const nextLabel = occurrence.nextDeadline ? formatDeadline(occurrence.nextDeadline) : null;
    const note = isExcluded
      ? `Hoje não se aplica${nextLabel ? ` · volta ${nextLabel}` : ''}`
      : `Ainda não começou${nextLabel ? ` · começa ${nextLabel}` : ''}`;
    const pill = isExcluded
      ? '<span class="pill rest">Hoje não</span>'
      : '<span class="pill upcoming">Ainda não começou</span>';
    const description = task.description
      ? `<p class="task-desc">${esc(task.description)}</p>`
      : '';

    return `
      <article class="task-card ${isExcluded ? 'rest' : 'upcoming'}">
        <div class="task-main">
          <div class="task-title-row">
            <h3>${esc(task.title)}</h3>
            ${recurrenceBadge(task)}
            ${pill}
          </div>
          ${description}
          <div class="task-meta">
            <span class="meta-item rest-note">${icons.repeat}<span>${note}</span></span>
            ${previous ? `<span class="meta-dot">·</span><span class="prev-status ${previous.tone}" title="${esc(previous.title)}">${previous.text}</span>` : ''}
            <span class="meta-dot">·</span>
            <span class="meta-item">${task.assignments.length} ${task.assignments.length === 1 ? 'responsável' : 'responsáveis'}</span>
          </div>
        </div>
        <div class="task-side">${adminSide(task)}</div>
      </article>`;
  }

  const deadlineTimestamp = Date.parse(task.deadline);
  const statuses = task.assignments.map((assignment) => assignmentStatus(task, assignment));
  const hasOverdue = statuses.includes('overdue');
  const hasLateDone = statuses.includes('late-done');
  const allDone =
    statuses.length > 0 &&
    statuses.every((status) => status === 'done' || status === 'late-done');
  const hasPending = statuses.some((status) => status === 'pending' || status === 'overdue');

  let cardClass = 'open';
  if (hasOverdue) cardClass = 'late';
  else if (allDone && task.recurring && hasLateDone) cardClass = 'late-done';
  else if (allDone) cardClass = 'done';
  else if (hasPending && urgency(deadlineTimestamp) !== 'ok') cardClass = 'soon';

  let pill = '<span class="pill open">Em aberto</span>';
  if (hasOverdue) pill = '<span class="pill late">Atrasada</span>';
  else if (allDone) {
    if (task.recurring && hasLateDone) {
      pill = '<span class="pill amber">Atrasada</span>';
    } else {
      pill = `<span class="pill ${hasLateDone ? 'amber' : 'done'}">${hasLateDone ? 'Concluída com atraso' : 'Concluída'}</span>`;
    }
  }

  const countdown = hasPending
    ? `<span class="countdown ${urgency(deadlineTimestamp)}" data-deadline="${deadlineTimestamp}">${countdownLabel(deadlineTimestamp)}</span>`
    : '';

  const description = task.description
    ? `<p class="task-desc">${esc(task.description)}</p>`
    : '';

  const currentJustifications = currentJustificationsForTask(task);
  const justifyPill = currentJustifications.length
    ? '<span class="pill justified">Justificada</span>'
    : '';
  const justificationsBox = currentJustifications.length
    ? `<div class="justify-box">
        <div class="justify-box-head">
          <span class="justify-box-label">${currentJustifications.length === 1 ? 'Justificativa' : 'Justificativas'}</span>
          <span class="justify-box-meta">${currentJustifications.length} ${currentJustifications.length === 1 ? 'registro' : 'registros'}</span>
        </div>
        ${currentJustifications
          .map(
            (item) =>
              `<p class="justify-reason"><strong>${esc(item.userName || 'Pessoa')}:</strong> ${esc(item.reason)}</p>`,
          )
          .join('')}
      </div>`
    : '';

  return `
    <article class="task-card ${cardClass}">
      <div class="task-main">
        <div class="task-title-row">
          <h3>${esc(task.title)}</h3>
          ${recurrenceBadge(task)}
          ${pill}
          ${justifyPill}
        </div>
        ${description}
        <div class="task-meta">
          <span class="meta-item">${icons.clock}<span>Prazo ${formatDeadline(task.deadline)}</span></span>
          ${countdown ? `<span class="meta-dot">·</span>${countdown}` : ''}
          ${previous ? `<span class="meta-dot">·</span><span class="prev-status ${previous.tone}" title="${esc(previous.title)}">${previous.text}</span>` : ''}
          <span class="meta-dot">·</span>
          <span class="meta-item">${task.assignments.length} ${task.assignments.length === 1 ? 'responsável' : 'responsáveis'}</span>
        </div>
        ${justificationsBox}
      </div>
      <div class="task-side">${adminSide(task)}</div>
    </article>`;
}

function personChip(task, assignment) {
  const status = assignmentStatus(task, assignment);
  const labels = {
    pending: 'pendente',
    overdue: 'em atraso',
    done: 'concluída no prazo',
    'late-done': task.recurring ? 'atrasada' : 'concluída com atraso',
  };
  const time = assignment.completedAt
    ? ` às ${timeFormatter.format(new Date(assignment.completedAt))}`
    : '';
  const undo =
    status === 'done' || status === 'late-done'
      ? `<button class="person-undo" type="button" data-action="reopen" data-task="${task.id}" data-user="${assignment.userId}" title="Reabrir tarefa de ${esc(assignment.name)}" aria-label="Reabrir tarefa de ${esc(assignment.name)}">${icons.undo}</button>`
      : '';

  return `<span class="person ${status}" title="${esc(assignment.name)}: ${labels[status]}${time}">
    <span class="person-dot"></span>${esc(assignment.name)}${undo}
  </span>`;
}

function adminSide(task) {
  if (!isActiveTask(task)) {
    const people = task.assignments
      .map((assignment) => `<span class="person">${esc(assignment.name)}</span>`)
      .join('');

    return `
      <div class="people">${people}</div>
      <div class="task-actions">
        <button class="icon-btn" type="button" data-action="edit-task" data-task="${task.id}" title="Editar tarefa" aria-label="Editar tarefa">${icons.edit}</button>
        <button class="icon-btn danger" type="button" data-action="delete-task" data-task="${task.id}" title="Excluir tarefa" aria-label="Excluir tarefa">${icons.trash}</button>
      </div>`;
  }

  const mine = task.assignments.find((assignment) => assignment.userId === state.me.id);
  const mineStatus = mine ? assignmentStatus(task, mine) : null;
  const canCompleteMine = mine && (mineStatus === 'pending' || mineStatus === 'overdue');
  const canJustifyMine = mine && (mineStatus === 'overdue' || mineStatus === 'late-done');
  const mineJustification = mine ? currentJustificationFor(task, state.me.id) : null;
  const justifyDate = currentJustifyDate(task);

  return `
    <div class="people">${task.assignments.map((assignment) => personChip(task, assignment)).join('')}</div>
    ${
      canCompleteMine
        ? `<button class="btn btn-primary btn-sm" type="button" data-action="complete" data-task="${task.id}" data-user="${state.me.id}">${icons.check} Concluir minha parte</button>`
        : ''
    }
    ${
      canJustifyMine && justifyDate
        ? `<button class="justify-trigger" type="button" data-action="open-justify" data-task="${task.id}" data-date="${justifyDate}">${mineJustification ? 'Editar justificativa' : 'Justificar atraso'}</button>`
        : ''
    }
    <div class="task-actions">
      <button class="icon-btn" type="button" data-action="edit-task" data-task="${task.id}" title="Editar tarefa" aria-label="Editar tarefa">${icons.edit}</button>
      <button class="icon-btn danger" type="button" data-action="delete-task" data-task="${task.id}" title="Excluir tarefa" aria-label="Excluir tarefa">${icons.trash}</button>
    </div>`;
}

function emptyState() {
  if (state.search.trim()) {
    return `
      <div class="empty">
        <div class="empty-icon">${icons.search}</div>
        <h3>Nenhum resultado</h3>
        <p>Não encontramos tarefas para “${esc(state.search.trim())}”. Tente outro termo.</p>
      </div>`;
  }

  const messages = {
    todas: ['Nenhuma tarefa por aqui', 'Crie a primeira tarefa da casa, defina o horário limite e distribua entre as pessoas.'],
    pendentes: ['Nenhuma pendência', 'Não há tarefas em aberto neste filtro.'],
    atrasadas: ['Nada atrasado', 'As tarefas atrasadas já justificadas ficam no filtro Justificadas.'],
    justificadas: ['Nada justificado', 'Quando alguém justificar uma tarefa atrasada, ela aparece aqui.'],
    concluidas: ['Ainda nada concluído', 'Quando uma tarefa for marcada como concluída, ela aparece aqui.'],
  };
  const [title, description] = messages[state.filter] || messages.todas;

  return `
    <div class="empty">
      <div class="empty-icon">${icons.check}</div>
      <h3>${title}</h3>
      <p>${description}</p>
      ${
        state.filter === 'todas'
          ? `<button class="btn btn-primary" type="button" data-action="open-task">${icons.plus} Criar tarefa</button>`
          : ''
      }
    </div>`;
}

function teamView() {
  return `
    <div class="team-head">
      <div>
        <h2>Pessoas da casa</h2>
        <p>${state.users.length} ${state.users.length === 1 ? 'conta cadastrada' : 'contas cadastradas'}</p>
      </div>
    </div>
    <div class="team-grid">${state.users.map((user) => memberCard(user)).join('')}</div>`;
}

function userTaskStats(userId) {
  const stats = { open: 0, done: 0, overdue: 0 };
  for (const task of state.tasks) {
    if (!isActiveTask(task)) continue;
    for (const assignment of task.assignments) {
      if (assignment.userId !== userId) continue;
      const status = assignmentStatus(task, assignment);
      if (status === 'pending') stats.open += 1;
      else if (status === 'overdue') {
        stats.open += 1;
        stats.overdue += 1;
      } else {
        stats.done += 1;
      }
    }
  }
  return stats;
}

function memberCard(user) {
  const stats = userTaskStats(user.id);
  const isMe = user.id === state.me.id;

  return `
    <article class="member">
      <div class="member-top">
        <span class="avatar tone-${tone(user.id)}">${esc(initials(user.name))}</span>
        <div class="member-id">
          <strong>${esc(user.name)}</strong>
          <span>@${esc(user.username || '')}</span>
        </div>
        <span class="role-pill ${user.role}">${user.role === 'admin' ? 'Admin' : 'Comum'}</span>
      </div>
      <div class="member-stats">
        <span><strong>${stats.open}</strong> em aberto</span>
        <span><strong>${stats.done}</strong> ${stats.done === 1 ? 'concluída' : 'concluídas'}</span>
        ${stats.overdue ? `<span class="warn"><strong>${stats.overdue}</strong> ${stats.overdue === 1 ? 'atrasada' : 'atrasadas'}</span>` : ''}
      </div>
      <div class="member-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-action="edit-member" data-user="${user.id}">${icons.edit} Editar</button>
        ${
          isMe
            ? ''
            : `<button class="btn btn-ghost btn-sm danger-text" type="button" data-action="delete-member" data-user="${user.id}">${icons.trash} Remover</button>`
        }
      </div>
    </article>`;
}

/* ── Modais ──────────────────────────────────────────────── */
function renderModal() {
  const root = $('#modal-root');
  if (!root) return;

  if (state.modal) {
    if (state.modal.type === 'task' && state.modal.taskId) {
      if (!state.tasks.some((task) => task.id === state.modal.taskId)) state.modal = null;
    }
    if (state.modal.type === 'member' && state.modal.userId) {
      if (!state.users.some((user) => user.id === state.modal.userId)) state.modal = null;
    }
  }

  if (!state.modal) {
    root.innerHTML = '';
    document.body.classList.remove('modal-open');
    return;
  }

  root.innerHTML = state.modal.type === 'member' ? memberModal() : taskModal();
  document.body.classList.add('modal-open');
  requestAnimationFrame(focusModal);
}

function focusModal() {
  const modal = $('.modal');
  if (!modal) return;
  const field = modal.querySelector('input:not([type="radio"]):not([type="checkbox"]), textarea');
  if (field) field.focus();
}

const WEEKDAYS = [
  { value: 0, label: 'Dom' },
  { value: 1, label: 'Seg' },
  { value: 2, label: 'Ter' },
  { value: 3, label: 'Qua' },
  { value: 4, label: 'Qui' },
  { value: 5, label: 'Sex' },
  { value: 6, label: 'Sáb' },
];

function excludedDateChips() {
  const dates =
    state.modal && Array.isArray(state.modal.excludedDates) ? state.modal.excludedDates : [];
  if (dates.length === 0) return '<span class="excluded-empty">Nenhuma data extra.</span>';

  return dates
    .map(
      (date) => `
      <span class="excluded-chip">
        ${esc(formatDateKey(date))}
        <button type="button" data-action="remove-excluded-date" data-date="${esc(date)}" aria-label="Remover ${esc(formatDateKey(date))}">${icons.x}</button>
      </span>`,
    )
    .join('');
}

function taskModal() {
  const editing = state.modal.taskId
    ? state.tasks.find((task) => task.id === state.modal.taskId) || null
    : null;
  const selected = new Set(
    editing ? editing.assignments.map((assignment) => assignment.userId) : [],
  );

  const recurring = Boolean(editing && editing.recurrence);
  if (!Array.isArray(state.modal.excludedDates)) {
    state.modal.excludedDates =
      editing && editing.recurrence ? [...editing.recurrence.excludedDates] : [];
  }

  const excludedWeekdays = new Set(
    editing && editing.recurrence ? editing.recurrence.excludedWeekdays : [],
  );
  const deadlineTime =
    editing && editing.recurrence ? editing.recurrence.time : '20:00';
  const deadlineValue =
    editing && !recurring && editing.deadline
      ? toLocalInput(new Date(editing.deadline))
      : toLocalInput(new Date(now() + 3 * 60 * 60 * 1000));
  const minAttribute = editing ? '' : ` min="${toLocalInput(new Date(now() + 60 * 1000))}"`;

  return `
    <div class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-head">
          <h2 id="modal-title">${editing ? 'Editar tarefa' : 'Nova tarefa'}</h2>
          <button class="icon-btn" type="button" data-action="close-modal" aria-label="Fechar">${icons.x}</button>
        </div>
        <form class="form" data-form="task" data-id="${editing ? editing.id : ''}" data-original-recurring="${recurring}">
          <label class="field">
            <span>Título</span>
            <input name="title" maxlength="120" required placeholder="Ex.: Lavar a louça do jantar" value="${esc(editing ? editing.title : '')}">
          </label>
          <label class="field">
            <span>Detalhes <em>(opcional)</em></span>
            <textarea name="description" rows="2" maxlength="1000" placeholder="Alguma combinação? Ex.: usar o sabão novo.">${esc(editing ? editing.description : '')}</textarea>
          </label>

          <label class="switch-field">
            <input type="checkbox" name="recurring" id="task-recurring" ${recurring ? 'checked' : ''}>
            <span class="switch-ui" aria-hidden="true"></span>
            <span class="switch-copy">
              <strong>Tarefa fixa</strong>
              <small>Repete todos os dias no horário escolhido e reinicia à meia-noite.</small>
            </span>
          </label>
          <p class="form-note" id="type-warning" hidden>Mudar entre tarefa única e fixa reinicia o progresso de hoje.</p>

          <div class="field" id="oneoff-fields" ${recurring ? 'hidden' : ''}>
            <span>Horário limite</span>
            <input type="datetime-local" name="deadline" id="task-deadline" value="${deadlineValue}"${minAttribute}>
            <div class="presets">
              <button type="button" data-action="preset" data-preset="2h">Daqui a 2h</button>
              <button type="button" data-action="preset" data-preset="hoje">Hoje, 20h</button>
              <button type="button" data-action="preset" data-preset="amanha">Amanhã, 12h</button>
            </div>
          </div>

          <div id="recurring-fields" ${recurring ? '' : 'hidden'}>
            <label class="field">
              <span>Horário limite de cada dia</span>
              <input type="time" name="deadlineTime" id="task-deadline-time" value="${deadlineTime}">
              <small class="field-hint">O progresso zera à meia-noite; cada dia conta separado.</small>
            </label>

            <div class="field">
              <span>Não repetir nestes dias</span>
              <div class="weekday-picker">
                ${WEEKDAYS.map(
                  (day) => `
                  <label class="weekday-option">
                    <input type="checkbox" name="excludeWeekday" value="${day.value}" ${excludedWeekdays.has(day.value) ? 'checked' : ''}>
                    <span>${day.label}</span>
                  </label>`,
                ).join('')}
              </div>
              <small class="field-hint">Os dias marcados são pulados.</small>
            </div>

            <div class="field">
              <span>Datas específicas sem a tarefa <em>(opcional)</em></span>
              <div class="date-add">
                <input type="date" id="exclude-date" min="${dateKey(now())}" aria-label="Data de exclusão">
                <button class="btn btn-ghost btn-sm" type="button" data-action="add-excluded-date">${icons.plus} Adicionar</button>
              </div>
              <div class="excluded-list" id="excluded-list">${excludedDateChips()}</div>
            </div>
          </div>

          <div class="field">
            <span>Quem fica responsável?</span>
            <div class="people-picker">
              ${state.users
                .map(
                  (user) => `
                  <label class="person-option">
                    <input type="checkbox" name="assignees" value="${user.id}" ${selected.has(user.id) ? 'checked' : ''}>
                    <span class="avatar sm tone-${tone(user.id)}">${esc(initials(user.name))}</span>
                    <span class="person-option-name">${esc(user.name)}</span>
                  </label>`,
                )
                .join('')}
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost" type="button" data-action="close-modal">Cancelar</button>
            <button class="btn btn-primary" type="submit">${editing ? 'Salvar alterações' : 'Criar tarefa'}</button>
          </div>
        </form>
      </div>
    </div>`;
}

function memberModal() {
  const editing = state.modal.userId
    ? state.users.find((user) => user.id === state.modal.userId) || null
    : null;
  if (!editing) return '';

  return `
    <div class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-head">
          <h2 id="modal-title">Editar pessoa</h2>
          <button class="icon-btn" type="button" data-action="close-modal" aria-label="Fechar">${icons.x}</button>
        </div>
        <form class="form" data-form="member" data-id="${editing.id}">
          <label class="field">
            <span>Nome que aparece no painel</span>
            <input name="name" maxlength="40" value="${esc(editing.name)}" placeholder="Ex.: Maria">
          </label>
          <div class="field">
            <span>Usuário de login</span>
            <input value="${esc(editing.username || '')}" readonly>
          </div>
          <label class="field">
            <span>Nova senha <em>(deixe em branco para manter)</em></span>
            <input type="password" name="password" autocomplete="new-password" placeholder="mínimo 6 caracteres">
          </label>
          <div class="field">
            <span>Papel na casa</span>
            <div class="role-picker">
              <label class="role-option">
                <input type="radio" name="role" value="user" ${editing.role === 'user' ? 'checked' : ''}>
                <span><strong>Usuário comum</strong><small>vê e conclui apenas as tarefas designadas a essa pessoa</small></span>
              </label>
              <label class="role-option">
                <input type="radio" name="role" value="admin" ${editing.role === 'admin' ? 'checked' : ''}>
                <span><strong>Administrador</strong><small>cria tarefas, define prazos, distribui e gerencia a equipe</small></span>
              </label>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost" type="button" data-action="close-modal">Cancelar</button>
            <button class="btn btn-primary" type="submit">Salvar alterações</button>
          </div>
        </form>
      </div>
    </div>`;
}

/* ── Justificativas ──────────────────────────────────────── */
function openJustify(taskId, date) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task || !date) return;
  const existing = justificationFor(task, date, state.me.id);
  const currentDate = currentJustifyDate(task);
  const isMissed = task.recurrence && date !== currentDate;
  const status = isMissed ? 'missed' : assignmentStatus(task, task.assignments.find((a) => a.userId === state.me.id));
  let title = 'Justificar atraso';
  let context = '';

  if (isMissed) {
    const entry = (task.missedOccurrences || []).find((item) => item.date === date);
    title = 'Justificar tarefa não concluída';
    context = `Ocorrência de ${formatDateKey(date)}${entry ? ` · prazo era ${timeFormatter.format(new Date(entry.deadline))}` : ''}`;
  } else if (status === 'late-done') {
    context = `Concluída com atraso · prazo era ${formatDeadline(task.deadline)}`;
  } else {
    context = `Tarefa atrasada · prazo era ${formatDeadline(task.deadline)}`;
  }

  state.justify = {
    taskId,
    date,
    title,
    context,
    taskTitle: task.title,
    reason: existing ? existing.reason : '',
  };
  renderJustifyModal(true);
}

function renderJustifyModal(focus = false) {
  const root = $('#justify-root');
  if (!root) return;

  if (root.firstElementChild && state.justify) {
    const field = root.querySelector('#justify-reason');
    if (field) state.justify.reason = field.value;
  }

  if (!state.justify) {
    root.innerHTML = '';
    document.body.classList.remove('justify-open');
    return;
  }

  const { title, context, taskTitle, reason } = state.justify;
  root.innerHTML = `
    <div class="justify-modal-backdrop">
      <div class="justify-modal" role="dialog" aria-modal="true" aria-labelledby="justify-title">
        <div class="justify-modal-head">
          <div>
            <span class="eyebrow">Justificativa</span>
            <h2 id="justify-title">${esc(title)}</h2>
          </div>
          <button class="justify-close" type="button" data-action="close-justify" aria-label="Fechar">${icons.x}</button>
        </div>
        <form class="justify-form" data-form="justify">
          <p class="justify-context"><strong>${esc(taskTitle)}</strong>${esc(context)}</p>
          <label class="justify-field">
            <span>Por que não foi possível concluir no prazo?</span>
            <textarea id="justify-reason" name="reason" rows="4" maxlength="500" minlength="3" required placeholder="Conte brevemente o que aconteceu...">${esc(reason)}</textarea>
          </label>
          <p class="justify-hint">Os administradores poderão ler esta justificativa. Você pode editá-la depois.</p>
          <div class="justify-modal-foot">
            <button class="justify-cancel" type="button" data-action="close-justify">Cancelar</button>
            <button class="justify-save" type="submit">Salvar justificativa</button>
          </div>
        </form>
      </div>
    </div>`;
  document.body.classList.add('justify-open');

  if (focus) {
    requestAnimationFrame(() => {
      const field = $('#justify-reason');
      if (field) {
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      }
    });
  }
}

async function submitJustify(form) {
  if (!state.justify) return;
  const data = new FormData(form);
  const reason = String(data.get('reason') || '').trim();
  if (reason.length < 3) throw new Error('Escreva uma justificativa com pelo menos 3 caracteres.');
  if (reason.length > 500) throw new Error('A justificativa pode ter no máximo 500 caracteres.');

  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;

  try {
    await api('/api/justifications', {
      method: 'POST',
      body: { taskId: state.justify.taskId, date: state.justify.date, reason },
    });
  } catch (error) {
    if (button) button.disabled = false;
    throw error;
  }

  state.justify = null;
  renderJustifyModal();
  await refresh();
  toast('Justificativa salva.');
}

/* ── Toast e erros ───────────────────────────────────────── */
function toast(message, kind = 'ok') {
  const node = $('#toast');
  if (!node) return;
  node.textContent = message;
  node.className = `toast show${kind === 'ok' ? '' : ` ${kind}`}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.className = 'toast';
  }, 4200);
}

function handleError(error) {
  if (error && error.status === 401) {
    window.location.replace('/');
    return;
  }
  if (error && error.status === 403) {
    window.location.replace('/usuario/');
    return;
  }
  toast((error && error.message) || 'Algo deu errado. Tente novamente.', 'err');
}

/* ── Ações ───────────────────────────────────────────────── */
function applyPreset(preset) {
  const input = $('#task-deadline');
  if (!input) return;
  const date = new Date();
  date.setSeconds(0, 0);

  if (preset === '2h') date.setHours(date.getHours() + 2);
  if (preset === 'hoje') {
    date.setHours(20, 0, 0, 0);
    if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
  }
  if (preset === 'amanha') {
    date.setDate(date.getDate() + 1);
    date.setHours(12, 0, 0, 0);
  }

  input.value = toLocalInput(date);
  input.focus();
}

async function completeAssignment(trigger) {
  const taskId = trigger.dataset.task;
  const userId = trigger.dataset.user;
  const task = state.tasks.find((item) => item.id === taskId);
  const late = task ? now() > Date.parse(task.deadline) : false;

  trigger.disabled = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(userId)}/complete`,
      { method: 'POST', body: {} },
    );
  } catch (error) {
    trigger.disabled = false;
    throw error;
  }

  await refresh();
  toast(
    late ? 'Concluída — mas o prazo já havia passado.' : 'Tarefa concluída dentro do prazo.',
    late ? 'warn' : 'ok',
  );
}

async function reopenAssignment(trigger) {
  const taskId = trigger.dataset.task;
  const userId = trigger.dataset.user;

  trigger.disabled = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(userId)}/reopen`,
      { method: 'POST', body: {} },
    );
  } catch (error) {
    trigger.disabled = false;
    throw error;
  }

  await refresh();
  toast('Tarefa reaberta.');
}

async function deleteTask(taskId) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) return;

  const confirmed = window.confirm(
    `Excluir a tarefa “${task.title}”? Os registros de conclusão dela também serão apagados.`,
  );
  if (!confirmed) return;

  await api(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE', body: {} });
  await refresh();
  toast('Tarefa excluída.');
}

async function deleteMember(userId) {
  const user = state.users.find((item) => item.id === userId);
  if (!user) return;

  const confirmed = window.confirm(
    `Remover ${user.name} da casa? As tarefas designadas a essa pessoa serão removidas — a tarefa inteira, se ninguém mais estiver responsável.`,
  );
  if (!confirmed) return;

  await api(`/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE', body: {} });
  await refresh();
  toast('Pessoa removida.');
}

async function logout() {
  try {
    await window.CasaPush?.disable({ silent: true });
  } catch {
    /* segue com a saída */
  }
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch {
    /* segue com a saída local */
  }
  window.location.replace('/');
}

async function handleAction(trigger) {
  const action = trigger.dataset.action;

  switch (action) {
    case 'view': {
      const view = trigger.dataset.view;
      state.view =
        view === 'equipe' || view === 'nao-concluidas' || view === 'justificativas'
          ? view
          : 'tarefas';
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      break;
    }
    case 'open-missed-task': {
      const task = state.tasks.find((item) => item.id === trigger.dataset.task);
      if (!task) break;
      state.view = 'tarefas';
      state.filter = 'todas';
      state.search = task.title;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      break;
    }
    case 'filter': {
      state.filter = trigger.dataset.filter || 'todas';
      render();
      break;
    }
    case 'open-task': {
      state.modal = { type: 'task', excludedDates: [] };
      render();
      break;
    }
    case 'edit-task': {
      const task = state.tasks.find((item) => item.id === trigger.dataset.task);
      state.modal = {
        type: 'task',
        taskId: trigger.dataset.task,
        excludedDates:
          task && task.recurrence ? [...task.recurrence.excludedDates] : [],
      };
      render();
      break;
    }
    case 'edit-member': {
      state.modal = { type: 'member', userId: trigger.dataset.user };
      render();
      break;
    }
    case 'close-modal': {
      state.modal = null;
      render();
      break;
    }
    case 'preset': {
      applyPreset(trigger.dataset.preset);
      break;
    }
    case 'add-excluded-date': {
      if (!state.modal || state.modal.type !== 'task') break;
      const input = $('#exclude-date');
      const value = input ? input.value : '';
      if (!value) {
        toast('Escolha uma data para excluir.', 'warn');
        break;
      }
      if (!Array.isArray(state.modal.excludedDates)) state.modal.excludedDates = [];
      if (state.modal.excludedDates.includes(value)) {
        toast('Essa data já está na lista.', 'warn');
      } else {
        state.modal.excludedDates.push(value);
        state.modal.excludedDates.sort();
      }
      if (input) input.value = '';
      const list = $('#excluded-list');
      if (list) list.innerHTML = excludedDateChips();
      break;
    }
    case 'remove-excluded-date': {
      if (!state.modal || state.modal.type !== 'task') break;
      const date = trigger.dataset.date;
      state.modal.excludedDates = (state.modal.excludedDates || []).filter(
        (value) => value !== date,
      );
      const list = $('#excluded-list');
      if (list) list.innerHTML = excludedDateChips();
      break;
    }
    case 'complete': {
      await completeAssignment(trigger);
      break;
    }
    case 'reopen': {
      await reopenAssignment(trigger);
      break;
    }
    case 'open-justify': {
      openJustify(trigger.dataset.task, trigger.dataset.date);
      break;
    }
    case 'close-justify': {
      state.justify = null;
      renderJustifyModal();
      break;
    }
    case 'delete-task': {
      await deleteTask(trigger.dataset.task);
      break;
    }
    case 'delete-member': {
      await deleteMember(trigger.dataset.user);
      break;
    }
    case 'logout': {
      await logout();
      break;
    }
    case 'retry': {
      window.location.reload();
      break;
    }
    default:
      break;
  }
}

/* ── Formulários ─────────────────────────────────────────── */
async function submitTask(form) {
  const data = new FormData(form);
  const title = String(data.get('title') || '').trim();
  const assigneeIds = data.getAll('assignees').map(String);
  const recurring = data.get('recurring') === 'on';

  if (!title) throw new Error('Dê um nome para a tarefa.');
  if (assigneeIds.length === 0) throw new Error('Escolha pelo menos uma pessoa responsável.');

  const payload = {
    title,
    description: String(data.get('description') || '').trim(),
    assigneeIds,
    recurring,
  };

  if (recurring) {
    const deadlineTime = String(data.get('deadlineTime') || '').trim();
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(deadlineTime)) {
      throw new Error('Informe o horário limite de cada dia.');
    }
    const excludedWeekdays = data.getAll('excludeWeekday').map(Number);
    if (excludedWeekdays.length >= 7) {
      throw new Error('Deixe pelo menos um dia da semana ativo para a tarefa fixa.');
    }
    payload.deadlineTime = deadlineTime;
    payload.excludedWeekdays = excludedWeekdays;
    payload.excludedDates = [...(state.modal?.excludedDates || [])];
  } else {
    const deadlineRaw = String(data.get('deadline') || '');
    const deadline = deadlineRaw ? new Date(deadlineRaw) : null;
    if (!deadline || Number.isNaN(deadline.getTime())) {
      throw new Error('Informe o horário limite.');
    }
    payload.deadline = deadline.toISOString();
  }

  const id = form.dataset.id;
  if (id) await api(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload });
  else await api('/api/tasks', { method: 'POST', body: payload });

  state.modal = null;
  await refresh();
  toast(
    id
      ? 'Tarefa atualizada.'
      : recurring
        ? 'Tarefa fixa criada e distribuída.'
        : 'Tarefa criada e distribuída.',
  );
}

async function submitMember(form) {
  const data = new FormData(form);
  const id = form.dataset.id;
  const name = String(data.get('name') || '').trim();
  const password = String(data.get('password') || '');
  const role = data.get('role') === 'admin' ? 'admin' : 'user';

  const body = { name, role };
  if (password) body.password = password;

  await api(`/api/users/${encodeURIComponent(id)}`, { method: 'PATCH', body });

  state.modal = null;
  await refresh();
  toast('Cadastro atualizado.');
}

/* ── Inicialização e eventos ─────────────────────────────── */
document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-action]');
  if (trigger) {
    event.preventDefault();
    handleAction(trigger).catch(handleError);
    return;
  }

  if (event.target.classList && event.target.classList.contains('modal-backdrop')) {
    state.modal = null;
    render();
    return;
  }

  if (event.target.classList && event.target.classList.contains('justify-modal-backdrop')) {
    state.justify = null;
    renderJustifyModal();
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();

  const kind = form.dataset.form;
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;

  try {
    if (kind === 'task') await submitTask(form);
    else if (kind === 'member') await submitMember(form);
    else if (kind === 'justify') await submitJustify(form);
  } catch (error) {
    handleError(error);
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
});

document.addEventListener('input', (event) => {
  const input = event.target.closest('[data-search]');
  if (!input) return;
  state.search = input.value;
  const list = $('#task-list');
  if (list) list.innerHTML = taskCards();
});

document.addEventListener('change', (event) => {
  const toggle = event.target.closest('#task-recurring');
  if (!toggle) return;

  const form = toggle.closest('form[data-form="task"]');
  const checked = toggle.checked;
  const oneoff = $('#oneoff-fields');
  const recurringFields = $('#recurring-fields');
  if (oneoff) oneoff.hidden = checked;
  if (recurringFields) recurringFields.hidden = !checked;

  const warning = $('#type-warning');
  if (warning && form) {
    const original = form.dataset.originalRecurring === 'true';
    warning.hidden = !(form.dataset.id && checked !== original);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.justify) {
    state.justify = null;
    renderJustifyModal();
    return;
  }
  if (event.key === 'Escape' && state.modal) {
    state.modal = null;
    render();
  }
});

setInterval(tick, 1000);
setInterval(() => {
  if (state.me) syncFromServer();
}, 90_000);

(async function boot() {
  try {
    const data = await api('/api/state');
    if (data.me.role !== 'admin') {
      window.location.replace('/usuario/');
      return;
    }
    applyState(data);
    render();
    startEvents();
  } catch (error) {
    if (error.status === 401) {
      window.location.replace('/');
      return;
    }
    if (error.status === 403) {
      window.location.replace('/usuario/');
      return;
    }
    renderFatal(error.message);
  }
})();
