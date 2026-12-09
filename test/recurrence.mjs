'use strict';

import assert from 'node:assert/strict';
import recurrence from '../lib/recurrence.js';

const {
  localDateKey,
  weekdayOfKey,
  parseTime,
  isValidDateKey,
  deadlineFor,
  nextMidnight,
  nextActiveDate,
  startDateFor,
  occurrenceFor,
  completionFor,
  previousOccurrenceFor,
  missedOccurrencesFor,
} = recurrence;

process.env.TZ = process.env.APP_TZ || 'America/Sao_Paulo';

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✗ ${name} — ${error.message}`);
  }
}

const at = (hour, minute = 0, day = 9) => new Date(2026, 11, day, hour, minute, 0, 0);

const baseRecurrence = {
  time: '20:00',
  excludedWeekdays: [],
  excludedDates: [],
  startDate: '2026-12-09',
};

const task = {
  deadline: null,
  recurrence: baseRecurrence,
  assignments: [{ userId: 'u1', completedAt: null }],
  completions: [
    {
      date: '2026-12-09',
      userId: 'u1',
      completedAt: new Date(2026, 11, 9, 19, 30, 0, 0).toISOString(),
    },
  ],
};

console.log('\nCasa em Dia — regras das tarefas fixas\n');

check('data local em formato YYYY-MM-DD', () => {
  assert.equal(localDateKey(at(10)), '2026-12-09');
});

check('dia da semana de 09/12/2026 é quarta-feira (3)', () => {
  assert.equal(weekdayOfKey('2026-12-09'), 3);
});

check('horário aceita 9:05 e normaliza para 09:05', () => {
  assert.equal(parseTime('9:05').text, '09:05');
  assert.equal(parseTime('24:00'), null);
});

check('data inexistente é recusada', () => {
  assert.equal(isValidDateKey('2026-02-30'), false);
  assert.equal(isValidDateKey('2026-12-09'), true);
});

check('prazo do dia é no horário local', () => {
  const deadline = deadlineFor('2026-12-09', '20:00');
  const date = new Date(deadline);
  assert.equal(date.getHours(), 20);
  assert.equal(date.getMinutes(), 0);
});

check('próxima meia-noite é 00:00 do dia seguinte', () => {
  const midnight = new Date(nextMidnight(at(10)));
  assert.equal(midnight.getDate(), 10);
  assert.equal(midnight.getHours(), 0);
  assert.equal(midnight.getMinutes(), 0);
});

check('tarefa criada antes do prazo começa hoje', () => {
  assert.equal(startDateFor(baseRecurrence, at(10)), '2026-12-09');
});

check('tarefa criada depois do prazo começa amanhã', () => {
  assert.equal(startDateFor(baseRecurrence, at(21)), '2026-12-10');
});

check('tarefa começa no próximo dia quando hoje está excluído', () => {
  const recurrence = { ...baseRecurrence, excludedWeekdays: [3] };
  assert.equal(startDateFor(recurrence, at(10)), '2026-12-10');
});

check('ocorrência de hoje fica ativa e com o prazo do dia', () => {
  const occurrence = occurrenceFor(task, '2026-12-09');
  assert.equal(occurrence.state, 'active');
  assert.equal(occurrence.date, '2026-12-09');
  assert.equal(new Date(occurrence.deadline).getHours(), 20);
});

check('progresso de ontem não conta no dia seguinte', () => {
  assert.equal(completionFor(task, '2026-12-09', 'u1') !== null, true);
  const tomorrow = occurrenceFor(task, '2026-12-10');
  assert.equal(tomorrow.state, 'active');
  assert.equal(tomorrow.date, '2026-12-10');
  assert.equal(completionFor(task, '2026-12-10', 'u1'), null);
});

check('dia da semana excluído vira folga, com próxima data', () => {
  const recurrence = { ...baseRecurrence, excludedWeekdays: [3] };
  const excludedTask = { ...task, recurrence };
  const today = occurrenceFor(excludedTask, '2026-12-09');
  assert.equal(today.state, 'excluded');
  assert.equal(today.date, null);
  assert.equal(today.nextDate, '2026-12-10');
  assert.equal(new Date(today.nextDeadline).getHours(), 20);
});

check('data específica excluída vira folga', () => {
  const recurrence = { ...baseRecurrence, excludedDates: ['2026-12-09'] };
  const excludedTask = { ...task, recurrence };
  const today = occurrenceFor(excludedTask, '2026-12-09');
  assert.equal(today.state, 'excluded');
  assert.equal(today.nextDate, '2026-12-10');
});

check('tarefa que ainda não começou fica upcoming', () => {
  const futureTask = {
    ...task,
    recurrence: { ...baseRecurrence, startDate: '2026-12-10' },
  };
  const today = occurrenceFor(futureTask, '2026-12-09');
  assert.equal(today.state, 'upcoming');
  assert.equal(today.nextDate, '2026-12-10');
  assert.equal(new Date(today.nextDeadline).getHours(), 20);
});

check('todos os dias excluídos não têm próxima data', () => {
  const recurrence = {
    ...baseRecurrence,
    excludedWeekdays: [0, 1, 2, 3, 4, 5, 6],
  };
  assert.equal(nextActiveDate(recurrence, '2026-12-09'), null);
  assert.equal(startDateFor(recurrence, at(10)), null);
});

check('tarefa única usa a conclusão da própria designação', () => {
  const oneOff = {
    deadline: '2026-12-09T23:00:00.000Z',
    recurrence: null,
    assignments: [
      { userId: 'u1', completedAt: '2026-12-09T22:00:00.000Z' },
    ],
    completions: [],
  };
  const occurrence = occurrenceFor(oneOff, '2026-12-09');
  assert.equal(occurrence.state, 'active');
  assert.equal(completionFor(oneOff, null, 'u1'), '2026-12-09T22:00:00.000Z');
});

check('fechamento do dia: concluída no prazo vira "concluída"', () => {
  const previous = previousOccurrenceFor(task, '2026-12-10');
  assert.equal(previous.date, '2026-12-09');
  assert.equal(previous.assignments[0].status, 'done');
});

check('fechamento do dia: feita depois do prazo vira "atrasada"', () => {
  const lateTask = {
    ...task,
    completions: [
      {
        date: '2026-12-09',
        userId: 'u1',
        completedAt: new Date(2026, 11, 9, 21, 0, 0, 0).toISOString(),
      },
    ],
  };
  const previous = previousOccurrenceFor(lateTask, '2026-12-10');
  assert.equal(previous.assignments[0].status, 'late');
});

check('fechamento do dia: sem conclusão vira "não concluída"', () => {
  const missedTask = { ...task, completions: [] };
  const previous = previousOccurrenceFor(missedTask, '2026-12-10');
  assert.equal(previous.assignments[0].status, 'missed');
});

check('não inventa dia anterior para quem entrou depois', () => {
  const newTask = {
    ...task,
    assignments: [
      {
        userId: 'u1',
        completedAt: null,
        assignedAt: new Date(2026, 11, 10, 9, 0, 0, 0).toISOString(),
      },
    ],
  };
  assert.equal(previousOccurrenceFor(newTask, '2026-12-10'), null);
});

check('não existe ocorrência anterior no primeiro dia', () => {
  assert.equal(previousOccurrenceFor(task, '2026-12-09'), null);
});

check('o dia anterior respeita os dias de exclusão', () => {
  const recurrence = {
    ...baseRecurrence,
    startDate: '2026-12-08',
    excludedWeekdays: [3],
    excludedDates: [],
  };
  const previousTask = {
    ...task,
    recurrence,
    completions: [
      {
        date: '2026-12-08',
        userId: 'u1',
        completedAt: new Date(2026, 11, 8, 19, 0, 0, 0).toISOString(),
      },
    ],
  };
  const previous = previousOccurrenceFor(previousTask, '2026-12-10');
  assert.equal(previous.date, '2026-12-08');
  assert.equal(previous.assignments[0].status, 'done');
});

check('histórico lista os dias fechados sem conclusão', () => {
  const missed = missedOccurrencesFor({ ...task, completions: [] }, '2026-12-11');
  assert.deepEqual(
    missed.map((entry) => entry.date),
    ['2026-12-10', '2026-12-09'],
  );
  assert.equal(missed[0].userIds.length, 1);
});

check('dia concluído não entra no histórico de não concluídas', () => {
  const doneTask = {
    ...task,
    completions: [
      {
        date: '2026-12-10',
        userId: 'u1',
        completedAt: new Date(2026, 11, 10, 19, 0, 0, 0).toISOString(),
      },
    ],
  };
  const missed = missedOccurrencesFor(doneTask, '2026-12-11');
  assert.deepEqual(missed.map((entry) => entry.date), ['2026-12-09']);
});

check('conclusão atrasada não entra no histórico de não concluídas', () => {
  const lateTask = {
    ...task,
    completions: [
      {
        date: '2026-12-10',
        userId: 'u1',
        completedAt: new Date(2026, 11, 10, 22, 30, 0, 0).toISOString(),
      },
    ],
  };
  const missed = missedOccurrencesFor(lateTask, '2026-12-11');
  assert.deepEqual(missed.map((entry) => entry.date), ['2026-12-09']);
});

check('histórico respeita a janela de 30 dias', () => {
  const oldTask = {
    ...task,
    recurrence: { ...baseRecurrence, startDate: '2026-11-01' },
    completions: [],
  };
  const missed = missedOccurrencesFor(oldTask, '2026-12-11', 5);
  assert.deepEqual(
    missed.map((entry) => entry.date),
    ['2026-12-10', '2026-12-09', '2026-12-08', '2026-12-07', '2026-12-06'],
  );
});

console.log(`\n  ${passed} passaram, ${failed} falharam\n`);
process.exit(failed === 0 ? 0 : 1);
