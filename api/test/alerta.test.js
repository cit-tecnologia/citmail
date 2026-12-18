// CA2 — alerta de esgotado pelo Telegram. Contrato real (ver
// `.omc/plans/CIT-56.md` e o código já implementado):
// - `./auxiliares.js`: `criarCapturaDeLog()`, `criarFilasTeste(opcoesFila)`
//   (síncrono) → `{ prefixo, conexao, filas, captura, log, criarWorkers,
//   acompanhar, fechar }`; `criarWorkers(opcoesWorkers)` já preenche
//   `conexao`/`filas`/`prefixo`/`log` e usa por padrão um `enviarAlerta` sem
//   Telegram (só loga "alerta sem telegram").
// - `../src/log.js`: `criarLogger({ level, stream })`.
// - `../src/alertas/telegram.js`: `criarEnvioTelegram({ token, chatId, fetch,
//   log })` → `async ({ jobId, job, pedidoId }) => void`; sem token/chatId,
//   só loga `{ jobId, job, pedido }` em "alerta sem telegram" (nunca chama
//   `fetch`). Texto: `Job falhou: job=<jobId> tipo=<job> pedido=<id|->`.
//   Erro de rede: `warn({ erro: err.name }, 'envio ao telegram falhou')`.
//   Status != 2xx: `warn({ status }, 'envio ao telegram falhou')`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as esperar } from 'node:timers/promises';
import { criarCapturaDeLog, criarFilasTeste } from './auxiliares.js';
import { criarLogger } from '../src/log.js';
import { CODIGOS_CAIXA, criarEnvioTelegram, montarTextoAlerta } from '../src/alertas/telegram.js';
import { CODIGOS_ALERTA } from '../src/caixas/vocabulario.js';

const UUID_FICTICIO = '00000000-0000-4000-8000-000000000001';
const TOKEN_FICTICIO = 'TOKEN-FICTICIO';
const CHAT_FICTICIO = 'CHAT-FICTICIO';

async function aguardarCondicao(condicao, { timeoutMs = 6000, intervaloMs = 20 } = {}) {
  const prazo = Date.now() + timeoutMs;
  for (;;) {
    const valor = await condicao();
    if (valor) return valor;
    if (Date.now() >= prazo) throw new Error('aguardarCondicao: tempo esgotado');
    await esperar(intervaloMs);
  }
}

function criarFetchFalso(implementacao) {
  const chamadas = [];
  const fetchFalso = async (url, opcoes) => {
    chamadas.push({ url, opcoes });
    return implementacao(url, opcoes, chamadas.length);
  };
  fetchFalso.chamadas = chamadas;
  return fetchFalso;
}

test('CA2(a): job esgotado gera 1 alerta em "alertas" com data {jobId, job, pedidoId} e 1 POST ao Telegram só com ids', async (t) => {
  const { filas, log, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });

  criarWorkers({
    handlers: { sempreFalha: async () => { throw new Error('falha proposital'); } },
    enviarAlerta,
  });

  const job = await filas.jobs.add('sempreFalha', {
    requestId: 'req-ficticio-ca2a',
    pedidoId: UUID_FICTICIO,
    email: 'fulano@exemplo.invalid',
  });

  await aguardarCondicao(() => fetchFalso.chamadas.length === 1);

  const alertasConcluidos = await filas.alertas.getJobs(['completed']);
  assert.equal(alertasConcluidos.length, 1);
  assert.deepEqual(alertasConcluidos[0].data, { jobId: job.id, job: 'sempreFalha', pedidoId: UUID_FICTICIO });

  const { url, opcoes } = fetchFalso.chamadas[0];
  assert.equal(url, `https://api.telegram.org/bot${TOKEN_FICTICIO}/sendMessage`);
  assert.equal(opcoes.method, 'POST');
  const corpo = JSON.parse(opcoes.body);
  assert.equal(corpo.chat_id, CHAT_FICTICIO);
  assert.match(corpo.text, new RegExp(`job=${job.id}\\b`));
  assert.match(corpo.text, new RegExp(`pedido=${UUID_FICTICIO}\\b`));
  assert.ok(!corpo.text.includes('fulano'), 'o texto não deveria conter o email do payload');
  assert.ok(!JSON.stringify(corpo).includes('fulano'));
});

test('Revisão: pedidoId inválido também é saneado em data do alerta (job_esgotado), não só no texto do Telegram', async (t) => {
  const { filas, log, criarWorkers, fechar } = criarFilasTeste({ tentativas: 1, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });
  criarWorkers({
    handlers: { sempreFalha: async () => { throw new Error('falha proposital'); } },
    enviarAlerta,
  });

  await filas.jobs.add('sempreFalha', { pedidoId: 'abc' });
  await aguardarCondicao(() => fetchFalso.chamadas.length === 1);

  const alertasConcluidos = await filas.alertas.getJobs(['completed']);
  assert.equal(alertasConcluidos.length, 1);
  assert.equal(alertasConcluidos[0].data.pedidoId, '-', 'pedidoId inválido deveria virar "-" já no data, não só no texto');
});

