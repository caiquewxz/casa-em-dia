'use strict';

/* ============================================================
   Casa em Dia — painel do usuário comum
   ============================================================ */

const state = {
  me: null,
  tasks: [],
  filter: 'todas',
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

function firstName(name) {
  const value = String(name || '').trim();
  return value ? value.split(/\s+/)[0] : 'você';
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

/* ── Ícones ──────────────────────────────────────────────── */
function svg(inner) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

const icons = {
  check: svg('<path d="m5 12.5 4.2 4.2L19 6.8"/>'),
  clock: svg('<circle cx="12" cy="12" r="8.2"/><path d="M12 7.4V12l3.2 2"/>'),
  alert: svg('<path d="M12 4.6 21 19.4H3L12 4.6Z"/><path d="M12 9.9v4.2"/><path d="M12 17.1h.01"/>'),
  repeat: svg('<path d="M17.6 4.8v4.2h-4.2"/><path d="M6.4 19.2v-4.2h4.2"/><path d="M17.2 9.1A6.7 6.7 0 0 0 5.8 6.4L4.7 7.5"/><path d="M6.8 14.9a6.7 6.7 0 0 0 11.4 2.7l1.1-1.1"/>'),
  missed: svg('<circle cx="12" cy="12" r="8.2"/><path d="m9 9 6 6"/><path d="m15 9-6 6"/>'),
  note: svg('<path d="M6.3 4.7h9.2l3.2 3.2v11.4H6.3V4.7Z"/><path d="M15.2 4.7v3.5h3.5"/><path d="M9 11.4h6M9 15h4.4"/>'),
  x: svg('<path d="m6 6 12 12"/><path d="M18 6 6 18"/>'),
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
  if (data.me.role === 'admin') {
    window.location.replace('/admin/');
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
    if (data.me.role === 'admin') {
      window.location.replace('/admin/');
      return;
    }
    applyState(data);
    render();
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

  if (statusSignature() !== lastSignature) {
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
function myAssignment(task) {
  return task.assignments.find((assignment) => assignment.userId === state.me.id) || null;
}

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

function myStatus(task) {
  const assignment = myAssignment(task);
  if (!assignment) return null;
  return assignmentStatus(task, assignment);
}

function justificationFor(task, date) {
  return (
    (task.justifications || []).find(
      (item) => item.userId === state.me.id && item.date === date,
    ) || null
  );
}

function currentJustifyDate(task) {
  if (!task.recurrence) return 'once';
  return task.occurrence && task.occurrence.date ? task.occurrence.date : null;
}

function currentJustification(task) {
  const date = currentJustifyDate(task);
  return date ? justificationFor(task, date) : null;
}

function statusSignature() {
  const parts = [];
  for (const task of state.tasks) {
    const assignment = myAssignment(task);
    if (!assignment) continue;
    parts.push(
      `${task.id}:${task.occurrence ? task.occurrence.state : ''}:${task.occurrence ? task.occurrence.date || '' : ''}:${assignmentStatus(task, assignment)}`,
    );
    const justifications = (task.justifications || [])
      .map((item) => `${item.date}:${item.updatedAt || ''}`)
      .join(',');
    parts.push(`${task.id}:just:${justifications}`);
  }
  return parts.join('|');
}

function myStats() {
  let pending = 0;
  let overdue = 0;
  let done = 0;
  let missed = 0;
  let justified = 0;

  for (const task of state.tasks) {
    const status = myStatus(task);
    if (status === 'pending') pending += 1;
    else if (status === 'overdue') overdue += 1;
    else if (status === 'done' || status === 'late-done') done += 1;

    if ((status === 'overdue' || status === 'late-done') && currentJustification(task)) {
      justified += 1;
    }

    if (Array.isArray(task.missedOccurrences)) {
      for (const entry of task.missedOccurrences) {
        if (!(entry.userIds || []).includes(state.me.id)) continue;
        if (justificationFor(task, entry.date)) justified += 1;
        else missed += 1;
      }
    }
  }

  return { pending, overdue, done, missed, justified, open: pending + overdue };
}

function missedRecordsForMe({ justified = false } = {}) {
  const records = [];
  for (const task of state.tasks) {
    if (!task.recurring || !Array.isArray(task.missedOccurrences)) continue;
    const mine = task.assignments.some((assignment) => assignment.userId === state.me.id);
    if (!mine) continue;
    for (const entry of task.missedOccurrences) {
      if (!(entry.userIds || []).includes(state.me.id)) continue;
      const justification = justificationFor(task, entry.date);
      if (Boolean(justification) !== justified) continue;
      records.push({ task, entry, justification });
    }
  }

  return records.sort(
    (a, b) =>
      b.entry.date.localeCompare(a.entry.date) ||
      a.task.title.localeCompare(b.task.title, 'pt-BR'),
  );
}

function filterCounts() {
  const counts = {
    todas: state.tasks.length,
    pendentes: 0,
    atrasadas: 0,
    naoconcluidas: missedRecordsForMe({ justified: false }).length,
    justificadas: missedRecordsForMe({ justified: true }).length,
    concluidas: 0,
  };
  for (const task of state.tasks) {
    const status = myStatus(task);
    if (status === 'pending' || status === 'overdue') counts.pendentes += 1;
    if (status === 'overdue' && !currentJustification(task)) counts.atrasadas += 1;
    if (status === 'done' || status === 'late-done') counts.concluidas += 1;
    if (status === 'overdue' && currentJustification(task)) counts.justificadas += 1;
    if (status === 'late-done' && currentJustification(task)) counts.justificadas += 1;
  }
  return counts;
}

function matchesFilter(task) {
  if (state.filter === 'todas') return true;
  const status = myStatus(task);
  if (!status) return false;
  if (state.filter === 'pendentes') return status === 'pending' || status === 'overdue';
  if (state.filter === 'atrasadas') {
    return status === 'overdue' && !currentJustification(task);
  }
  if (state.filter === 'concluidas') return status === 'done' || status === 'late-done';
  return true;
}

function taskRank(task) {
  const status = myStatus(task);
  if (!status) return 3;
  if (status === 'overdue') return 0;
  if (status === 'pending') return 1;
  return 2;
}

function compareTasks(a, b) {
  const rankA = taskRank(a);
  const rankB = taskRank(b);
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === 3) return 0;
  if (rankA === 2) {
    const doneA = myAssignment(a)?.completedAt ? Date.parse(myAssignment(a).completedAt) : 0;
    const doneB = myAssignment(b)?.completedAt ? Date.parse(myAssignment(b).completedAt) : 0;
    return doneB - doneA;
  }
  return Date.parse(a.deadline) - Date.parse(b.deadline);
}

/* ── Renderização ────────────────────────────────────────── */
function render() {
  if (!state.me) return;

  const avatar = $('[data-me-avatar]');
  avatar.textContent = initials(state.me.name);
  avatar.className = `avatar tone-${tone(state.me.id)}`;
  $('[data-me-name]').textContent = state.me.name;
  $('[data-date]').textContent = formatLongDate(now());
  paintClock();

  const stats = myStats();
  $('[data-greeting]').textContent = `Olá, ${firstName(state.me.name)}.`;
  $('[data-summary]').textContent =
    stats.open === 0
      ? 'Você está sem tarefas em aberto. Aproveite — ou confira o que já concluiu.'
      : `Você tem ${stats.open} ${stats.open === 1 ? 'tarefa em aberto' : 'tarefas em aberto'}. O prazo de cada uma corre em tempo real.`;

  $('#stats').innerHTML = `
    <div class="stat">
      <span class="stat-icon">${icons.clock}</span>
      <span><span class="stat-value">${stats.pending}</span><span class="stat-label">para fazer</span></span>
    </div>
    <div class="stat c-red">
      <span class="stat-icon">${icons.alert}</span>
      <span><span class="stat-value">${stats.overdue}</span><span class="stat-label">fora do prazo</span></span>
    </div>
    <div class="stat c-amber">
      <span class="stat-icon">${icons.missed}</span>
      <span><span class="stat-value">${stats.missed}</span><span class="stat-label">não concluídas</span></span>
    </div>
    <div class="stat c-blue">
      <span class="stat-icon">${icons.note}</span>
      <span><span class="stat-value">${stats.justified}</span><span class="stat-label">justificadas</span></span>
    </div>
    <div class="stat c-green">
      <span class="stat-icon">${icons.check}</span>
      <span><span class="stat-value">${stats.done}</span><span class="stat-label">já concluídas</span></span>
    </div>`;

  const counts = filterCounts();
  const options = [
    ['todas', 'Todas'],
    ['pendentes', 'Pendentes'],
    ['atrasadas', 'Atrasadas'],
    ['naoconcluidas', 'Não concluídas'],
    ['justificadas', 'Justificadas'],
    ['concluidas', 'Concluídas'],
  ];
  $('#chips').innerHTML = options
    .map(
      ([key, label]) => `
      <button class="chip ${state.filter === key ? 'is-active' : ''}" type="button" data-action="filter" data-filter="${key}">
        ${label} <span class="count">${counts[key]}</span>
      </button>`,
    )
    .join('');

  if (state.filter === 'naoconcluidas') {
    $('[data-total]').textContent = `${counts.naoconcluidas} ${counts.naoconcluidas === 1 ? 'não concluída' : 'não concluídas'}`;
  } else if (state.filter === 'justificadas') {
    $('[data-total]').textContent = `${counts.justificadas} ${counts.justificadas === 1 ? 'justificada' : 'justificadas'}`;
  } else {
    $('[data-total]').textContent = `${state.tasks.length} no total`;
  }
  $('#task-list').innerHTML = taskCards();
  renderJustifyModal();

  document.title = `Minhas tarefas — Casa em Dia`;
  lastSignature = statusSignature();
}

function taskCards() {
  if (state.filter === 'naoconcluidas') return missedCards(false);
  if (state.filter === 'justificadas') return justifiedCards();

  const tasks = state.tasks
    .filter(matchesFilter)
    .sort(compareTasks);

  if (tasks.length === 0) return emptyState();
  return tasks.map((task) => taskCard(task)).join('');
}

function justifiedCards() {
  const missed = missedRecordsForMe({ justified: true });
  const tasks = state.tasks
    .filter((task) => {
      const status = myStatus(task);
      return (
        (status === 'overdue' || status === 'late-done') &&
        Boolean(currentJustification(task))
      );
    })
    .sort(compareTasks);

  if (missed.length === 0 && tasks.length === 0) {
    return `
      <div class="empty">
        <div class="empty-icon">${icons.note}</div>
        <h3>Nenhuma justificativa</h3>
        <p>Quando você justificar uma tarefa atrasada ou não concluída, ela aparece aqui.</p>
      </div>`;
  }

  return `${missed.map((record) => missedCard(record)).join('')}${tasks.map((task) => taskCard(task)).join('')}`;
}

function missedCards(justified = false) {
  const records = missedRecordsForMe({ justified });
  if (records.length === 0) {
    if (justified) {
      return `
        <div class="empty">
          <div class="empty-icon">${icons.note}</div>
          <h3>Nenhuma justificativa</h3>
          <p>Quando você justificar uma tarefa atrasada ou não concluída, ela aparece aqui.</p>
        </div>`;
    }
    return `
      <div class="empty">
        <div class="empty-icon">${icons.check}</div>
        <h3>Nada não concluído</h3>
        <p>Nos últimos 30 dias, você não deixou nenhuma tarefa fixa sem concluir.</p>
      </div>`;
  }

  return records.map((record) => missedCard(record)).join('');
}

function missedCard(record) {
  const { task, entry, justification } = record;
  const time = timeFormatter.format(new Date(entry.deadline));
  const pill = justification
    ? '<span class="pill justified">Justificada</span>'
    : '<span class="pill missed">Não concluída</span>';
  const box = justification
    ? `<div class="justify-box">
        <div class="justify-box-head">
          <span class="justify-box-label">Sua justificativa</span>
          <span class="justify-box-meta">${esc(formatDateKey(entry.date))}</span>
        </div>
        <p class="justify-reason">${esc(justification.reason)}</p>
      </div>`
    : '';

  return `
    <article class="missed-card">
      <div class="missed-date">
        <strong>${formatDateKey(entry.date)}</strong>
        <span>${time}</span>
      </div>
      <div class="missed-copy">
        <div class="missed-title">
          <h3>${esc(task.title)}</h3>
          ${recurrenceBadge(task)}
          ${pill}
        </div>
        <p class="missed-note">Sua parte ficou sem conclusão neste dia. O prazo era ${time}.</p>
        ${box}
        <div class="missed-actions">
          <button class="justify-trigger" type="button" data-action="open-justify" data-task="${task.id}" data-date="${entry.date}">
            ${justification ? 'Editar justificativa' : 'Justificar'}
          </button>
        </div>
      </div>
    </article>`;
}

function recurrenceBadge(task) {
  if (!task.recurring || !task.recurrence) return '';
  return `<span class="recur-badge" title="Tarefa fixa, todos os dias">${icons.repeat}<span>DIÁRIA · ${esc(task.recurrence.time)}</span></span>`;
}

function previousStatusForMe(task) {
  const previous = task.previousOccurrence;
  if (!previous || !Array.isArray(previous.assignments)) return null;

  const mine = previous.assignments.find((item) => item.userId === state.me.id);
  if (!mine) return null;

  const labels = { done: 'concluída', late: 'atrasada', missed: 'não concluída' };
  const tones = { done: 'done', late: 'late', missed: 'missed' };
  return {
    tone: tones[mine.status] || 'missed',
    text: `Última: ${labels[mine.status] || 'não concluída'}`,
    title: `Última ocorrência: ${formatDeadline(previous.deadline)}`,
  };
}

function taskCard(task) {
  const status = myStatus(task);
  const assignment = myAssignment(task);
  const previous = previousStatusForMe(task);

  const others = task.assignments
    .filter((item) => item.userId !== state.me.id)
    .map((item) => item.name);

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
      <article class="task ${isExcluded ? 'rest' : 'upcoming'}">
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
            ${others.length ? `<span class="meta-dot">·</span><span class="task-note">também com ${esc(others.join(', '))}</span>` : ''}
          </div>
        </div>
        <div class="task-side"><span class="rest-side">${isExcluded ? 'Folga hoje' : 'Aguarde'}</span></div>
      </article>`;
  }

  const deadlineTimestamp = Date.parse(task.deadline);
  const hasPending = status === 'pending' || status === 'overdue';

  let cardClass = 'open';
  if (status === 'overdue') cardClass = 'late';
  else if (status === 'late-done') cardClass = task.recurring ? 'late-done' : 'done';
  else if (status === 'done') cardClass = 'done';
  else if (urgency(deadlineTimestamp) !== 'ok') cardClass = 'soon';

  let pill = '<span class="pill open">Em aberto</span>';
  if (status === 'overdue') pill = '<span class="pill late">Atrasada</span>';
  else if (status === 'late-done') {
    pill = task.recurring
      ? '<span class="pill amber">Atrasada</span>'
      : '<span class="pill amber">Concluída com atraso</span>';
  } else if (status === 'done') {
    pill = '<span class="pill done">Concluída</span>';
  }

  const justification =
    status === 'overdue' || status === 'late-done' ? currentJustification(task) : null;
  const justifyPill = justification ? '<span class="pill justified">Justificada</span>' : '';
  const justifyBox = justification
    ? `<div class="justify-box">
        <div class="justify-box-head">
          <span class="justify-box-label">Sua justificativa</span>
          <span class="justify-box-meta">${esc(justification.updatedAt ? formatDeadline(justification.updatedAt) : '')}</span>
        </div>
        <p class="justify-reason">${esc(justification.reason)}</p>
      </div>`
    : '';

  const countdown = hasPending
    ? `<span class="countdown ${urgency(deadlineTimestamp)}" data-deadline="${deadlineTimestamp}">${countdownLabel(deadlineTimestamp)}</span>`
    : '';

  const description = task.description
    ? `<p class="task-desc">${esc(task.description)}</p>`
    : '';

  return `
    <article class="task ${cardClass}">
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
          ${others.length ? `<span class="meta-dot">·</span><span class="task-note">também com ${esc(others.join(', '))}</span>` : ''}
        </div>
        ${justifyBox}
      </div>
      <div class="task-side">${taskSide(task, assignment, status)}</div>
    </article>`;
}

function justifyTriggerButton(task, justification) {
  const date = currentJustifyDate(task);
  if (!date) return '';
  return `<button class="justify-trigger" type="button" data-action="open-justify" data-task="${task.id}" data-date="${date}">
    ${justification ? 'Editar justificativa' : 'Justificar atraso'}
  </button>`;
}

function taskSide(task, assignment, status) {
  if (!assignment || !status || status === 'rest') return '';

  const doneTime = assignment.completedAt
    ? timeFormatter.format(new Date(assignment.completedAt))
    : '';

  if (status === 'done') {
    return `
      <div class="user-action">
        <span class="stamp done">${icons.check} Concluída às ${doneTime} · no prazo</span>
        <button class="link-btn" type="button" data-action="reopen" data-task="${task.id}">Desfazer</button>
      </div>`;
  }

  if (status === 'late-done') {
    const label = task.recurring
      ? `Atrasada · concluída às ${doneTime}`
      : `Concluída às ${doneTime} · com atraso`;
    return `
      <div class="user-action">
        <span class="stamp amber">${icons.check} ${label}</span>
        ${justifyTriggerButton(task, currentJustification(task))}
        <button class="link-btn" type="button" data-action="reopen" data-task="${task.id}">Desfazer</button>
      </div>`;
  }

  if (status === 'overdue') {
    return `
      <div class="user-action">
        ${justifyTriggerButton(task, currentJustification(task))}
        <button class="btn btn-danger" type="button" data-action="complete" data-task="${task.id}">${icons.check} Concluir fora do prazo</button>
      </div>`;
  }

  return `<button class="btn btn-primary" type="button" data-action="complete" data-task="${task.id}">${icons.check} Concluir tarefa</button>`;
}

function emptyState() {
  const messages = {
    todas: ['Nada designado para você', 'Quando uma tarefa for designada a você, ela aparece aqui com o prazo correndo em tempo real.'],
    pendentes: ['Nenhuma pendência', 'Não há tarefas em aberto neste filtro.'],
    atrasadas: ['Nada atrasado', 'As tarefas atrasadas já justificadas ficam na categoria Justificadas.'],
    justificadas: ['Nada justificado', 'Quando você justificar uma tarefa atrasada ou não concluída, ela aparece aqui.'],
    concluidas: ['Ainda nada concluído', 'Quando você marcar uma tarefa como concluída, ela aparece aqui.'],
  };
  const [title, description] = messages[state.filter] || messages.todas;

  return `
    <div class="empty">
      <div class="empty-icon">${icons.check}</div>
      <h3>${title}</h3>
      <p>${description}</p>
    </div>`;
}

/* ── Justificativas ──────────────────────────────────────── */
function openJustify(taskId, date) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task || !date) return;
  const existing = justificationFor(task, date);
  const currentDate = currentJustifyDate(task);
  const isMissed = task.recurrence && date !== currentDate;
  const status = isMissed ? 'missed' : myStatus(task);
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
  toast((error && error.message) || 'Algo deu errado. Tente novamente.', 'err');
}

/* ── Ações ───────────────────────────────────────────────── */
async function completeAssignment(trigger) {
  const taskId = trigger.dataset.task;
  const task = state.tasks.find((item) => item.id === taskId);
  const late = task ? now() > Date.parse(task.deadline) : false;

  trigger.disabled = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(state.me.id)}/complete`,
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

  trigger.disabled = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(state.me.id)}/reopen`,
      { method: 'POST', body: {} },
    );
  } catch (error) {
    trigger.disabled = false;
    throw error;
  }

  await refresh();
  toast('Tarefa reaberta.');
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
    case 'filter': {
      state.filter = trigger.dataset.filter || 'todas';
      render();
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
    case 'logout': {
      await logout();
      break;
    }
    default:
      break;
  }
}

/* ── Eventos e inicialização ─────────────────────────────── */
document.addEventListener('click', (event) => {
  const trigger = event.target.closest('[data-action]');
  if (trigger) {
    event.preventDefault();
    handleAction(trigger).catch(handleError);
    return;
  }

  if (event.target.classList && event.target.classList.contains('justify-modal-backdrop')) {
    state.justify = null;
    renderJustifyModal();
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form="justify"]');
  if (!form) return;
  event.preventDefault();
  try {
    await submitJustify(form);
  } catch (error) {
    handleError(error);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.justify) {
    state.justify = null;
    renderJustifyModal();
  }
});

setInterval(tick, 1000);
setInterval(() => {
  if (state.me) syncFromServer();
}, 90_000);

(async function boot() {
  try {
    const data = await api('/api/state');
    if (data.me.role === 'admin') {
      window.location.replace('/admin/');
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
      window.location.replace('/admin/');
      return;
    }
    $('#task-list').innerHTML = `<div class="empty"><h3>Não foi possível carregar</h3><p>${esc(error.message)}</p></div>`;
  }
})();
