# Casa em Dia

[![CI](https://github.com/caiquewxz/casa-em-dia/actions/workflows/ci.yml/badge.svg)](https://github.com/caiquewxz/casa-em-dia/actions/workflows/ci.yml)

Painel web para organizar as tarefas da casa: cada tarefa tem um **horário limite**, um ou mais **responsáveis** e uma **contagem regressiva em tempo real**. Quem foi designado marca a própria parte como concluída — e o painel registra se foi **no prazo** ou **com atraso**.

Também dá para criar **tarefas fixas**, que repetem todos os dias no mesmo horário, com dias de exclusão e progresso reiniciado à meia-noite.

Feito em Node.js com **web-push**, sem build. Os dados ficam em um único arquivo JSON.

Agora o administrador e o usuário comum têm **painéis separados, em endereços separados**, e os cadastros ficam em **páginas reservadas que não aparecem em lugar nenhum do site**.

- **Código:** https://github.com/caiquewxz/casa-em-dia
- **Site ao vivo:** https://casaemdia.alwaysdata.net
- **Hospedagem:** Alwaysdata Free (1 GB, Node.js, disco persistente, sem cartão). Veja [Hospedagem](#hospedagem).

---

## Como rodar

Requisito: **Node.js 18 ou superior** (testado no Node 24).

```bash
cd casa-em-dia
npm install
node server.js
```

No Windows também dá para dar dois cliques em `iniciar.cmd` (ele instala as dependências na primeira vez).

Depois abra:

- **Neste computador:** http://localhost:3000
- **Na rede local (celular, tablet, outro PC):** use o endereço `http://SEU-IP:3000` que o servidor mostra no terminal.

> As notificações push exigem **HTTPS** (ou `localhost`). Para usá-las no celular fora do computador, publique o site em HTTPS — a seção de [Hospedagem](#hospedagem) já entrega isso pronto.

Para usar outra porta:

```bash
# Windows (PowerShell)
$env:PORT=3001; node server.js

# Linux / macOS
PORT=3001 node server.js
```

---

## Hospedagem

### Grátis, sem depender do seu PC

Este projeto precisa de um processo Node e de um disco para o `db.json`. Para rodar de graça sem manter um computador ligado:

#### Alwaysdata Free (recomendado)

Este projeto está publicado em **https://casaemdia.alwaysdata.net** usando o plano gratuito: **1 GB de SSD**, 256 MB de RAM, Node.js, SSH e disco persistente, sem cartão.

1. Crie a conta em https://www.alwaysdata.com/en/register/?p=2012.
2. No painel, vá em **Web > Sites > Add a site** e escolha **Node.js**.
3. No campo de comando, use (trocando `LOGIN` pelo seu login):

   ```bash
   node /home/LOGIN/casa-em-dia/server.js
   ```

4. Em **Environment**, adicione:

   ```text
   COOKIE_SECURE=1
   DATA_DIR=/home/LOGIN/casa-em-dia/data
   APP_TZ=America/Sao_Paulo
   ```

5. Conecte por SSH, clone o repositório e instale as dependências:

   ```bash
   ssh LOGIN@ssh-LOGIN.alwaysdata.net
   git clone https://github.com/caiquewxz/casa-em-dia.git
   cd casa-em-dia
   npm install --omit=dev
   ```

6. Reinicie o site no painel. Ele fica em `https://LOGIN.alwaysdata.net`.

O `HOST`/`IP` e o `PORT` são fornecidos pela Alwaysdata; o app já usa essas variáveis.

#### Serv00

Plano gratuito com **3 GB**, Node.js, SSH e bancos, sem cartão: https://www.serv00.com/. É uma opção com mais espaço, mas a configuração de Node no Serv00 usa `public_nodejs`/Passenger e é um pouco mais trabalhosa.

#### Oracle Cloud Always Free

VPS gratuita 24/7 (até 4 núcleos ARM e 24 GB de RAM, com 200 GB de disco). Exige cartão apenas para verificação. É a melhor opção se você quiser um servidor completo com Docker e volume persistente.

#### Render / Koyeb

Os planos gratuitos são fáceis de ligar ao GitHub, mas **não têm disco persistente** (e o Koyeb pede cartão). Contas e tarefas podem sumir quando o serviço reiniciar. Use somente para demonstração ou com um banco externo.

### Docker (VPS, Oracle, etc.)

O projeto tem `Dockerfile` e `compose.yaml`. Em um servidor com Docker:

```bash
docker compose up -d --build
```

O site fica em `http://IP-DO-SERVIDOR:3000`. Os dados ficam no volume `casa-em-dia-data`, montado em `/data`; recriar o contêiner não apaga contas nem tarefas.

Para HTTPS, coloque um proxy reverso (Caddy ou Nginx) na frente e suba com `COOKIE_SECURE=1`:

```bash
COOKIE_SECURE=1 docker compose up -d --build
```

Backup do banco e das chaves de notificação:

```bash
docker compose exec casa-em-dia cat /data/db.json > backup-casa-em-dia.json
docker compose exec casa-em-dia cat /data/vapid.json > backup-vapid.json
```

### Render, Railway, Fly.io ou outra plataforma

Use o `Dockerfile` do repositório e **monte um volume persistente em `/data`**. Configure:

| Variável | Valor |
| --- | --- |
| `PORT` | `3000` (ou a porta que a plataforma exigir) |
| `HOST` | `0.0.0.0` |
| `DATA_DIR` | `/data` |
| `COOKIE_SECURE` | `1` quando o acesso for HTTPS |
| `APP_TZ` | fuso da casa; padrão `America/Sao_Paulo` |
| `VAPID_SUBJECT` | opcional; contato VAPID (padrão: URL do repositório) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | opcionais; se omitidas, são geradas em `data/vapid.json` |

O health check é `GET /healthz`.

> Em planos gratuitos sem disco persistente, contas e tarefas são perdidas quando o serviço reinicia ou é republicado. Para uso de verdade, use um volume/disco.

### CI

O GitHub Actions instala as dependências, roda as regras de recorrência, os testes de notificações e o teste completo de API/páginas a cada push (`.github/workflows/ci.yml`).

---

## Páginas

| Endereço | Para quê | Quem entra |
| --- | --- | --- |
| `/` | Login | Qualquer pessoa com conta |
| `/admin/` | Painel do administrador | Só administradores |
| `/usuario/` | Painel do usuário comum | Só usuários comuns |
| `/criar-admin/` | **Página reservada** de cadastro de administrador | Primeiro acesso, ou administrador logado |
| `/criar-usuario/` | **Página reservada** de cadastro de usuário comum | Só administrador logado |

O login redireciona automaticamente: administrador vai para `/admin/`, usuário comum vai para `/usuario/`. Se um usuário comum tentar abrir `/admin/`, volta para o próprio painel; se um administrador abrir `/usuario/`, volta para o painel de administração.

### Páginas reservadas

`/criar-admin/` e `/criar-usuario/` **não têm link, botão ou menção dentro do site**. Elas foram feitas para serem acessadas digitando o endereço (ou por um favorito seu). Para quem não tem permissão, o servidor responde **404 — Página não encontrada**, como se elas não existissem.

Como funcionam:

- **`/criar-admin/`** — no primeiro acesso, quando ainda não existe nenhuma conta, ela cria o **primeiro administrador** e já entra no painel. Depois que a primeira conta existe, ela só abre para quem já está logado como administrador. Use-a para criar outra conta de administrador.
- **`/criar-usuario/`** — só abre para administrador logado. Cria uma conta de **usuário comum**, que entrará no painel `/usuario/` e verá apenas as tarefas designadas a ela.

> Guarde esses dois endereços. **Não compartilhe com os usuários comuns** e não crie links para eles no site. O sigilo da página é uma camada extra; a proteção real é a sessão de administrador exigida pelo servidor.

### Primeiro acesso

1. Suba o servidor.
2. Abra **`/criar-admin/`** (digite o endereço; ele não é mostrado no site).
3. Crie a conta de administrador. Você já entra no painel `/admin/`.
4. Ainda como administrador, abra **`/criar-usuario/`** e crie as contas das pessoas da casa.
5. Cada pessoa entra em `/` com o usuário e a senha criados e cai no painel `/usuario/`.

Se você já usava a versão anterior, os usuários e tarefas existentes continuam valendo. Basta entrar normalmente; as páginas reservadas passam a exigir a sessão de administrador.

---

## Como funciona

### Painéis separados

**Painel do administrador (`/admin/`)** — uma central de controle com menu lateral:

- Cria, edita e exclui tarefas; define o horário limite; designa uma ou várias pessoas.
- Vê todas as tarefas, com filtros por pendentes, atrasadas e concluídas, além de busca por tarefa ou pessoa.
- Aba **Equipe**: vê o ritmo de cada pessoa, edita nome, redefine senha e troca o papel (comum ↔ administrador).
- Pode reabrir a conclusão de qualquer pessoa.
- **Não tem botão de criar conta dentro do painel** — cadastros são feitos nas páginas reservadas.

**Painel do usuário comum (`/usuario/`)** — uma lista simples, pensada para o celular:

- Vê somente as tarefas designadas a ele.
- Acompanha o prazo em tempo real, com contagem regressiva.
- Conclui a própria parte ou desfaz a conclusão.
- Não tem acesso a equipe, criação de tarefas ou painel de administração.

### Papéis

| Papel | O que pode fazer |
| --- | --- |
| **Administrador** | Cria, edita e exclui tarefas; define o horário limite; designa uma ou várias pessoas; gerencia a equipe (nome, senha e papel); vê todas as tarefas e o status de cada responsável. |
| **Usuário comum** | Vê somente as tarefas designadas a ele, marca a própria parte como concluída (ou desfaz) e acompanha o prazo. |

O papel aparece no topo do painel (**Administrador** ou **Usuário comum**) e na aba **Equipe**.

A casa sempre precisa de pelo menos um administrador: o servidor recusa rebaixar ou remover o último admin, e ninguém pode excluir a própria conta.

### Prazos em tempo real

- O prazo é uma data/hora limite escolhida pelo administrador no formulário da tarefa.
- Cada cartão mostra **“faltam 2h 14m”**, atualizando a cada segundo. O relógio do topo também corre.
- A cor muda conforme aperta: verde (tranquilo), âmbar (menos de 2h), laranja pulsando (menos de 30min) e vermelho (atrasada).
- Ao concluir, o horário exato fica gravado. O cartão mostra **“Concluída às 18:42 · no prazo”** ou **“com atraso”**, comparando a hora da conclusão com o prazo.
- Se o prazo passar sem conclusão, a tarefa fica **Atrasada** e o botão vira **“Concluir fora do prazo”** — a conclusão ainda é registrada, mas marcada como atrasada (nada é escondido).
- O administrador pode corrigir o prazo ou **reabrir** a conclusão de qualquer pessoa.

### Tempo real entre dispositivos

Os dois painéis usam **Server-Sent Events (SSE)**: quando alguém cria, conclui ou reabre uma tarefa, os outros navegadores abertos recebem a atualização na hora. O servidor também envia a hora oficial em cada resposta, então a contagem regressiva não depende do relógio do celular estar certo.

### Notificações push

Cada painel tem um botão **Notificações** no topo. Ao ativar, o navegador pede permissão e o dispositivo passa a receber avisos mesmo com a aba fechada:

- **Tarefa nova:** quem foi designado recebe o título e o prazo.
- **Tarefa concluída:** o criador e os administradores recebem quem concluiu, o título e o horário. Se passou do prazo, o aviso vem marcado como **atrasada**.
- **Lembrete:** quem ainda tem a tarefa em aberto recebe avisos **3 horas, 1 hora, 30 minutos e 5 minutos** antes do prazo.
- **Não concluída:** quando o dia vira à **0h**, quem não concluiu e os administradores recebem o aviso com a tarefa e o prazo que passou.

Funciona em **Android**, **iPhone/iPad** (iOS 16.4 ou superior) e **navegadores de PC** compatíveis com Web Push (Chrome, Edge, Firefox e Safari modernos). O serviço precisa estar em **HTTPS** — no Alwaysdata isso já está configurado.

**No iPhone/iPad**, o iOS só libera push para sites instalados na Tela de Início:

1. Abra o site no **Safari**.
2. Toque em **Compartilhar > Adicionar à Tela de Início**.
3. Abra o **Casa em Dia** pelo ícone criado (não pela aba do Safari).
4. Entre e toque em **Notificações**.

Cada pessoa pode ativar em vários dispositivos. A permissão é por navegador/dispositivo; ao sair da conta naquele dispositivo, a inscrição é removida. O servidor verifica lembretes a cada 30 segundos; se ele estiver desligado na hora exata, o aviso pode não sair. As notificações são push do navegador — não são e-mail, SMS ou WhatsApp.

As chaves VAPID são geradas automaticamente em `data/vapid.json` no primeiro uso. Faça backup desse arquivo junto com o `db.json`: se ele for perdido, os dispositivos precisam ativar as notificações novamente.

### Designação para várias pessoas

Uma tarefa pode ter **vários responsáveis**. Cada um tem seu próprio registro de conclusão e seu próprio status (pendente, no prazo, com atraso). O cartão mostra uma etiqueta por pessoa. A tarefa só aparece como concluída quando todas as partes estiverem concluídas.

### Tarefas fixas (todos os dias)

No formulário da tarefa, marque **“Tarefa fixa”**. Em vez de uma data/hora única, você escolhe:

- **Horário limite de cada dia** (por exemplo, 20:00), no fuso da casa (`APP_TZ`, padrão `America/Sao_Paulo`).
- **Dias da semana em que ela não acontece** (por exemplo, domingo).
- **Datas específicas sem a tarefa** (feriado, viagem, um dia fora de casa).

Regras:

- Se o horário de hoje ainda não passou, a tarefa já vale hoje. Se já passou, ela começa amanhã. Se hoje for um dia excluído, começa no próximo dia ativo.
- **À meia-noite o progresso zera.** A ocorrência do dia seguinte nasce em aberto, mesmo que a de ontem tenha sido concluída.
- A ocorrência anterior continua registrada no cartão: **“Última: concluída”**, **“Última: atrasada”** ou **“Última: não concluída”**.
- **Concluída até o prazo** → concluída.
- **Concluída depois do prazo, mas antes da meia-noite** → **atrasada**.
- **Não concluída até a meia-noite** → **não concluída**; no dia seguinte, a nova ocorrência começa pendente.
- Em um dia excluído, o cartão mostra **“Hoje não”**, com a data da próxima ocorrência, e não entra nas contagens de pendências.
- Uma tarefa fixa também aceita vários responsáveis: cada pessoa tem seu próprio status diário.

As tarefas únicas continuam com data/hora marcada. Nelas, se o prazo passar sem conclusão, o status é **Atrasada**, e uma conclusão posterior fica como **Concluída com atraso**.

O fuso usado pelo servidor é **`America/Sao_Paulo` por padrão**, mesmo que a hospedagem esteja em outro país (a Alwaysdata, por exemplo, fica em Paris). Para outra casa/fuso, defina `APP_TZ` (ex.: `APP_TZ=Europe/Lisbon`).

### Aba “Não concluídas”

As ocorrências que fecharam o dia sem conclusão ficam reunidas em uma aba separada:

- **No painel do administrador**, há uma aba **Não concluídas** no menu lateral, com contador próprio.
- **No painel do usuário comum**, há um filtro **Não concluídas** e um cartão de contador separado.
- A lista cobre os **últimos 30 dias** e mostra uma linha por ocorrência: data, tarefa, prazo e quem não concluiu.
- O contador é o número de **ocorrências não concluídas** nesse período.
- **Conclusões atrasadas não entram nessa aba**: elas são “atrasadas”, não “não concluídas”.
- A aba é um histórico; concluir a tarefa hoje não apaga a ocorrência que ficou em aberto ontem.

### Justificativas

Quem tem uma tarefa pendente fora do prazo ou uma ocorrência que fechou o dia sem conclusão pode explicar o motivo:

- **Tarefa única atrasada** (ainda em aberto) ou **concluída com atraso**.
- **Tarefa fixa de hoje** atrasada (em aberto) ou concluída com atraso.
- **Ocorrências passadas não concluídas** dos últimos 30 dias, uma por data.

No painel do usuário, o cartão ou a ocorrência ganha o botão **Justificar atraso** / **Justificar**. A justificativa é um texto de 3 a 500 caracteres, pode ser editada depois e fica visível só para a própria pessoa e para os administradores.

- **Categoria Justificadas:** no painel do usuário, o filtro **Justificadas** e o cartão de contador reúnem tarefas atrasadas justificadas e ocorrências não concluídas justificadas. Uma ocorrência justificada sai de **Não concluídas**.
- **No painel do administrador**, a nova aba **Justificativas** no menu lateral lista todas as justificativas com pessoa, tarefa, data, tipo (**Atrasada**, **Concluída com atraso** ou **Não concluída**) e o texto. O contador próprio mostra quantas existem.
- A aba **Não concluídas** passa a mostrar apenas quem ainda não justificou; quem justificou aparece na aba **Justificativas**.
- Os cartões de tarefa atrasada mostram o selo **Justificada** e o texto; o filtro **Justificadas** do painel administrativo reúne essas tarefas.
- Justificar **não conclui** a tarefa: ela continua atrasada e precisa ser concluída. Cada pessoa justifica a própria parte; uma pessoa não consegue justificar a tarefa de outra.
- Tarefas fixas em folga ou que ainda não começaram não têm ocorrência para justificar.

---

## Dados, backup e senha perdida

- Banco: `data/db.json` (criado automaticamente).
- Chaves de notificação: `data/vapid.json` (criado automaticamente).
- Backup: basta copiar esses dois arquivos com o servidor parado.
- Senhas são guardadas com **scrypt + salt**; nunca em texto puro.
- Sessões duram **14 dias** e ficam em cookie `HttpOnly` + `SameSite=Lax`.
- Para redefinir a senha de alguém sem estar logado, **pare o servidor** (Ctrl+C) e rode:

```bash
node tools/reset-password.js ana nova-senha-forte
```

Depois suba o servidor de novo. O script se recusa a rodar com o servidor ativo, porque o servidor mantém o banco em memória e regravaria a alteração. A redefinição encerra as sessões abertas daquela pessoa.

---

## Estrutura

```
casa-em-dia/
├─ server.js                 # API + páginas + arquivos estáticos + SSE + push
├─ lib/
│  ├─ recurrence.js          # regras das tarefas fixas e da virada do dia
│  └─ notifications.js       # janelas de lembrete e textos de prazo
├─ views/
│  ├─ login.html             # tela de login (sem cadastro)
│  ├─ admin.html             # casca do painel de administração
│  ├─ usuario.html           # casca do painel de usuário comum
│  ├─ criar-admin.html       # página reservada de cadastro de admin
│  └─ criar-usuario.html     # página reservada de cadastro de usuário
├─ public/
│  ├─ login.css
│  ├─ login.js
│  ├─ favicon.svg
│  ├─ push.css               # botão e aviso de notificações
│  ├─ push.js                # ativação/desativação no navegador
│  ├─ justify.css            # justificativas e nova categoria (admin e usuário)
│  ├─ sw.js                  # service worker que mostra as notificações
│  ├─ manifest.webmanifest   # instalação como app (PWA)
│  ├─ icon-192.png
│  ├─ icon-512.png
│  ├─ badge-96.png
│  ├─ admin/
│  │  ├─ admin.css
│  │  └─ admin.js
│  └─ usuario/
│     ├─ usuario.css
│     └─ usuario.js
├─ tools/
│  └─ reset-password.js
├─ test/
│  ├─ smoke.mjs              # teste de fumaça da API e das páginas
│  ├─ notifications.mjs      # janelas de lembrete e textos
│  └─ recurrence.mjs         # regras de recorrência e fechamento do dia
├─ data/
│  ├─ db.json                # criado no primeiro uso
│  └─ vapid.json             # chaves de notificação, criadas no primeiro uso
├─ iniciar.cmd               # atalho para Windows
├─ package.json
└─ package-lock.json
```

Os arquivos HTML dos painéis e das páginas reservadas ficam em `views/`, fora de `public/`. Assim, não dá para buscar `/admin/index.html` ou `/views/admin.html` e furar a verificação de sessão: o servidor entrega o HTML somente pela rota protegida.

---

## API (resumo)

Todas as rotas de escrita exigem o cabeçalho `X-Requested-With: casa-em-dia` e `Content-Type: application/json` (proteção simples contra CSRF).

| Método | Rota | Acesso |
| --- | --- | --- |
| POST | `/api/auth/login` | público |
| POST | `/api/auth/logout` | logado |
| GET | `/healthz` | público (health check) |
| GET | `/api/state` | logado (admin vê tudo; comum vê o que é seu) |
| GET | `/api/events` | logado (SSE) |
| GET | `/api/push/config` | público (chave pública VAPID) |
| GET | `/api/push/status?endpoint=...` | logado |
| POST | `/api/push/subscribe` | logado |
| POST | `/api/push/unsubscribe` | logado |
| POST | `/api/push/test` | logado |
| POST | `/api/contas/admin` | primeiro acesso, se não houver usuários; depois, admin |
| POST | `/api/contas/usuario` | admin |
| POST | `/api/tasks` | admin |
| PATCH | `/api/tasks/:id` | admin |
| DELETE | `/api/tasks/:id` | admin |
| POST | `/api/tasks/:id/assignments/:userId/complete` | dono da tarefa ou admin |
| POST | `/api/tasks/:id/assignments/:userId/reopen` | dono da tarefa ou admin |
| POST | `/api/justifications` | dono da tarefa (a própria justificativa) |
| PATCH | `/api/users/:id` | admin |
| DELETE | `/api/users/:id` | admin |

### Tarefas fixas na API

No `POST /api/tasks` e no `PATCH /api/tasks/:id`, envie:

```json
{
  "title": "Fechar as janelas",
  "description": "Conferir todos os quartos.",
  "assigneeIds": ["id-da-pessoa"],
  "recurring": true,
  "deadlineTime": "20:00",
  "excludedWeekdays": [0],
  "excludedDates": ["2026-12-25"]
}
```

- `deadlineTime`: horário local, no formato `HH:MM`.
- `excludedWeekdays`: dias da semana pulados, onde `0` = domingo, `1` = segunda, …, `6` = sábado.
- `excludedDates`: datas específicas puladas, no formato `YYYY-MM-DD`.
- `recurring: false` (ou omitido) mantém o comportamento de tarefa única e exige `deadline` em ISO.

O `GET /api/state` devolve `serverDay` e `nextResetAt` (a próxima meia-noite local). Cada tarefa fixa traz:

- `occurrence`: `{ state: "active" | "excluded" | "upcoming", date, deadline, nextDate, nextDeadline }`.
- `previousOccurrence`: a última ocorrência antes de hoje, com o status de cada pessoa (`done`, `late` ou `missed`).
- `missedOccurrences`: as ocorrências dos últimos 30 dias que fecharam sem conclusão, com `date`, `deadline` e os `userIds` que não concluíram.
- `recurrence`: horário, dias excluídos, datas excluídas e a data de início.

### Justificativas na API

Envie a justificativa da própria parte em uma tarefa atrasada ou não concluída:

```json
{
  "taskId": "id-da-tarefa",
  "date": "2026-12-17",
  "reason": "Precisei sair mais cedo por causa do trabalho."
}
```

- Em tarefa única, `date` é `"once"`.
- Em tarefa fixa, `date` é a data da ocorrência (`YYYY-MM-DD`), seja a de hoje atrasada ou uma data passada não concluída.
- O mesmo par tarefa/pessoa/data atualiza a justificativa existente em vez de criar outra.

### Notificações na API

`GET /api/push/config` devolve a chave pública VAPID. Depois de obter a inscrição do navegador (`PushSubscription.toJSON()`), envie:

```json
{
  "subscription": {
    "endpoint": "https://...",
    "keys": {
      "p256dh": "...",
      "auth": "..."
    }
  }
}
```

para `POST /api/push/subscribe`. O servidor guarda até 8 dispositivos por pessoa. `POST /api/push/test` envia um aviso de teste para os dispositivos inscritos.

---

## Testes

### Regras de recorrência (sem servidor)

```bash
node test/recurrence.mjs
```

Testa o cálculo de horário, dias excluídos, datas específicas, início depois do prazo, ocorrência anterior e o fechamento do dia: **concluída**, **atrasada** e **não concluída**.

### Notificações (sem servidor)

```bash
node test/notifications.mjs
```

Testa as janelas de lembrete (3h, 1h, 30min e 5min) e a formatação dos prazos.

### API e páginas

Use uma pasta de dados nova; o teste espera o primeiro acesso zerado.

```bash
# terminal 1
PORT=4123 DATA_DIR=./.test-data node server.js

# terminal 2
BASE=http://127.0.0.1:4123 node test/smoke.mjs
```

No PowerShell:

```powershell
$env:PORT=4123; $env:DATA_DIR="./.test-data"; node server.js
# em outro terminal
$env:BASE="http://127.0.0.1:4123"; node test/smoke.mjs
```

O teste cobre:

- login sem menção às páginas reservadas;
- redirecionamentos entre `/`, `/admin/` e `/usuario/`;
- 404 para `/criar-admin/` e `/criar-usuario/` sem permissão;
- criação do primeiro administrador e bloqueio do cadastro depois;
- criação de usuários comuns apenas por administrador;
- isolamento das tarefas por pessoa;
- conclusão no prazo, conclusão alheia bloqueada e reabertura;
- prazo vencido e conclusão com atraso;
- justificativas: tarefa atrasada, tarefa concluída com atraso, bloqueio dentro do prazo, bloqueio para quem não é responsável, edição sem duplicar, texto vazio recusado e visibilidade por pessoa;
- tarefas fixas: criação, prazo diário, conclusão, reabertura, atraso, dia excluído, data específica, tarefa que começa amanhã, recusa de todos os dias excluídos, horário inválido e data inválida;
- histórico de ocorrências não concluídas: dias fechados sem conclusão, exclusão de conclusões atrasadas e janela de 30 dias;
- remoção de pessoa e limpeza das designações;
- proteção do último administrador e da própria conta;
- CSRF e SSE;
- configuração, inscrição, status e remoção de notificações push;
- ausência de referências às páginas reservadas no HTML/JS dos painéis.

---

## Segurança e limites

- Pensado para **uma casa**, rodando na rede local ou hospedado.
- As páginas de cadastro **não são públicas**: respondem 404 para quem não é administrador (exceto `/criar-admin/` enquanto não existe nenhuma conta).
- Crie o primeiro administrador **assim que subir o servidor**. Enquanto não houver nenhuma conta, quem souber o endereço `/criar-admin/` na rede local pode criar o primeiro admin.
- Não há cadastro público nem recuperação de senha por e-mail.
- Se for expor na internet, coloque atrás de **HTTPS** (proxy reverso como Caddy/Nginx) e suba com `COOKIE_SECURE=1`.
- Não há limite de tentativas persistente entre reinícios — o bloqueio é em memória.
- O servidor usa apenas `web-push` como dependência; não usa `express` nem banco externo, para ser fácil de entender, mover e fazer backup.