for (const pedidoId of ['abc', undefined, '-'.repeat(36)]) {
  test(`CA2(b): pedidoId inválido (${JSON.stringify(pedidoId)}) aparece como "pedido=-" no texto`, async () => {
    const captura = criarCapturaDeLog();
    const log = criarLogger({ level: 'info', stream: captura.stream });
    const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
    const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });

    await enviarAlerta({ jobId: 'job-ficticio-ca2b', job: 'sempreFalha', pedidoId });

    assert.equal(fetchFalso.chamadas.length, 1);
    const corpo = JSON.parse(fetchFalso.chamadas[0].opcoes.body);
    assert.match(corpo.text, /pedido=-$/);
  });
}

test('CA2(c): falha de rede ou status != 2xx não vaza o token no log e lança ErroTelegram', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });

  const fetchQueRejeita = async () => {
    throw new TypeError('fetch failed', { cause: new Error(`https://api.telegram.org/bot${TOKEN_FICTICIO}/x`) });
  };
  const enviarAlertaRede = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchQueRejeita, log });
  await assert.rejects(enviarAlertaRede({ jobId: 'job-ficticio-ca2c-1', job: 'x', pedidoId: undefined }));

  const fetchQue401 = async () => ({ ok: false, status: 401 });
  const enviarAlerta401 = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchQue401, log });
  await assert.rejects(enviarAlerta401({ jobId: 'job-ficticio-ca2c-2', job: 'x', pedidoId: undefined }));

  assert.ok(!captura.texto().includes(TOKEN_FICTICIO), 'o token não deveria aparecer em nenhuma linha de log');

  const linhas = captura.linhas().filter((l) => l.msg === 'envio ao telegram falhou');
  assert.equal(linhas.length, 2);
  assert.equal(linhas[0].erro, 'TypeError');
  assert.equal(linhas[1].status, 401);
});

test('CA2(d): alerta que esgota não gera outro alerta e loga "alerta falhou"', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

  await filas.alertas.add('job_esgotado', { jobId: 'job-ficticio-ca2d', job: 'sempreFalha', pedidoId: undefined });

  await aguardarCondicao(async () => (await filas.alertas.getJobCounts('failed')).failed === 1);

  // Reconsulta por uma janela curta com teto antes de afirmar: um 2º alerta
  // (bug) pode aparecer com um atraso pequeno depois do 1º virar "failed".
  const prazo = Date.now() + 300;
  let total;
  do {
    const contagens = await filas.alertas.getJobCounts();
    total = Object.values(contagens).reduce((soma, n) => soma + n, 0);
    if (total > 1) break;
    await esperar(20);
  } while (Date.now() < prazo);

  assert.equal(total, 1, 'o alerta esgotado não deveria gerar outro job em "alertas"');
  assert.ok(captura.linhas().some((l) => l.msg === 'alerta falhou'));
});

test('CA2(e): limitador do worker de alertas espera em vez de descartar o excedente', async (t) => {
  const { filas, log, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });
  criarWorkers({ enviarAlerta, opcoesWorker: { limiter: { max: 2, duration: 1000 } } });

  const inicio = Date.now();
  for (let i = 0; i < 3; i++) {
    await filas.alertas.add('job_esgotado', { jobId: `job-ficticio-ca2e-${i}`, job: 'sempreFalha', pedidoId: undefined });
  }

  await aguardarCondicao(() => fetchFalso.chamadas.length === 3, { timeoutMs: 5000 });
  assert.ok(Date.now() - inicio >= 1000, 'o 3º envio deveria sair pelo menos 1000ms depois do 1º');
});

test('CA2(f): worker de alertas usa por padrão o limitador de 20 por minuto', async (t) => {
  const { criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  const workers = criarWorkers();
  assert.deepEqual(workers.alertas.opts.limiter, { max: 20, duration: 60000 });
});

test('CA2(g): job de nome desconhecido (irrecuperável) também gera um alerta', async (t) => {
  const { filas, log, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);

  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });
  criarWorkers({ enviarAlerta });

  await filas.jobs.add('inexistente', {});

  await aguardarCondicao(() => fetchFalso.chamadas.length === 1);
  assert.equal(fetchFalso.chamadas.length, 1);
});

test('CA2(i): erro no worker ou na fila nunca loga a mensagem original (host/porta/segredo), só err.name', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);
  const workers = criarWorkers();

  const chamadasConsoleError = [];
  const consoleErrorOriginal = console.error;
  console.error = (...args) => { chamadasConsoleError.push(args); };
  t.after(() => { console.error = consoleErrorOriginal; });

  workers.jobs.emit('error', new Error('redis://u:SENHA-FICTICIA@127.0.0.1'));
  filas.jobs.emit('error', new Error('redis://u:SENHA-FICTICIA@127.0.0.1'));
  await esperar(50);

  assert.ok(!captura.texto().includes('SENHA-FICTICIA'));
  assert.ok(captura.linhas().some((l) => l.msg === 'erro no worker'));
  assert.ok(captura.linhas().some((l) => l.msg === 'erro na fila'));
  assert.ok(
    !chamadasConsoleError.some((args) => args.some((a) => String(a).includes('SENHA-FICTICIA'))),
    'console.error não deveria ter recebido a mensagem com o segredo',
  );
});

