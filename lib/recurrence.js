'use strict';

/**
 * Regras das tarefas fixas (diárias).
 *
 * Tudo é calculado no fuso horário local do servidor — o mesmo da casa.
 * O progresso é sempre o da "ocorrência" do dia: ontem não conta hoje.
 * À meia-noite local, a ocorrência muda e o progresso volta a ficar em aberto.
 */

function localDateKey(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return null;
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateFromKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isValidDateKey(key) {
  const date = dateFromKey(key);
  return Boolean(date) && localDateKey(date) === key;
}

function addDays(key, days) {
  const date = dateFromKey(key);
  if (!date) return null;
  date.setDate(date.getDate() + days);
  return localDateKey(date);
}

function weekdayOfKey(key) {
  const date = dateFromKey(key);
  return date ? date.getDay() : null;
}

function parseTime(value) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return {
    hours,
    minutes,
    text: `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
  };
}

function deadlineFor(dateKey, time) {
  const date = dateFromKey(dateKey);
  const parsed = parseTime(time);
  if (!date || !parsed) return null;
  date.setHours(parsed.hours, parsed.minutes, 0, 0);
  return date.toISOString();
}

function nextMidnight(now = new Date()) {
  const date = new Date(now);
  if (Number.isNaN(date.getTime())) return null;
  date.setHours(24, 0, 0, 0);
  return date.toISOString();
}

function isExcluded(recurrence, dateKey) {
  if (!recurrence || !dateKey) return false;
  const weekday = weekdayOfKey(dateKey);
  const weekdays = Array.isArray(recurrence.excludedWeekdays)
    ? recurrence.excludedWeekdays
    : [];
  const dates = Array.isArray(recurrence.excludedDates) ? recurrence.excludedDates : [];
  return weekdays.includes(weekday) || dates.includes(dateKey);
}

function nextActiveDate(recurrence, fromKey, { includeFrom = true } = {}) {
  if (!recurrence || !isValidDateKey(fromKey)) return null;
  let key = includeFrom ? fromKey : addDays(fromKey, 1);
  for (let index = 0; index < 370 && key; index += 1) {
    if (!isExcluded(recurrence, key)) return key;
    key = addDays(key, 1);
  }
  return null;
}

/**
 * Primeiro dia em que a tarefa passa a valer.
 * Se o horário de hoje já passou, começa amanhã; se hoje está excluído,
 * pula para o próximo dia ativo.
 */
function startDateFor(recurrence, now = new Date()) {
  if (!recurrence) return null;
  const parsed = parseTime(recurrence.time);
  if (!parsed) return null;

  let candidate = localDateKey(now);
  if (!candidate) return null;

  const todayDeadline = deadlineFor(candidate, parsed.text);
  if (todayDeadline && now.getTime() >= Date.parse(todayDeadline)) {
    candidate = addDays(candidate, 1);
  }

  return nextActiveDate(recurrence, candidate, { includeFrom: true });
}

/**
 * Ocorrência vigente de uma tarefa.
 *
 * - tarefa única: active, com o deadline original;
 * - fixa: active (hoje), excluded (hoje é folga) ou upcoming (ainda não começou).
 */
function occurrenceFor(task, todayKey = localDateKey()) {
  if (!task || !todayKey) return null;

  if (!task.recurrence) {
    return {
      state: 'active',
      date: null,
      deadline: task.deadline || null,
      nextDate: null,
      nextDeadline: null,
    };
  }

  const recurrence = task.recurrence;
  const start = isValidDateKey(recurrence.startDate)
    ? recurrence.startDate
    : localDateKey(task.createdAt || new Date());
  if (!start) return null;

  if (todayKey < start) {
    const nextDate = nextActiveDate(recurrence, start, { includeFrom: true });
    return {
      state: 'upcoming',
      date: null,
      deadline: null,
      nextDate,
      nextDeadline: nextDate ? deadlineFor(nextDate, recurrence.time) : null,
    };
  }

  if (isExcluded(recurrence, todayKey)) {
    const nextDate = nextActiveDate(recurrence, addDays(todayKey, 1), { includeFrom: true });
    return {
      state: 'excluded',
      date: null,
      deadline: null,
      nextDate,
      nextDeadline: nextDate ? deadlineFor(nextDate, recurrence.time) : null,
    };
  }

  return {
    state: 'active',
    date: todayKey,
    deadline: deadlineFor(todayKey, recurrence.time),
    nextDate: null,
    nextDeadline: null,
  };
}

/**
 * Conclusão de uma pessoa na ocorrência do dia.
 * Em tarefa fixa, a conclusão de ontem nunca conta para hoje.
 */
function completionFor(task, dateKey, userId) {
  if (!task) return null;

  if (!task.recurrence) {
    const assignment = (task.assignments || []).find((item) => item.userId === userId);
    return assignment ? assignment.completedAt || null : null;
  }

  if (!dateKey) return null;
  const entry = (task.completions || []).find(
    (item) => item.date === dateKey && item.userId === userId,
  );
  return entry ? entry.completedAt : null;
}

function previousActiveDate(recurrence, fromKey) {
  if (!recurrence || !isValidDateKey(fromKey)) return null;
  const start = isValidDateKey(recurrence.startDate) ? recurrence.startDate : null;
  let key = addDays(fromKey, -1);

  for (let index = 0; index < 370 && key; index += 1) {
    if (start && key < start) return null;
    if (!isExcluded(recurrence, key)) return key;
    key = addDays(key, -1);
  }
  return null;
}

/**
 * Ocorrência anterior (último dia ativo antes de hoje), com o resultado de cada
 * pessoa: concluída no prazo, atrasada ou não concluída.
 *
 * É isso que fecha o dia à meia-noite: a ocorrência de ontem continua registrada
 * como "não concluída" ou "atrasada", enquanto a de hoje começa zerada.
 */
function previousOccurrenceFor(task, todayKey = localDateKey()) {
  if (!task || !task.recurrence || !todayKey) return null;

  const recurrence = task.recurrence;
  const start = isValidDateKey(recurrence.startDate) ? recurrence.startDate : null;
  if (!start || todayKey <= start) return null;

  const date = previousActiveDate(recurrence, todayKey);
  if (!date) return null;

  const deadline = deadlineFor(date, recurrence.time);
  const deadlineTime = Date.parse(deadline);
  const assignments = (task.assignments || [])
    .map((assignment) => {
      const assignedAtTime = Date.parse(
        assignment.assignedAt || task.createdAt || '',
      );
      if (Number.isFinite(assignedAtTime) && assignedAtTime > deadlineTime) {
        return null;
      }

      const completedAt = completionFor(task, date, assignment.userId);
      let status = 'missed';
      if (completedAt) {
        status = Date.parse(completedAt) <= deadlineTime ? 'done' : 'late';
      }

      return {
        userId: assignment.userId,
        completedAt: completedAt || null,
        status,
      };
    })
    .filter(Boolean);

  if (assignments.length === 0) return null;
  return { date, deadline, assignments };
}

/**
 * Ocorrências fechadas sem conclusão, da mais recente para a mais antiga.
 *
 * Uma ocorrência entra aqui quando o dia terminou e pelo menos uma pessoa
 * designada (que já estava na tarefa antes do prazo) não concluiu sua parte.
 * Conclusões atrasadas não entram: elas são "atrasadas", não "não concluídas".
 */
function missedOccurrencesFor(task, todayKey = localDateKey(), days = 30) {
  if (!task || !task.recurrence || !isValidDateKey(todayKey)) return [];

  const windowDays = Number.isInteger(days) && days > 0 ? days : 30;
  const recurrence = task.recurrence;
  const start = isValidDateKey(recurrence.startDate) ? recurrence.startDate : null;
  if (!start) return [];

  const floor = addDays(todayKey, -windowDays);
  if (!floor) return [];

  const results = [];
  let key = addDays(todayKey, -1);

  for (let index = 0; index < windowDays && key; index += 1) {
    if (key < start || key < floor) break;
    if (!isExcluded(recurrence, key)) {
      const deadline = deadlineFor(key, recurrence.time);
      const deadlineTime = Date.parse(deadline);
      const missed = [];

      for (const assignment of task.assignments || []) {
        const assignedAtTime = Date.parse(
          assignment.assignedAt || task.createdAt || '',
        );
        if (Number.isFinite(assignedAtTime) && assignedAtTime > deadlineTime) {
          continue;
        }
        if (!completionFor(task, key, assignment.userId)) {
          missed.push(assignment.userId);
        }
      }

      if (missed.length > 0) {
        results.push({ date: key, deadline, userIds: missed });
      }
    }

    key = addDays(key, -1);
  }

  return results;
}

module.exports = {
  localDateKey,
  dateFromKey,
  isValidDateKey,
  addDays,
  weekdayOfKey,
  parseTime,
  deadlineFor,
  nextMidnight,
  isExcluded,
  nextActiveDate,
  startDateFor,
  occurrenceFor,
  completionFor,
  previousOccurrenceFor,
  missedOccurrencesFor,
};
