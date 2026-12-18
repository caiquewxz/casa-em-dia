'use strict';

process.env.TZ = process.env.APP_TZ || 'America/Sao_Paulo';

/**
 * Teste de fumaça da API e das páginas.
 *
 * Uso:
 *   PORT=4123 DATA_DIR=./.test-data node server.js
 *   BASE=http://127.0.0.1:4123 node test/smoke.mjs
 */

const BASE = process.env.BASE || 'http://127.0.0.1:4123';

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function expectStatus(name, response, status) {
  check(`${name} → ${status}`, response.status === status, `recebeu ${response.status}`);
}

function makeClient() {
  return { cookie: '' };
}

async function request(path, options = {}) {
  const {
    method = 'GET',
    body,
    client,
    csrf = true,
    redirect = 'follow',
    headers = {},
  } = options;

  const requestHeaders = { ...headers };
  if (client && client.cookie) requestHeaders.cookie = client.cookie;
  if (csrf) requestHeaders['X-Requested-With'] = 'casa-em-dia';
  if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';

  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });

  const rawCookie = response.headers.get('set-cookie');
  if (rawCookie && client) client.cookie = rawCookie.split(';')[0];

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  let text = '';
  if (contentType.includes('application/json')) {
    data = await response.json().catch(() => null);
  } else {
    text = await response.text();
  }

  return { status: response.status, data, text, headers: response.headers };
}