test('CA2(j): o listener de esgotado não deixa rejeição sem tratamento (job sem getState, ou getState que rejeita)', async (t) => {
  const { captura, criarWorkers, fechar } = criarFilasTeste({ tentativas: 3, backoffMs: 300, alertaTentativas: 3, alertaBackoffMs: 20 });
  t.after(fechar);
  const workers = criarWorkers();

  let rejeicaoNaoTratada;
  const aoRejeitar = (erro) => { rejeicaoNaoTratada = erro; };
  process.on('unhandledRejection', aoRejeitar);
  t.after(() => process.off('unhandledRejection', aoRejeitar));

  workers.jobs.emit('failed', 'id-de-job-sem-getstate', new Error('x'), 'active');
  await esperar(50);
  assert.equal(rejeicaoNaoTratada, undefined, 'job sem getState não deveria gerar rejeição sem tratamento');

  workers.jobs.emit(
    'failed',
    { id: 'job-ficticio-ca2j', getState: async () => { throw new Error('redis indisponível'); } },
    new Error('x'),
    'active',
  );
  await aguardarCondicao(() => captura.linhas().some((l) => l.msg === 'alerta não enfileirado'));
  assert.equal(rejeicaoNaoTratada, undefined, 'getState que rejeita não deveria gerar rejeição sem tratamento');
});

test('CA5/CA2(h): sem token/chatId, criarEnvioTelegram só loga "alerta sem telegram" (campo "job" não mascarado) e nunca chama fetch', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({ jobId: 'job-ficticio-ca5', job: 'sempreFalha', pedidoId: UUID_FICTICIO });

  assert.equal(fetchFalso.chamadas.length, 0, 'não deveria chamar fetch sem token/chatId');
  const linha = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.ok(linha, 'esperava a linha "alerta sem telegram"');
  assert.equal(linha.jobId, 'job-ficticio-ca5');
  assert.equal(linha.job, 'sempreFalha');
  assert.equal(linha.pedido, UUID_FICTICIO);
});

// CIT-64: alerta do resultado do webhook do Asaas (`tipo: 'webhook'`), com ids validados.
const UUID_PEDIDO_WEBHOOK = '00000000-0000-4000-8000-0000000000aa';

test('CA10: montarTextoAlerta do webhook leva só o código e os ids validados', () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'webhook', codigo: 'valor_divergente', brutoId: UUID_FICTICIO, pedidoId: UUID_PEDIDO_WEBHOOK }),
    `Webhook do Asaas: codigo=valor_divergente bruto=${UUID_FICTICIO} pedido=${UUID_PEDIDO_WEBHOOK}`
  );
});

for (const codigo of ['Com Espaco', 'valor divergente\nTOKEN', '9comeca_com_numero', 'a'.repeat(49), undefined, 42]) {
  test(`CA10: codigo fora do padrão (${JSON.stringify(codigo)}) vira "-" no texto do webhook`, () => {
    const texto = montarTextoAlerta({ tipo: 'webhook', codigo, brutoId: UUID_FICTICIO, pedidoId: null });
    assert.match(texto, /codigo=- bruto=/);
  });
}

for (const [campo, valor] of [['brutoId', 'nao-e-uuid'], ['brutoId', undefined], ['pedidoId', 'nao-e-uuid'], ['pedidoId', null]]) {
  test(`CA10: ${campo} ${JSON.stringify(valor)} vira "-" no texto do webhook`, () => {
    const dados = { tipo: 'webhook', codigo: 'pedido_retido_estorno', brutoId: UUID_FICTICIO, pedidoId: UUID_PEDIDO_WEBHOOK, [campo]: valor };
    const texto = montarTextoAlerta(dados);
    const rotulo = campo === 'brutoId' ? 'bruto' : 'pedido';
    assert.ok(texto.includes(`${rotulo}=-`), texto);
  });
}

test('CA10: o formato de job esgotado segue igual ao anterior', () => {
  assert.equal(
    montarTextoAlerta({ jobId: 'job-1', job: 'asaas_webhook', pedidoId: UUID_FICTICIO }),
    `Job falhou: job=job-1 tipo=asaas_webhook pedido=${UUID_FICTICIO}`
  );
});

test('CA10: enviarAlerta com payload de webhook faz um POST ao Telegram só com o texto do webhook', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log });

  await enviarAlerta({ tipo: 'webhook', codigo: 'pedido_retido_estorno', brutoId: UUID_FICTICIO, pedidoId: UUID_PEDIDO_WEBHOOK });

  assert.equal(fetchFalso.chamadas.length, 1);
  const corpo = JSON.parse(fetchFalso.chamadas[0].opcoes.body);
  assert.equal(corpo.chat_id, CHAT_FICTICIO);
  assert.equal(corpo.text, `Webhook do Asaas: codigo=pedido_retido_estorno bruto=${UUID_FICTICIO} pedido=${UUID_PEDIDO_WEBHOOK}`);
  assert.ok(!captura.texto().includes(TOKEN_FICTICIO));
});

test('CA10: sem token/chatId, o alerta de webhook só loga os ids validados e nunca chama fetch', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({ tipo: 'webhook', codigo: 'Inválido!', brutoId: UUID_FICTICIO, pedidoId: 'nao-e-uuid' });

  assert.equal(fetchFalso.chamadas.length, 0);
  const linha = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.ok(linha, 'esperava a linha "alerta sem telegram"');
  assert.equal(linha.tipo, 'webhook');
  assert.equal(linha.codigo, '-');
  assert.equal(linha.bruto, UUID_FICTICIO);
  assert.equal(linha.pedido, '-');
});

