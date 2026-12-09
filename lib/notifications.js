'use strict';

const { addDays, localDateKey } = require('./recurrence');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const REMINDER_STAGES = [
  { id: '3h', ms: 3 * HOUR, label: '3 horas' },
  { id: '1h', ms: 1 * HOUR, label: '1 hora' },
  { id: '30m', ms: 30 * MINUTE, label: '30 minutos' },
  { id: '5m', ms: 5 * MINUTE, label: '5 minutos' },
];

const STAGE_LABEL = new Map(REMINDER_STAGES.map((stage) => [stage.id, stage.label]));

/**
 * Retorna o estágio de lembrete correspondente à janela atual.
 * Em cada janela, só o estágio mais próximo é retornado, o que evita
 * disparar 3h, 1h, 30m e 5m de uma vez quando o servidor reinicia.
 */
function reminderStageFor(msLeft) {
  if (!Number.isFinite(msLeft) || msLeft <= 0) return null;
  if (msLeft <= 5 * MINUTE) return '5m';
  if (msLeft <= 30 * MINUTE) return '30m';
  if (msLeft <= 1 * HOUR) return '1h';
  if (msLeft <= 3 * HOUR) return '3h';
  return null;
}

function stageLabel(id) {
  return STAGE_LABEL.get(id) || '';
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  return new Intl.DateTimeFormat('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value || '');
}

/**
 * "hoje às 22:00", "amanhã às 22:00" ou "08/12 às 22:00".
 */
function formatDeadlineLabel(iso, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'sem prazo';
  const key = localDateKey(date);
  const today = localDateKey(now);
  const time = formatTime(iso);
  if (key === today) return `hoje às ${time}`;
  if (key === addDays(today, 1)) return `amanhã às ${time}`;
  return `${formatDateKey(key)} às ${time}`;
}

module.exports = {
  REMINDER_STAGES,
  reminderStageFor,
  stageLabel,
  formatTime,
  formatDateKey,
  formatDeadlineLabel,
};