function hoursFromNow(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

const pad = (value) => String(value).padStart(2, '0');

function localDateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function laterTodayTime() {
  const now = new Date();
  const later = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  if (later.getDate() !== now.getDate()) return '23:59';
  return `${pad(later.getHours())}:${pad(later.getMinutes())}`;
}

async function main() {
  console.log(`\nCasa em Dia — testes em ${BASE}\n`);

  console.log('Páginas iniciais');
  const login = await request('/');
  expectStatus('GET /', login, 200);
  check('login não menciona páginas reservadas', !login.text.includes('/criar-'));

  const health = await request('/healthz');
  expectStatus('GET /healthz', health, 200);
  check('healthz responde ok', health.data && health.data.ok === true);

  const pushConfig = await request('/api/push/config');
  expectStatus('GET /api/push/config', pushConfig, 200);
  check(
    'configuração push expõe a chave pública',
    pushConfig.data &&
      pushConfig.data.enabled === true &&
      typeof pushConfig.data.publicKey === 'string' &&
      pushConfig.data.publicKey.length > 80,
    JSON.stringify(pushConfig.data),
  );

  const adminAnon = await request('/admin/', { redirect: 'manual' });
  expectStatus('GET /admin/ sem sessão', adminAnon, 302);
  check('redireciona para o login', adminAnon.headers.get('location') === '/');

  const userAnon = await request('/usuario/', { redirect: 'manual' });
  expectStatus('GET /usuario/ sem sessão', userAnon, 302);
  check('redireciona para o login', userAnon.headers.get('location') === '/');

  const setupPage = await request('/criar-admin/');
  expectStatus('GET /criar-admin/ no primeiro acesso', setupPage, 200);
  check('página de administrador tem formulário', setupPage.text.includes('Criar administrador'));
  check('nonce do CSP foi aplicado', !setupPage.text.includes('__CSP_NONCE__'));

  const hiddenAnon = await request('/criar-usuario/');
  expectStatus('GET /criar-usuario/ sem sessão', hiddenAnon, 404);

  const createUserAnon = await request('/api/contas/usuario', {
    method: 'POST',
    body: { name: 'Intruso', username: 'intruso', password: 'segredo1' },
  });
  expectStatus('POST /api/contas/usuario sem sessão', createUserAnon, 401);

  console.log('\nPrimeiro administrador');
  const admin = makeClient();
  const bootstrap = await request('/api/contas/admin', {
    method: 'POST',
    client: admin,
    body: { name: 'Ana Admin', username: 'ana', password: 'segredo1' },
  });
  expectStatus('POST /api/contas/admin (bootstrap)', bootstrap, 201);
  check('primeiro usuário é admin', bootstrap.data && bootstrap.data.me && bootstrap.data.me.role === 'admin');
  check('sessão do admin foi criada', Boolean(admin.cookie));

  const adminPage = await request('/admin/', { client: admin });
  expectStatus('GET /admin/ como admin', adminPage, 200);
  check('painel carrega seu próprio JS', adminPage.text.includes('/admin/admin.js'));
  check('painel carrega o helper de notificações', adminPage.text.includes('/push.js'));
  check('painel tem botão de notificações', adminPage.text.includes('data-push-toggle'));
  check('painel não menciona cadastros reservados', !/criar-(admin|usuario)/.test(adminPage.text));

  const fakeSubscription = {
    endpoint: `https://example.invalid/push/${'a'.repeat(24)}`,
    keys: {
      p256dh: Buffer.alloc(65, 7).toString('base64url'),
      auth: Buffer.alloc(16, 3).toString('base64url'),
    },
  };

  const subscribe = await request('/api/push/subscribe', {
    method: 'POST',
    client: admin,
    body: { subscription: fakeSubscription },
  });
  expectStatus('POST /api/push/subscribe', subscribe, 201);
  check('assinatura fica vinculada ao admin', subscribe.data && subscribe.data.devices === 1);

  const pushStatus = await request(
    `/api/push/status?endpoint=${encodeURIComponent(fakeSubscription.endpoint)}`,
    { client: admin },
  );
  expectStatus('GET /api/push/status', pushStatus, 200);
  check('status confirma a assinatura', pushStatus.data && pushStatus.data.subscribed === true);

  const invalidSubscription = await request('/api/push/subscribe', {
    method: 'POST',
    client: admin,
    body: { subscription: { endpoint: 'https://example.invalid/x', keys: {} } },
  });
  expectStatus('assinatura inválida', invalidSubscription, 400);

  const subscribeWithoutCsrf = await request('/api/push/subscribe', {
    method: 'POST',
    client: admin,
    csrf: false,
    body: { subscription: fakeSubscription },
  });
  expectStatus('assinatura sem CSRF', subscribeWithoutCsrf, 403);

  const unsubscribe = await request('/api/push/unsubscribe', {
    method: 'POST',
    client: admin,
    body: { endpoint: fakeSubscription.endpoint },
  });
  expectStatus('POST /api/push/unsubscribe', unsubscribe, 200);
  const afterUnsubscribe = await request(
    `/api/push/status?endpoint=${encodeURIComponent(fakeSubscription.endpoint)}`,
    { client: admin },
  );
  check(
    'status volta a falso após desativar',
    afterUnsubscribe.data && afterUnsubscribe.data.subscribed === false,
  );

  const setupAsAdmin = await request('/criar-admin/', { client: admin });
  expectStatus('GET /criar-admin/ como admin', setupAsAdmin, 200);
  const setupAfterBootstrap = await request('/criar-admin/');
  expectStatus('GET /criar-admin/ anônimo após bootstrap', setupAfterBootstrap, 404);

  const userCreationPage = await request('/criar-usuario/', { client: admin });
  expectStatus('GET /criar-usuario/ como admin', userCreationPage, 200);
  check('página de usuário comum tem formulário', userCreationPage.text.includes('Criar usuário comum'));

  const userPanelAsAdmin = await request('/usuario/', { client: admin, redirect: 'manual' });
  expectStatus('GET /usuario/ como admin', userPanelAsAdmin, 302);
  check('admin é levado ao painel de admin', userPanelAsAdmin.headers.get('location') === '/admin/');

  console.log('\nCriação de contas comuns');
  const bruno = makeClient();
  const createBruno = await request('/api/contas/usuario', {
    method: 'POST',
    client: admin,
    body: { name: 'Bruno', username: 'bruno', password: 'segredo2' },
  });
  expectStatus('admin cria Bruno', createBruno, 201);
  check('Bruno é usuário comum', createBruno.data.user.role === 'user');

  const createCarla = await request('/api/contas/usuario', {
    method: 'POST',
    client: admin,
    body: { name: 'Carla', username: 'carla', password: 'segredo3' },
  });
  expectStatus('admin cria Carla', createCarla, 201);

  const duplicate = await request('/api/contas/usuario', {
    method: 'POST',
    client: admin,
    body: { name: 'Outro Bruno', username: 'bruno', password: 'segredo4' },
  });
  expectStatus('usuário duplicado', duplicate, 409);

  const stateAdmin = await request('/api/state', { client: admin });
  expectStatus('GET /api/state admin', stateAdmin, 200);
  check('três pessoas cadastradas', stateAdmin.data.users.length === 3);

  console.log('\nLogin e isolamento dos painéis');
  const loginBruno = await request('/api/auth/login', {
    method: 'POST',
    client: bruno,
    body: { username: 'bruno', password: 'segredo2' },
  });
  expectStatus('login do Bruno', loginBruno, 200);
  check('Bruno entra como comum', loginBruno.data.me.role === 'user');

  const brunoPanel = await request('/usuario/', { client: bruno });
  expectStatus('GET /usuario/ como Bruno', brunoPanel, 200);
  check('painel do usuário carrega seu próprio JS', brunoPanel.text.includes('/usuario/usuario.js'));
  check('painel do usuário não tem link para admin', !brunoPanel.text.includes('/admin/'));

  const adminAsBruno = await request('/admin/', { client: bruno, redirect: 'manual' });
  expectStatus('GET /admin/ como comum', adminAsBruno, 302);
  check('comum é levado ao painel de usuário', adminAsBruno.headers.get('location') === '/usuario/');

  expectStatus(
    'GET /criar-usuario/ como comum',
    await request('/criar-usuario/', { client: bruno }),
    404,
  );
  expectStatus(
    'GET /criar-admin/ como comum',
    await request('/criar-admin/', { client: bruno }),
    404,
  );

  const createTaskAsBruno = await request('/api/tasks', {
    method: 'POST',
    client: bruno,
    body: { title: 'Tarefa indevida', deadline: hoursFromNow(2), assigneeIds: [] },
  });
  expectStatus('comum não cria tarefa', createTaskAsBruno, 403);

  const users = stateAdmin.data.users;
  const anaId = users.find((user) => user.username === 'ana').id;
  const brunoId = users.find((user) => user.username === 'bruno').id;
  const carlaId = users.find((user) => user.username === 'carla').id;

  console.log('\nTarefas e prazos');
  const taskOne = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Lavar a louça do jantar',
      description: 'Usar o sabão novo.',
      deadline: hoursFromNow(2),
      assigneeIds: [anaId, brunoId, carlaId],
    },
  });
  expectStatus('admin cria tarefa com três responsáveis', taskOne, 201);
  check('tarefa tem três designações', taskOne.data.task.assignments.length === 3);

  const brunoState = await request('/api/state', { client: bruno });
  check('Bruno vê a tarefa designada', brunoState.data.tasks.some((task) => task.id === taskOne.data.task.id));
  check(
    'Bruno vê os demais responsáveis',
    brunoState.data.tasks.find((task) => task.id === taskOne.data.task.id).assignments.length === 3,
  );

  const doneBruno = await request(
    `/api/tasks/${taskOne.data.task.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno conclui a própria parte', doneBruno, 200);
  check('conclusão registrada', Boolean(doneBruno.data.task.assignments.find((item) => item.userId === brunoId).completedAt));

  const completeOther = await request(
    `/api/tasks/${taskOne.data.task.id}/assignments/${carlaId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno não conclui a parte de Carla', completeOther, 403);

  const reopen = await request(
    `/api/tasks/${taskOne.data.task.id}/assignments/${brunoId}/reopen`,
    { method: 'POST', client: admin, body: {} },
  );
  expectStatus('admin reabre a parte do Bruno', reopen, 200);
  check('conclusão removida', !reopen.data.task.assignments.find((item) => item.userId === brunoId).completedAt);

  const lateTask = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Tirar o lixo',
      deadline: hoursFromNow(1),
      assigneeIds: [brunoId],
    },
  });
  expectStatus('admin cria tarefa para o Bruno', lateTask, 201);

  const pastDeadline = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const moveToPast = await request(`/api/tasks/${lateTask.data.task.id}`, {
    method: 'PATCH',
    client: admin,
    body: { deadline: pastDeadline },
  });
  expectStatus('admin move o prazo para o passado', moveToPast, 200);

  const completeLate = await request(
    `/api/tasks/${lateTask.data.task.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno conclui fora do prazo', completeLate, 200);
  const lateAssignment = completeLate.data.task.assignments.find((item) => item.userId === brunoId);
  check('conclusão depois do prazo é registrada', Date.parse(lateAssignment.completedAt) > Date.parse(pastDeadline));

  const justifyLate = await request('/api/justifications', {
    method: 'POST',
    client: bruno,
    body: {
      taskId: lateTask.data.task.id,
      date: 'once',
      reason: 'O caminhão de lixo passou mais cedo.',
    },
  });
  expectStatus('justifica tarefa concluída com atraso', justifyLate, 200);
  check('justificativa de atraso fica vinculada à pessoa', justifyLate.data.justification.userId === brunoId);

  const justifyTask = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Justificar tarefa atrasada',
      deadline: hoursFromNow(1),
      assigneeIds: [brunoId],
    },
  });
  expectStatus('admin cria tarefa para justificar', justifyTask, 201);
  await request(`/api/tasks/${justifyTask.data.task.id}`, {
    method: 'PATCH',
    client: admin,
    body: { deadline: pastDeadline },
  });

  const justifyBefore = await request('/api/justifications', {
    method: 'POST',
    client: bruno,
    body: { taskId: taskOne.data.task.id, date: 'once', reason: 'Ainda no prazo.' },
  });
  expectStatus('não justifica tarefa dentro do prazo', justifyBefore, 409);

  const justifyWrongUser = await request('/api/justifications', {
    method: 'POST',
    client: admin,
    body: { taskId: justifyTask.data.task.id, date: 'once', reason: 'Não é minha.' },
  });
  expectStatus('não justifica tarefa de outra pessoa', justifyWrongUser, 403);

  const justifyEmpty = await request('/api/justifications', {
    method: 'POST',
    client: bruno,
    body: { taskId: justifyTask.data.task.id, date: 'once', reason: '   ' },
  });
  expectStatus('justificativa vazia é recusada', justifyEmpty, 400);

  const justify = await request('/api/justifications', {
    method: 'POST',
    client: bruno,
    body: {
      taskId: justifyTask.data.task.id,
      date: 'once',
      reason: 'Precisei sair mais cedo por causa do trabalho.',
    },
  });
  expectStatus('Bruno justifica tarefa atrasada', justify, 200);
  check(
    'justificativa aparece na tarefa',
    justify.data.task.justifications.some(
      (item) => item.userId === brunoId && item.reason === 'Precisei sair mais cedo por causa do trabalho.',
    ),
  );
  const justifyId = justify.data.justification.id;

  const justifyUpdate = await request('/api/justifications', {
    method: 'POST',
    client: bruno,
    body: {
      taskId: justifyTask.data.task.id,
      date: 'once',
      reason: 'Atualizei: precisei sair mais cedo por causa do trabalho.',
    },
  });
  expectStatus('Bruno edita a justificativa', justifyUpdate, 200);
  check(
    'editar mantém uma única justificativa',
    justifyUpdate.data.justification.id === justifyId &&
      justifyUpdate.data.task.justifications.length === 1,
  );

  const adminJustifyState = await request('/api/state', { client: admin });
  const adminJustifyTask = adminJustifyState.data.tasks.find(
    (item) => item.id === justifyTask.data.task.id,
  );
  check(
    'admin vê quem justificou',
    adminJustifyTask.justifications.some(
      (item) => item.userId === brunoId && item.userName === 'Bruno',
    ),
  );

  const brunoJustifyState = await request('/api/state', { client: bruno });
  const brunoJustifyTask = brunoJustifyState.data.tasks.find(
    (item) => item.id === justifyTask.data.task.id,
  );
  check(
    'Bruno vê a própria justificativa',
    brunoJustifyTask.justifications.length === 1,
  );
  check(
    'notificações e justificativas não vazam para outro usuário',
    !(brunoJustifyTask.justifications || []).some((item) => item.userId !== brunoId),
  );

  const pastCreate = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: { title: 'Passado', deadline: pastDeadline, assigneeIds: [brunoId] },
  });
  expectStatus('não cria tarefa já vencida', pastCreate, 400);

  const noAssignees = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: { title: 'Sem ninguém', deadline: hoursFromNow(1), assigneeIds: [] },
  });
  expectStatus('tarefa sem responsável é recusada', noAssignees, 400);

  console.log('\nTarefas fixas e fechamento do dia');
  const todayKey = localDateKey();
  const todayWeekday = new Date().getDay();
  const recurringTime = laterTodayTime();

  const recurring = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Fechar as janelas',
      description: 'Conferir todos os quartos.',
      recurring: true,
      deadlineTime: recurringTime,
      excludedWeekdays: [],
      excludedDates: [],
      assigneeIds: [brunoId],
    },
  });
  expectStatus('admin cria tarefa fixa', recurring, 201);
  const recurringTask = recurring.data.task;
  check('tarefa fixa marcada como diária', recurringTask.recurring === true);
  check('primeiro dia começa ativo', recurringTask.occurrence.state === 'active');
  check(
    'prazo da ocorrência é hoje no horário escolhido',
    new Date(recurringTask.deadline).getHours() === Number(recurringTime.slice(0, 2)),
  );
  check('primeiro dia não tem ocorrência anterior', recurringTask.previousOccurrence === null);
  check(
    'primeiro dia não tem histórico de não concluídas',
    Array.isArray(recurringTask.missedOccurrences) && recurringTask.missedOccurrences.length === 0,
  );
  check('servidor informa o dia atual', recurring.data.serverDay === todayKey);
  const reset = new Date(recurring.data.nextResetAt);
  check(
    'próximo reset é à meia-noite local',
    reset.getHours() === 0 && reset.getMinutes() === 0 && reset.getSeconds() === 0,
  );

  const recurringDone = await request(
    `/api/tasks/${recurringTask.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno conclui a tarefa fixa de hoje', recurringDone, 200);
  check(
    'conclusão de hoje registrada',
    Boolean(recurringDone.data.task.assignments.find((item) => item.userId === brunoId).completedAt),
  );

  const recurringReopen = await request(
    `/api/tasks/${recurringTask.id}/assignments/${brunoId}/reopen`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno reabre a tarefa fixa de hoje', recurringReopen, 200);
  check(
    'progresso do dia voltou a ficar em aberto',
    !recurringReopen.data.task.assignments.find((item) => item.userId === brunoId).completedAt,
  );

  const makeLate = await request(`/api/tasks/${recurringTask.id}`, {
    method: 'PATCH',
    client: admin,
    body: { deadlineTime: '00:00' },
  });
  expectStatus('admin move o horário diário para o passado', makeLate, 200);
  check('tarefa continua ativa hoje', makeLate.data.task.occurrence.state === 'active');

  const recurringLateDone = await request(
    `/api/tasks/${recurringTask.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('Bruno conclui a tarefa fixa depois do prazo', recurringLateDone, 200);
  const lateRecurringAssignment = recurringLateDone.data.task.assignments.find(
    (item) => item.userId === brunoId,
  );
  check(
    'conclusão depois do prazo fica registrada como atrasada',
    Date.parse(lateRecurringAssignment.completedAt) > Date.parse(recurringLateDone.data.task.deadline),
  );

  const excludeWeekday = await request(`/api/tasks/${recurringTask.id}`, {
    method: 'PATCH',
    client: admin,
    body: { excludedWeekdays: [todayWeekday] },
  });
  expectStatus('admin exclui o dia da semana de hoje', excludeWeekday, 200);
  check('hoje virou folga', excludeWeekday.data.task.occurrence.state === 'excluded');
  check(
    'folga mostra a próxima data ativa',
    excludeWeekday.data.task.occurrence.nextDate !== todayKey &&
      Boolean(excludeWeekday.data.task.occurrence.nextDeadline),
  );
  const completeOnRestDay = await request(
    `/api/tasks/${recurringTask.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('não conclui tarefa fixa em dia de folga', completeOnRestDay, 409);

  const excludeDate = await request(`/api/tasks/${recurringTask.id}`, {
    method: 'PATCH',
    client: admin,
    body: { excludedWeekdays: [], excludedDates: [todayKey] },
  });
  expectStatus('admin exclui uma data específica', excludeDate, 200);
  check('data específica virou folga', excludeDate.data.task.occurrence.state === 'excluded');

  const upcoming = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Regar o jardim',
      recurring: true,
      deadlineTime: '00:00',
      excludedWeekdays: [],
      excludedDates: [],
      assigneeIds: [brunoId],
    },
  });
  expectStatus('tarefa fixa criada depois do horário', upcoming, 201);
  check('tarefa que ainda não começou fica upcoming', upcoming.data.task.occurrence.state === 'upcoming');
  const completeUpcoming = await request(
    `/api/tasks/${upcoming.data.task.id}/assignments/${brunoId}/complete`,
    { method: 'POST', client: bruno, body: {} },
  );
  expectStatus('não conclui tarefa fixa antes de começar', completeUpcoming, 409);

  const allWeekdays = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Nunca',
      recurring: true,
      deadlineTime: '20:00',
      excludedWeekdays: [0, 1, 2, 3, 4, 5, 6],
      excludedDates: [],
      assigneeIds: [brunoId],
    },
  });
  expectStatus('recusa todos os dias excluídos', allWeekdays, 400);

  const badTime = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Horário inválido',
      recurring: true,
      deadlineTime: '25:00',
      excludedWeekdays: [],
      excludedDates: [],
      assigneeIds: [brunoId],
    },
  });
  expectStatus('recusa horário diário inválido', badTime, 400);

  const badDate = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: {
      title: 'Data inválida',
      recurring: true,
      deadlineTime: '20:00',
      excludedWeekdays: [],
      excludedDates: ['2026-02-30'],
      assigneeIds: [brunoId],
    },
  });
  expectStatus('recusa data de exclusão inválida', badDate, 400);

  console.log('\nEquipe, remoções e proteções');
  const carlaTask = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: { title: 'Regar as plantas', deadline: hoursFromNow(5), assigneeIds: [carlaId] },
  });
  expectStatus('tarefa só da Carla', carlaTask, 201);

  const deleteCarla = await request(`/api/users/${carlaId}`, {
    method: 'DELETE',
    client: admin,
    body: {},
  });
  expectStatus('admin remove Carla', deleteCarla, 200);

  const stateAfterDelete = await request('/api/state', { client: admin });
  check('tarefa sem responsáveis foi removida', !stateAfterDelete.data.tasks.some((task) => task.id === carlaTask.data.task.id));
  check('Carla saiu da equipe', !stateAfterDelete.data.tasks.some((task) => task.assignments.some((assignment) => assignment.userId === carlaId)));

  const selfDelete = await request(`/api/users/${anaId}`, {
    method: 'DELETE',
    client: admin,
    body: {},
  });
  expectStatus('admin não remove a si mesmo', selfDelete, 400);

  const demoteLastAdmin = await request(`/api/users/${anaId}`, {
    method: 'PATCH',
    client: admin,
    body: { role: 'user' },
  });
  expectStatus('não rebaixa o último admin', demoteLastAdmin, 400);

  const rename = await request(`/api/users/${brunoId}`, {
    method: 'PATCH',
    client: admin,
    body: { name: 'Bruno Silva' },
  });
  expectStatus('admin edita o nome', rename, 200);
  check('nome atualizado', rename.data.user.name === 'Bruno Silva');

  const adminPageScript = await request('/admin/admin.js');
  expectStatus('GET /admin/admin.js', adminPageScript, 200);
  check('JS do admin não menciona cadastros reservados', !/criar-(admin|usuario)/.test(adminPageScript.text));

  const userPageScript = await request('/usuario/usuario.js');
  expectStatus('GET /usuario/usuario.js', userPageScript, 200);
  check('JS do usuário não menciona cadastros reservados', !/criar-(admin|usuario)/.test(userPageScript.text));

  expectStatus('GET /admin/index.html', await request('/admin/index.html'), 404);
  expectStatus('GET /views/admin.html', await request('/views/admin.html'), 404);
  expectStatus('GET /criar-admin/index.html', await request('/criar-admin/index.html'), 404);

  console.log('\nCSRF');
  const noHeader = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    csrf: false,
    body: { title: 'Sem cabeçalho', deadline: hoursFromNow(1), assigneeIds: [brunoId] },
  });
  expectStatus('POST sem X-Requested-With', noHeader, 403);

  const badOrigin = await request('/api/tasks', {
    method: 'POST',
    client: admin,
    redirect: 'manual',
    headers: { Origin: 'http://malicioso.test' },
    body: { title: 'Origem errada', deadline: hoursFromNow(1), assigneeIds: [brunoId] },
  });
  expectStatus('POST com Origin de outro host', badOrigin, 403);

  console.log('\nTempo real');
  const ac = new AbortController();
  const sse = await fetch(`${BASE}/api/events`, {
    headers: { cookie: admin.cookie },
    signal: ac.signal,
  });
  check('SSE conecta', sse.status === 200);
  const reader = sse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const sseTask = request('/api/tasks', {
    method: 'POST',
    client: admin,
    body: { title: 'Teste do tempo real', deadline: hoursFromNow(3), assigneeIds: [brunoId] },
  });

  const deadline = Date.now() + 3000;
  const sseTimer = setTimeout(() => ac.abort(), 3000);
  try {
    while (Date.now() < deadline && !buffer.includes('event: update')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  } catch {
    /* timeout do SSE */
  } finally {
    clearTimeout(sseTimer);
  }

  check('evento update recebido', buffer.includes('event: update'));
  await sseTask;
  ac.abort();

  console.log('\nSessão e senhas');
  const wrongLogin = await request('/api/auth/login', {
    method: 'POST',
    body: { username: 'bruno', password: 'errada' },
  });
  expectStatus('senha errada', wrongLogin, 401);

  const logout = await request('/api/auth/logout', { method: 'POST', client: admin, body: {} });
  expectStatus('logout', logout, 200);

  const afterLogout = await request('/api/state', { client: admin });
  expectStatus('estado após logout', afterLogout, 401);

  const secondAdmin = await request('/api/contas/admin', {
    method: 'POST',
    client: bruno,
    body: { name: 'Bruno Admin', username: 'bruno-admin', password: 'segredo5' },
  });
  expectStatus('comum não cria admin', secondAdmin, 403);

  console.log(`\n${'─'.repeat(46)}`);
  console.log(`  ${passed} passaram, ${failed} falharam`);
  console.log(`${'─'.repeat(46)}\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('\nFalha inesperada no teste:', error);
  process.exit(1);
});