test('CA10: o alerta de webhook enfileirado na fila alertas chega ao Telegram com o texto do webhook', async (t) => {
  const { filas, log, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1 });
  t.after(fechar);
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  criarWorkers({ enviarAlerta: criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso, log }) });

  await filas.alertas.add('webhook', { tipo: 'webhook', codigo: 'pedido_retido_estorno', brutoId: UUID_FICTICIO, pedidoId: null }, { jobId: 'alerta-wh-teste' });
  await aguardarCondicao(() => fetchFalso.chamadas.length === 1);
  assert.match(JSON.parse(fetchFalso.chamadas[0].opcoes.body).text, /^Webhook do Asaas: codigo=pedido_retido_estorno /);
});

test('CA10: alerta de webhook que esgota loga "alerta falhou" com o brutoId (UUID) e sem jobId', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(fechar);
  criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

  await filas.alertas.add('webhook', { tipo: 'webhook', codigo: 'pedido_retido_estorno', brutoId: UUID_FICTICIO, pedidoId: null }, { jobId: 'alerta-wh-falha' });
  await aguardarCondicao(() => captura.linhas().some((l) => l.msg === 'alerta falhou'));

  const linha = captura.linhas().find((l) => l.msg === 'alerta falhou');
  assert.equal(linha.brutoId, UUID_FICTICIO);
  assert.equal(linha.jobId, undefined);
});

test('CA10: o brutoId que não é UUID vira "-" no log de "alerta falhou"', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(fechar);
  criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

  await filas.alertas.add('webhook', { tipo: 'webhook', codigo: 'pedido_retido_estorno', brutoId: 'texto-livre', pedidoId: null }, { jobId: 'alerta-wh-falha2' });
  await aguardarCondicao(() => captura.linhas().some((l) => l.msg === 'alerta falhou'));
  assert.equal(captura.linhas().find((l) => l.msg === 'alerta falhou').brutoId, '-');
});

test('CA2(d): alerta de job esgotado que falha segue logando o jobId', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(fechar);
  criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

  await filas.alertas.add('job_esgotado', { jobId: 'job-ficticio-log', job: 'x', pedidoId: undefined });
  await aguardarCondicao(() => captura.linhas().some((l) => l.msg === 'alerta falhou'));
  assert.equal(captura.linhas().find((l) => l.msg === 'alerta falhou').jobId, 'job-ficticio-log');
});

// CIT-65, CA9: alerta `email_parado` (e-mail pendente há mais de `EMAIL_PARADO_HORAS`), só com o id do envio.
test('CA9: montarTextoAlerta do e-mail parado leva só o id do envio validado', () => {
  assert.equal(montarTextoAlerta({ tipo: 'email_parado', envioId: UUID_FICTICIO }), `E-mail parado: envio=${UUID_FICTICIO}`);
  assert.equal(montarTextoAlerta({ tipo: 'email_parado', envioId: 'x' }), 'E-mail parado: envio=-');
  assert.equal(montarTextoAlerta({ tipo: 'email_parado', envioId: 'fulano@exemplo.test' }), 'E-mail parado: envio=-');
  assert.equal(montarTextoAlerta({ tipo: 'email_parado' }), 'E-mail parado: envio=-');
});

test('CA9: enviarAlerta com payload de e-mail parado faz um POST ao Telegram só com o texto do e-mail parado', async () => {
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso });
  await enviarAlerta({ tipo: 'email_parado', envioId: UUID_FICTICIO });
  assert.equal(fetchFalso.chamadas.length, 1);
  assert.equal(JSON.parse(fetchFalso.chamadas[0].opcoes.body).text, `E-mail parado: envio=${UUID_FICTICIO}`);
});

test('CA9: sem token/chatId, o alerta de e-mail parado só loga o id validado e nunca chama fetch', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({ tipo: 'email_parado', envioId: 'fulano@exemplo.test' });

  assert.equal(fetchFalso.chamadas.length, 0);
  const linha = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.equal(linha.tipo, 'email_parado');
  assert.equal(linha.envio, '-');
  assert.ok(!captura.texto().includes('fulano@exemplo.test'));
});

test('CA9: alerta de e-mail parado que esgota loga "alerta falhou" com o envioId (UUID) e sem jobId', async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(fechar);
  let falhou;
  const registrado = new Promise((resolver) => { falhou = resolver; });
  const workers = criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });
  workers.alertas.on('failed', () => setImmediate(falhou));

  await filas.alertas.add('email_parado', { tipo: 'email_parado', envioId: UUID_FICTICIO }, { jobId: 'alerta-email-falha' });
  await registrado;
  await workers.alertas.close();
  await workers.jobs.close();

  const linha = captura.linhas().find((l) => l.msg === 'alerta falhou');
  assert.ok(linha, 'esperava a linha "alerta falhou"');
  assert.equal(linha.envioId, UUID_FICTICIO);
  assert.equal(linha.jobId, undefined);
});

// CIT-77, CA2: alerta `dominio` (tarefa de registro ou renovação), só com códigos e ids validados.
test('CA2: montarTextoAlerta de domínio leva o código, a tarefa e o pedido', () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'dominio', codigo: 'tarefa_registro', tarefaId: null, pedidoId: UUID_FICTICIO }),
    `Domínio: codigo=tarefa_registro tarefa=- pedido=${UUID_FICTICIO}`
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'dominio', codigo: 'lembrete_registro', tarefaId: UUID_FICTICIO, pedidoId: UUID_FICTICIO }),
    `Domínio: codigo=lembrete_registro tarefa=${UUID_FICTICIO} pedido=${UUID_FICTICIO}`
  );
});

