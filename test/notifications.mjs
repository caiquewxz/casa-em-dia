import assert from 'node:assert/strict';
process.env.TZ = process.env.APP_TZ || 'America/Sao_Paulo';
import notifications from '../lib/notifications.js';

const {
  reminderStageFor,
  stageLabel,
  formatTime,
  formatDateKey,
  formatDeadlineLabel,
} = notifications;

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    throw error;
  }
}

console.log('\nCasa em Dia — notificações\n');

check('sem tempo restante não tem lembrete', () => {
  assert.equal(reminderStageFor(0), null);
  assert.equal(reminderStageFor(-1), null);
});

check('janela de 3 horas', () => {
  assert.equal(reminderStageFor(3 * 60 * 60 * 1000), '3h');
  assert.equal(reminderStageFor(2 * 60 * 60 * 1000), '3h');
  assert.equal(reminderStageFor(60 * 60 * 1000 + 1), '3h');
});

check('janela de 1 hora', () => {
  assert.equal(reminderStageFor(60 * 60 * 1000), '1h');
  assert.equal(reminderStageFor(31 * 60 * 1000), '1h');
});

check('janela de 30 minutos', () => {
  assert.equal(reminderStageFor(30 * 60 * 1000), '30m');
  assert.equal(reminderStageFor(6 * 60 * 1000), '30m');
});

check('janela de 5 minutos', () => {
  assert.equal(reminderStageFor(5 * 60 * 1000), '5m');
  assert.equal(reminderStageFor(1), '5m');
});

check('fora da janela de lembretes', () => {
  assert.equal(reminderStageFor(3 * 60 * 60 * 1000 + 1), null);
});

check('rótulos dos estágios', () => {
  assert.equal(stageLabel('3h'), '3 horas');
  assert.equal(stageLabel('1h'), '1 hora');
  assert.equal(stageLabel('30m'), '30 minutos');
  assert.equal(stageLabel('5m'), '5 minutos');
  assert.equal(stageLabel('x'), '');
});

check('hora local formatada', () => {
  const date = new Date(2026, 11, 9, 22, 5, 0);
  assert.equal(formatTime(date.toISOString()), '22:05');
});

check('data YYYY-MM-DD formatada', () => {
  assert.equal(formatDateKey('2026-12-09'), '09/12/2026');
  assert.equal(formatDateKey('inválida'), 'inválida');
});

check('prazo de hoje', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0);
  const deadline = new Date(2026, 11, 9, 22, 0, 0);
  assert.equal(formatDeadlineLabel(deadline.toISOString(), now), 'hoje às 22:00');
});

check('prazo de amanhã', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0);
  const deadline = new Date(2026, 11, 10, 22, 0, 0);
  assert.equal(formatDeadlineLabel(deadline.toISOString(), now), 'amanhã às 22:00');
});

check('prazo de outro dia', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0);
  const deadline = new Date(2026, 11, 11, 22, 0, 0);
  assert.equal(formatDeadlineLabel(deadline.toISOString(), now), '11/12/2026 às 22:00');
});

check('prazo inválido', () => {
  assert.equal(formatDeadlineLabel('não é data'), 'sem prazo');
});

console.log(`\n  ${passed} passaram, 0 falharam\n`);