test('CA2: montarTextoAlerta de domínio troca código fora da lista e id inválido por "-"', () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'dominio', codigo: 'fulano@exemplo.test', tarefaId: 'x', pedidoId: 'ficticio-um.exemplo.test' }),
    'Domínio: codigo=- tarefa=- pedido=-'
  );
});

test('CA2: cada código de domínio permitido passa intacto', () => {
  for (const codigo of ['tarefa_registro', 'tarefa_registro_contas_pendentes', 'lembrete_registro', 'renovacao_paga', 'renovacao_pendente']) {
    assert.equal(montarTextoAlerta({ tipo: 'dominio', codigo, pedidoId: UUID_FICTICIO }), `Domínio: codigo=${codigo} tarefa=- pedido=${UUID_FICTICIO}`);
  }
});

test('CA2: enviarAlerta de domínio faz um POST ao Telegram só com o texto do domínio', async () => {
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: TOKEN_FICTICIO, chatId: CHAT_FICTICIO, fetch: fetchFalso });
  await enviarAlerta({ tipo: 'dominio', codigo: 'renovacao_paga', tarefaId: UUID_FICTICIO, pedidoId: UUID_FICTICIO });
  assert.equal(fetchFalso.chamadas.length, 1);
  assert.equal(JSON.parse(fetchFalso.chamadas[0].opcoes.body).text, `Domínio: codigo=renovacao_paga tarefa=${UUID_FICTICIO} pedido=${UUID_FICTICIO}`);
});

test('CA2: sem token/chatId, o alerta de domínio só loga os campos validados e nunca chama fetch', async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({ tipo: 'dominio', codigo: 'codigo-hostil', tarefaId: 'fulano@exemplo.test', pedidoId: UUID_FICTICIO });

  assert.equal(fetchFalso.chamadas.length, 0);
  const linha = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.equal(linha.tipo, 'dominio');
  assert.equal(linha.codigo, '-');
  assert.equal(linha.tarefa, '-');
  assert.equal(linha.pedido, UUID_FICTICIO);
  assert.ok(!captura.texto().includes('fulano@exemplo.test'));
});

// CIT-88: alerta `cancelamento` (solicitação de cancelamento pelo titular), só com ids, protocolo e data.
const PROTOCOLO_FICTICIO = 'CAN-20261201-7K3M9QX2';
const UUID_CONTA = '00000000-0000-4000-8000-000000000088';

test('CIT-88: montarTextoAlerta do cancelamento é exato; protocolo, data ou ids fora do formato viram -', { tag: '@CIT-88' }, () => {
  assert.equal(
    montarTextoAlerta({
      tipo: 'cancelamento', solicitacaoId: UUID_FICTICIO, contaId: UUID_CONTA, protocolo: PROTOCOLO_FICTICIO, encerraEm: '2026-12-10',
    }),
    `Cancelamento solicitado: protocolo=${PROTOCOLO_FICTICIO} solicitacao=${UUID_FICTICIO} conta=${UUID_CONTA} encerra=2026-12-10`,
  );
  assert.equal(
    montarTextoAlerta({
      tipo: 'cancelamento', solicitacaoId: 'x', contaId: 'fulano@exemplo.test', protocolo: 'CAN-2026-ILOU', encerraEm: '10/12/2026',
    }),
    'Cancelamento solicitado: protocolo=- solicitacao=- conta=- encerra=-',
  );
  assert.equal(montarTextoAlerta({ tipo: 'cancelamento' }), 'Cancelamento solicitado: protocolo=- solicitacao=- conta=- encerra=-');
});

test('CIT-88: sem token/chatId, o alerta de cancelamento só loga os campos validados', { tag: '@CIT-88' }, async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({
    tipo: 'cancelamento', solicitacaoId: UUID_FICTICIO, contaId: UUID_CONTA, protocolo: 'texto livre', encerraEm: '2026-12-10',
  });

  assert.equal(fetchFalso.chamadas.length, 0);
  const { tipo, protocolo, solicitacao, conta, encerra } = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.deepStrictEqual(
    { tipo, protocolo, solicitacao, conta, encerra },
    { tipo: 'cancelamento', protocolo: '-', solicitacao: UUID_FICTICIO, conta: UUID_CONTA, encerra: '2026-12-10' },
  );
  assert.ok(!captura.texto().includes('texto livre'));
});

// CIT-83: alerta `assinatura` (alteração da quantidade de contas pendente ou falha), só com o
// código da lista fechada e ids validados.
const UUID_ASSINATURA = '00000000-0000-4000-8000-000000000083';
const CODIGOS_ASSINATURA = [
  'asaas_indisponivel', 'resposta_invalida', 'banco_apos_asaas', 'cas_apos_asaas', 'marca_falhou',
  'valor_desconhecido', 'assinatura_inativa', 'pendente_antiga',
];

test('CIT-83 CA5: montarTextoAlerta da assinatura é exato; código fora da lista ou id fora do UUID viram -', { tag: '@CIT-83' }, () => {
  for (const codigo of CODIGOS_ASSINATURA) {
    assert.equal(
      montarTextoAlerta({ tipo: 'assinatura', codigo, alteracaoId: UUID_FICTICIO, assinaturaId: UUID_ASSINATURA }),
      `Assinatura: codigo=${codigo} alteracao=${UUID_FICTICIO} assinatura=${UUID_ASSINATURA}`,
    );
  }
  assert.equal(
    montarTextoAlerta({ tipo: 'assinatura', codigo: 'valor_divergente', alteracaoId: 'x', assinaturaId: 'sub_stub_contas' }),
    'Assinatura: codigo=- alteracao=- assinatura=-',
  );
  assert.equal(montarTextoAlerta({ tipo: 'assinatura' }), 'Assinatura: codigo=- alteracao=- assinatura=-');
});

test('CIT-83 CA5: sem token/chatId, o alerta da assinatura só loga os campos validados', { tag: '@CIT-83' }, async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });

  await enviarAlerta({ tipo: 'assinatura', codigo: 'texto livre', alteracaoId: UUID_FICTICIO, assinaturaId: 'sub_stub_contas' });

  assert.equal(fetchFalso.chamadas.length, 0);
  const { tipo, codigo, alteracao, assinatura } = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.deepStrictEqual(
    { tipo, codigo, alteracao, assinatura },
    { tipo: 'assinatura', codigo: '-', alteracao: UUID_FICTICIO, assinatura: '-' },
  );
  assert.ok(!captura.texto().includes('sub_stub_contas'));
});

test('CIT-83: alerta da assinatura que esgota loga "alerta falhou" com o alteracaoId (UUID) e sem jobId', { tag: '@CIT-83' }, async (t) => {
  const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
  t.after(fechar);
  let falhou;
  const registrado = new Promise((resolver) => { falhou = resolver; });
  const workers = criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });
  workers.alertas.on('failed', () => setImmediate(falhou));

  await filas.alertas.add('assinatura', {
    tipo: 'assinatura', codigo: 'asaas_indisponivel', alteracaoId: UUID_FICTICIO, assinaturaId: UUID_ASSINATURA,
  }, { jobId: 'alerta-assinatura-falha' });
  await registrado;
  await workers.alertas.close();
  await workers.jobs.close();

  const linha = captura.linhas().find((l) => l.msg === 'alerta falhou');
  assert.ok(linha, 'esperava a linha "alerta falhou"');
  assert.equal(linha.alteracaoId, UUID_FICTICIO);
  assert.equal(linha.jobId, undefined);
});

// CIT-290: alertas `cancelamento_efetivacao` (efetivação do cancelamento não concluída) e
// `cancelamento_pendencia_financeira` (dívida ou cobrança paga após o encerramento), só com ids, protocolo e código.
const UUID_SOLICITACAO_290 = '00000000-0000-4000-8000-000000000290';
const TAG_290 = { tag: '@CIT-290' };

test('CIT-290: montarTextoAlerta da efetivação é exato; protocolo, ids, código e falhas fora do formato viram -', TAG_290, () => {
  assert.equal(
    montarTextoAlerta({
      tipo: 'cancelamento_efetivacao', codigo: 'http_5xx', solicitacaoId: UUID_SOLICITACAO_290, contaId: UUID_CONTA,
      protocolo: PROTOCOLO_FICTICIO, falhas: 3,
    }),
    `Cancelamento não efetivado: protocolo=${PROTOCOLO_FICTICIO} solicitacao=${UUID_SOLICITACAO_290} conta=${UUID_CONTA} codigo=http_5xx falhas=3`,
  );
  const hostil = montarTextoAlerta({
    tipo: 'cancelamento_efetivacao', codigo: 'Fulano@exemplo.test', solicitacaoId: 'x', contaId: 'fulano@exemplo.test',
    protocolo: 'texto livre', falhas: 'muitas',
  });
  assert.equal(hostil, 'Cancelamento não efetivado: protocolo=- solicitacao=- conta=- codigo=- falhas=-');
  assert.ok(!hostil.includes('exemplo.test'));
});

test('CIT-290: montarTextoAlerta da pendência financeira leva só o código e os ids validados', TAG_290, () => {
  const texto = montarTextoAlerta({
    tipo: 'cancelamento_pendencia_financeira', codigo: 'divida_em_aberto', assinaturaId: UUID_ASSINATURA,
    solicitacaoId: UUID_SOLICITACAO_290, protocolo: PROTOCOLO_FICTICIO,
  });
  assert.match(texto, /divida_em_aberto/);
  assert.ok(texto.includes(UUID_ASSINATURA));
  const hostil = montarTextoAlerta({
    tipo: 'cancelamento_pendencia_financeira', codigo: 'Fulano@exemplo.test', assinaturaId: 'fulano@exemplo.test',
    solicitacaoId: 'x', protocolo: 'texto livre',
  });
  assert.ok(!hostil.includes('exemplo.test'));
  assert.ok(!hostil.includes('texto livre'));
});

test('CIT-290: sem token/chatId, o alerta da efetivação só loga os campos validados', TAG_290, async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const fetchFalso = criarFetchFalso(async () => ({ ok: true, status: 200 }));
  const enviarAlerta = criarEnvioTelegram({ token: undefined, chatId: undefined, fetch: fetchFalso, log });
  await enviarAlerta({
    tipo: 'cancelamento_efetivacao', codigo: 'http_5xx', solicitacaoId: UUID_SOLICITACAO_290, contaId: UUID_CONTA,
    protocolo: 'texto livre', falhas: 3,
  });
  assert.equal(fetchFalso.chamadas.length, 0);
  const linha = captura.linhas().find((l) => l.msg === 'alerta sem telegram');
  assert.equal(linha.tipo, 'cancelamento_efetivacao');
  assert.equal(linha.codigo, 'http_5xx');
  assert.ok(!captura.texto().includes('texto livre'));
});

for (const [tipo, campo, esperado] of [
  ['cancelamento_efetivacao', 'solicitacaoId', 'solicitacaoId'],
  ['cancelamento_pendencia_financeira', 'assinaturaId', 'assinaturaId'],
  ['exclusao_execucao', 'solicitacaoId', 'solicitacaoId'],
  ['exclusao_aprovada', 'solicitacaoId', 'solicitacaoId'],
]) {
  test(`CIT-290: alerta ${tipo} que esgota loga "alerta falhou" com ${esperado} (UUID) e sem jobId`, TAG_290, async (t) => {
    const { filas, captura, criarWorkers, fechar } = criarFilasTeste({ alertaTentativas: 1, alertaBackoffMs: 20 });
    t.after(fechar);
    criarWorkers({ enviarAlerta: async () => { throw new Error('telegram fora do ar'); } });

    await filas.alertas.add(tipo, { tipo, codigo: 'http_5xx', [campo]: UUID_FICTICIO }, { jobId: `alerta-${tipo}-falha` });
    await aguardarCondicao(() => captura.linhas().some((l) => l.msg === 'alerta falhou'));

    const linha = captura.linhas().find((l) => l.msg === 'alerta falhou');
    assert.equal(linha[esperado], UUID_FICTICIO);
    assert.equal(linha.jobId, undefined);
  });
}

test('CIT-291 CA2: o texto do alerta expiracao_fatura_paga traz o código status_desconhecido e só o id local do pedido', { tag: '@CIT-291' }, () => {
  const texto = montarTextoAlerta({
    tipo: 'expiracao_fatura_paga', codigo: 'status_desconhecido', pedidoId: '00000000-0000-4000-8000-000000000001',
  });

  assert.match(texto, /pedido=00000000-0000-4000-8000-000000000001/);
  assert.match(texto, /codigo=status_desconhecido/);
  assert.doesNotMatch(texto, /codigo=-/);
});

test('CIT-68: o texto do alerta de provisionamento traz só o id do pedido e o código do vocabulário', { tag: '@CIT-68' }, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'provisionamento', pedidoId: UUID_FICTICIO, codigo: 'esgotado' }),
    `Provisionamento parado: pedido=${UUID_FICTICIO} codigo=esgotado`,
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'provisionamento', pedidoId: UUID_FICTICIO, codigo: 'sem_licenca' }),
    `Provisionamento parado: pedido=${UUID_FICTICIO} codigo=sem_licenca`,
  );
});

test('CIT-68: código desconhecido e pedidoId inválido no alerta de provisionamento viram "-"', { tag: '@CIT-68' }, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'provisionamento', pedidoId: UUID_FICTICIO, codigo: 'trava_ocupada' }),
    `Provisionamento parado: pedido=${UUID_FICTICIO} codigo=-`,
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'provisionamento', pedidoId: 'fulano@exemplo.test', codigo: 'texto livre da Skymail' }),
    'Provisionamento parado: pedido=- codigo=-',
  );
  assert.equal(montarTextoAlerta({ tipo: 'provisionamento' }), 'Provisionamento parado: pedido=- codigo=-');
});

test('CIT-382 CA5: o texto do alerta da anonimização traz só o protocolo e o código do vocabulário', { tag: '@CIT-382' }, () => {
  const protocolo = 'EXC-20261214-0A1B2C3D';
  for (const codigo of ['bloqueada', 'falha', 'pedido_parado']) {
    assert.equal(
      montarTextoAlerta({ tipo: 'exclusao_execucao', codigo, solicitacaoId: UUID_FICTICIO, protocolo }),
      `Exclusão de dados aprovada e não executada: protocolo=${protocolo} codigo=${codigo}`,
    );
  }
  assert.equal(
    montarTextoAlerta({ tipo: 'exclusao_execucao', codigo: 'fulano@exemplo.test', protocolo: 'texto livre' }),
    'Exclusão de dados aprovada e não executada: protocolo=- codigo=-',
  );
});

test('CIT-95 CA6: montarTextoAlerta do tipo backup devolve o texto exato, sem host, caminho nem banco', () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'backup' }),
    'Backup do banco falhou: unidade=citmail-homolog-backup.service',
  );
});

test('CIT-95 CA6: montarTextoAlerta do tipo backup ignora campos extras (caminho, banco, host)', () => {
  const texto = montarTextoAlerta({
    tipo: 'backup', banco: 'banco_ficticio', caminho: '/var/backups/ficticio', host: 'host-ficticio.exemplo.com.br',
  });
  assert.equal(texto, 'Backup do banco falhou: unidade=citmail-homolog-backup.service');
});

test('CIT-411: montarTextoAlerta do tipo backup leva a unidade de produção quando ela vem da lista', { tag: '@CIT-411' }, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'backup', unidade: 'citmail-backup.service' }),
    'Backup do banco falhou: unidade=citmail-backup.service',
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'backup', unidade: 'citmail-homolog-backup.service' }),
    'Backup do banco falhou: unidade=citmail-homolog-backup.service',
  );
});

for (const unidade of ['outra.service', 'citmail-backup.service; rm -rf /', '/var/backups/citmail', '', null, 42]) {
  test(`CIT-411: montarTextoAlerta do tipo backup troca a unidade ${JSON.stringify(unidade)} fora da lista por "-"`, { tag: '@CIT-411' }, () => {
    assert.equal(montarTextoAlerta({ tipo: 'backup', unidade }), 'Backup do banco falhou: unidade=-');
  });
}

test('CIT-411: sem Telegram, o log do alerta de backup leva só tipo e unidade validada', { tag: '@CIT-411' }, async () => {
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: 'info', stream: captura.stream });
  const enviar = criarEnvioTelegram({ log });
  await enviar({ tipo: 'backup', unidade: 'citmail-backup.service', caminho: '/var/backups/ficticio' });
  await enviar({ tipo: 'backup', unidade: 'texto livre' });
  const linhas = captura.linhas().filter((l) => l.msg === 'alerta sem telegram');
  assert.equal(linhas.length, 2);
  assert.equal(linhas[0].unidade, 'citmail-backup.service');
  assert.equal(linhas[1].unidade, '-');
  assert.ok(!JSON.stringify(linhas).includes('/var/backups'), JSON.stringify(linhas));
});

// CIT-96: alerta de disponibilidade (`tipo: 'disponibilidade'`), direto pelo monitor, sem dado pessoal.
test('CIT-96: montarTextoAlerta de disponibilidade leva alvo, ambiente, estado, código e minutos', { tag: '@CIT-96' }, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'disponibilidade', alvo: 'api', ambiente: 'homologacao', estado: 'fora', codigo: 'rede', minutos: 0 }),
    'Disponibilidade: alvo=api ambiente=homologacao estado=fora codigo=rede minutos=0',
  );
  assert.equal(
    montarTextoAlerta({ tipo: 'disponibilidade', alvo: 'landing', ambiente: 'producao', estado: 'normalizado', codigo: 'http_503', minutos: 17 }),
    'Disponibilidade: alvo=landing ambiente=producao estado=normalizado codigo=http_503 minutos=17',
  );
});

test('CIT-96: disponibilidade simulada ganha o sufixo "(simulado)"', { tag: '@CIT-96' }, () => {
  assert.equal(
    montarTextoAlerta({ tipo: 'disponibilidade', alvo: 'landing', ambiente: 'homologacao', estado: 'fora', codigo: 'http_404', minutos: 0, simulado: true }),
    'Disponibilidade: alvo=landing ambiente=homologacao estado=fora codigo=http_404 minutos=0 (simulado)',
  );
});

test('CIT-96: disponibilidade com simulado falso não ganha sufixo', { tag: '@CIT-96' }, () => {
  const texto = montarTextoAlerta({ tipo: 'disponibilidade', alvo: 'api', ambiente: 'homologacao', estado: 'fora', codigo: 'timeout', minutos: 0, simulado: false });
  assert.ok(!texto.includes('simulado'), texto);
});

for (const [campo, valor] of [
  ['alvo', 'https://api.citmail.com.br/api/health'],
  ['alvo', 'servidor-x'],
  ['ambiente', '10.0.0.5'],
  ['estado', 'caiu'],
  ['codigo', 'http_503 <corpo da resposta>'],
  ['codigo', undefined],
]) {
  test(`CIT-96: ${campo} ${JSON.stringify(valor)} fora da lista vira "-" no texto de disponibilidade`, { tag: '@CIT-96' }, () => {
    const dados = { tipo: 'disponibilidade', alvo: 'api', ambiente: 'homologacao', estado: 'fora', codigo: 'rede', minutos: 0, [campo]: valor };
    const texto = montarTextoAlerta(dados);
    assert.ok(texto.includes(`${campo}=-`), texto);
    if (typeof valor === 'string') assert.ok(!texto.includes(valor), texto);
  });
}

test('CIT-96: campos extras (URL, corpo da resposta, token) nunca entram no texto de disponibilidade', { tag: '@CIT-96' }, () => {
  const texto = montarTextoAlerta({
    tipo: 'disponibilidade', alvo: 'api', ambiente: 'homologacao', estado: 'fora', codigo: 'corpo_invalido', minutos: 3,
    url: 'https://api-homolog.citmail.com.br/api/health', corpo: 'CORPO-DA-RESPOSTA', token: 'TOKEN-FICTICIO',
  });
  assert.equal(texto, 'Disponibilidade: alvo=api ambiente=homologacao estado=fora codigo=corpo_invalido minutos=3');
});

test('CIT-85: contas divergentes: só o id da conta, validado', { tag: '@CIT-85' }, () => {
  assert.equal(montarTextoAlerta({ tipo: 'contas_divergentes', contaId: UUID_FICTICIO, endereco: 'a@b.com' }), `Mais caixas do que contas pagas: conta=${UUID_FICTICIO}`);
  assert.equal(montarTextoAlerta({ tipo: 'contas_divergentes', contaId: 'a@b.com' }), 'Mais caixas do que contas pagas: conta=-');
});

test('CIT-84: os códigos de caixa do alerta são os do vocabulário das caixas', { tag: '@CIT-84' }, () => {
  assert.deepEqual([...CODIGOS_CAIXA], [...CODIGOS_ALERTA]);
});
