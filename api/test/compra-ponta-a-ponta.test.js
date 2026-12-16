// CIT-99, CA4: ensaio local da compra de ponta a ponta. Um pedido feito pela API (`POST /api/pedidos`)
// chega a conta ativada com o worker real, sem CLI e sem mexer no banco depois do webhook.
//
// REAL: PostgreSQL de teste migrado (a API e o worker usam o papel `<banco>_aplicacao`, como em produção),
// Redis de teste, a API (`construirApp`, rotas de pedidos e do webhook), o worker (`src/worker.js` como
// processo filho, com `carregarConfigWorker`, publicador do outbox, enfileiradores, filas BullMQ, trava no Redis,
// adaptador da Skymail e transporte SMTP do nodemailer).
// SIMULADO (stubs HTTP/SMTP em 127.0.0.1): Asaas, Skymail e SMTP. O tempo medido inclui só serviços simulados,
// sem latência de rede nem de terceiros: é piso do tempo de produção, não previsão dele.
//
// Aponta para a cena: os cenários compartilham UMA compra feita no `before` (o ensaio é caro e o que vale é a
// costura); um deles reenvia o webhook e confere que nada se duplica. Os da CIT-472 fazem compras próprias, com
// domínio novo, e dão baixa no registro com a CLI real da equipe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { setTimeout as esperar } from 'node:timers/promises';
import { promisify } from 'node:util';
import { construirApp } from '../src/app.js';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { ASSUNTO_COMPRA_CONFIRMADA } from '../src/email/modelos/compra-confirmada.js';
import { ASSUNTO_PRIMEIRO_ACESSO } from '../src/email/modelos/senha.js';
import { VERSAO_PRIVACIDADE, VERSAO_TERMOS } from '../src/pedidos/aceite.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import {
  criarCapturaDeLog, criarConfigTeste, criarFilasTeste, criarSessoesTeste, decodificarQp, limitadorPermissivo, urlRedisTeste
} from './auxiliares.js';
import { ACCOUNTTYPES, ambienteSkymail, CHAVE_BASE64 } from './skymail-fixtures.js';
import { criarStubAsaas } from './stub-asaas.js';
import { criarStubSkymail } from './stub-skymail.js';
import { criarStubSmtp } from './stub-smtp.js';
import { corpoDoEvento, criarBancoWebhook, semearPagamentoNoStub, TOKEN_WEBHOOK } from './webhook-fixtures.js';

const executarArquivo = promisify(execFile);
const ORIGEM_PAINEL = 'http://localhost:4200';
const SENHA_PAINEL = 'Senha-de-ensaio-123';
const CAMINHO_API = fileURLToPath(new URL('..', import.meta.url));
const CHAVE_ASAAS = 'CHAVE-FICTICIA-ASAAS';
const EMAIL_CONTATO = 'comprador-ensaio@exemplo.test';
const DOMINIO = 'ensaio-ficticio.com.br';
const CAIXA_TITULAR = `contato@${DOMINIO}`;
const CPF_FICTICIO = '52998224725';
const PAGAMENTO_ID = 'pay_ensaio_1';
const PRAZO_ATIVACAO_MS = 60_000;
// Folga de segurança do ensaio (o critério do Taiga é de 5 min, contra serviços reais).
const LIMITE_SEGUNDOS_SIMULADO = 30;

// E-mails que o ensaio deve ver saírem, um de cada, para o contato do pedido.
const EMAILS_ESPERADOS = [
  { modelo: 'compra_confirmada', assunto: ASSUNTO_COMPRA_CONFIRMADA },
  // O painel faz parte da venda aberta (a mesma tag liga venda e painel): o titular recebe o link de senha.
  { modelo: 'senha_primeiro_acesso', assunto: ASSUNTO_PRIMEIRO_ACESSO },
  { modelo: 'conta_ativada', assunto: 'Sua conta CITMail está ativa' }
];

let banco;
let stubAsaas;
let stubSkymail;
let stubSmtp;
let filasAux;
let app;
let ctx;
let worker;
let saidaWorker = '';
let pedidoId;
let corpoWebhook;
let medicao;

function pedidoDeCompra() {
  const compra = {
    ciclo: 'mensal',
    contas: { '5gb': 5, '50gb': 1 },
    addons: {},
    dominio: { tipo: 'existente', nome: DOMINIO }
  };
  const { totais } = calcularOrcamento(compra);
  return {
    chave_idempotencia: 'f3a1c0de-0000-4000-8000-000000000099',
    versao_tabela: VERSAO,
    ...compra,
    cliente: { nome: 'Comprador de Ensaio', email: EMAIL_CONTATO, telefone: '11999990000', documento: CPF_FICTICIO },
    aceite: { termos: true, versao_termos: VERSAO_TERMOS, versao_privacidade: VERSAO_PRIVACIDADE },
    total_exibido_centavos: totais.recorrente_ciclo_centavos + totais.avulso_centavos
  };
}

async function aguardarCondicao(condicao, { timeoutMs, intervaloMs = 25, descricao }) {
  const prazo = Date.now() + timeoutMs;
  for (;;) {
    const valor = await condicao();
    if (valor) return valor;
    if (Date.now() >= prazo) throw new Error(`tempo esgotado: ${descricao}\n--- saída do worker ---\n${saidaWorker.slice(-3000)}`);
    await esperar(intervaloMs);
  }
}

function subirWorker(env) {
  const filho = spawn(process.execPath, ['--import', './test/sem-rede.js', 'src/worker.js'], {
    cwd: CAMINHO_API,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const coletar = (pedaco) => { saidaWorker += pedaco.toString('utf8'); };
  filho.stdout.on('data', coletar);
  filho.stderr.on('data', coletar);
  return filho;
}

async function pararWorker() {
  if (!worker || worker.exitCode !== null) return;
  const saiu = new Promise((resolver) => worker.once('exit', resolver));
  worker.kill('SIGTERM');
  const timeout = setTimeout(() => worker.kill('SIGKILL'), 10_000);
  await saiu;
  clearTimeout(timeout);
}

const contar = async (sql, parametros = []) => (await banco.admin.query(sql, parametros)).rows[0].n;
const estadoDoPedido = async () => (await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [pedidoId])).rows[0].estado;

before(async () => {
  banco = await criarBancoWebhook();
  stubAsaas = await criarStubAsaas();
  stubSkymail = await criarStubSkymail({ chavePrivada: CHAVE_BASE64 });
  stubSmtp = await criarStubSmtp();
  filasAux = criarFilasTeste();
  for (const produto of Object.values(ACCOUNTTYPES)) stubSkymail.semearLicenca({ productId: produto, amount: 10, count: 0 });

  // API: papel da aplicação, Asaas simulado, webhook com token.
  const asaas = criarClienteAsaas({ baseUrl: stubAsaas.baseUrl, apiKey: CHAVE_ASAAS, timeoutMs: 2000 });
  ctx = criarSessoesTeste();
  await ctx.pronta();
  app = construirApp(
    criarConfigTeste({
      databaseUrl: banco.url, asaasWebhookToken: TOKEN_WEBHOOK, asaasTimeoutMs: 2000,
      corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL]
    }),
    {
      pool: banco.app,
      logStream: criarCapturaDeLog().stream,
      asaas,
      pedidos: { limitador: limitadorPermissivo },
      painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava }
    }
  );

  // Worker real: configuração como a de produção (flags do go-live), só com os endereços dos stubs.
  worker = subirWorker({
    ...ambienteSkymail(stubSkymail.baseUrl, { FILA_BACKOFF_MS: '30000' }),
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    DATABASE_URL: banco.url,
    PGOPTIONS: `-c role=${banco.nomeBanco}_aplicacao`,
    REDIS_URL: urlRedisTeste(),
    FILA_PREFIXO: filasAux.prefixo,
    OUTBOX_INTERVALO_MS: '2000',
    PAINEL_HABILITADO: 'true',
    PAINEL_URL_BASE: 'https://painel.exemplo.test/',
    ASAAS_API_KEY: CHAVE_ASAAS,
    ASAAS_BASE_URL: stubAsaas.baseUrl,
    WEBHOOK_ASAAS_HABILITADO: 'true',
    EMAIL_TRANSPORTE: 'smtp',
    SMTP_HOST: stubSmtp.host,
    SMTP_PORTA: String(stubSmtp.porta),
    SMTP_USUARIO: 'usuario-ficticio',
    SMTP_SENHA: 'SenhaSmtpFicticia-123'
  });
  await aguardarCondicao(
    () => saidaWorker.includes('"worker iniciado"') || (worker.exitCode !== null && 'saiu'),
    { timeoutMs: 20_000, descricao: 'worker iniciar' }
  );
  assert.equal(worker.exitCode, null, `o worker saiu ao subir:\n${saidaWorker}`);

  // 1. Pedido pela API.
  stubAsaas.definir('GET /subscriptions/{id}/payments', { corpo: { data: [{ invoiceUrl: 'https://stub.test/f/ensaio' }] } });
  const resposta = await app.inject({ method: 'POST', url: '/api/pedidos', payload: pedidoDeCompra() });
  assert.equal(resposta.statusCode, 201, resposta.body);
  pedidoId = resposta.json().pedidoId;
  assert.equal(await estadoDoPedido(), 'aguardando_pagamento');

  // 2. Pagamento confirmado: o Asaas (stub) tem a cobrança e entrega o webhook.
  const assinatura = (await banco.admin.query(
    "SELECT asaas_assinatura_id, valor_centavos FROM assinatura WHERE pedido_id = $1 AND tipo = 'contas'", [pedidoId]
  )).rows[0];
  semearPagamentoNoStub(stubAsaas, {
    id: PAGAMENTO_ID,
    subscription: assinatura.asaas_assinatura_id,
    value: assinatura.valor_centavos / 100,
    externalReference: `pedido:${pedidoId}:contas`
  });
  corpoWebhook = corpoDoEvento({}, {
    id: PAGAMENTO_ID, subscription: assinatura.asaas_assinatura_id, value: assinatura.valor_centavos / 100
  });
  const inicio = performance.now();
  const webhook = await enviarWebhook(corpoWebhook);
  assert.equal(webhook.statusCode, 200, webhook.body);

  // 3. Só espera: o worker faz o resto (sem CLI, sem mexer no banco).
  await aguardarCondicao(async () => (await estadoDoPedido()) === 'ativo', {
    timeoutMs: PRAZO_ATIVACAO_MS, intervaloMs: 25, descricao: 'pedido ativo'
  });
  medicao = { segundos: (performance.now() - inicio) / 1000 };
  await Promise.race([
    stubSmtp.aguardarMensagens(EMAILS_ESPERADOS.length),
    esperar(20_000)
  ]);
});

after(async () => {
  await pararWorker();
  await app?.close();
  await ctx?.fechar();
  await filasAux?.fechar();
  await stubSmtp?.fechar();
  await stubSkymail?.fechar();
  await stubAsaas?.fechar();
  await banco?.fechar();
});

function enviarWebhook(corpo) {
  return app.inject({ method: 'POST', url: '/api/asaas/webhook', payload: corpo, headers: { 'asaas-access-token': TOKEN_WEBHOOK } });
}

test('CIT-99 CA4: o pedido pago pelo webhook chega a ativo sem intervenção, com evento de conta ativada', async () => {
  assert.equal(await estadoDoPedido(), 'ativo');
  assert.equal(await contar("SELECT count(*)::int AS n FROM evento WHERE nome = 'conta_ativada' AND agregado_id = $1", [pedidoId]), 1);
  assert.equal(await contar("SELECT count(*)::int AS n FROM evento WHERE nome = 'pedido_pago' AND agregado_id = $1", [pedidoId]), 1);
});

test('CIT-99 CA4: o provisionamento cria o domínio e uma caixa do titular na Skymail', async () => {
  assert.equal(stubSkymail.chamadasDe('POST /domain').length, 1);
  assert.equal(stubSkymail.chamadasDe('POST /mailbox').length, 1);
  assert.deepEqual(stubSkymail.caixa(CAIXA_TITULAR)?.accounttype, ACCOUNTTYPES['50gb']);
});

test('CIT-99 CA4: a conta do titular existe uma vez, ligada ao cliente do pedido', async () => {
  assert.equal(await contar(
    'SELECT count(*)::int AS n FROM conta_titular c JOIN pedido p ON p.cliente_id = c.cliente_id WHERE p.id = $1', [pedidoId]
  ), 1);
});

test('CIT-99 CA4: saem exatamente os e-mails esperados, um de cada, para o contato do pedido', async () => {
  const enviados = stubSmtp.mensagens.map((mensagem) => ({
    para: mensagem.rcptTo,
    assunto: decodificarQp(mensagem.data).assunto
  }));
  assert.deepEqual(
    enviados.map((e) => e.assunto).sort(),
    EMAILS_ESPERADOS.map((e) => e.assunto).sort()
  );
  for (const { para } of enviados) assert.deepEqual(para, [EMAIL_CONTATO]);
  const linhas = (await banco.admin.query(
    'SELECT modelo, estado FROM email_envio ORDER BY modelo'
  )).rows;
  assert.deepEqual(linhas, EMAILS_ESPERADOS.map((e) => ({ modelo: e.modelo, estado: 'enviado' })).sort((a, b) => a.modelo.localeCompare(b.modelo)));
});

test('CIT-99 CA4: o tempo entre o webhook e a conta ativada fica registrado e dentro da folga do ensaio', (t) => {
  const segundos = Number(medicao.segundos.toFixed(2));
  t.diagnostic(`pagamento -> conta ativada: ${segundos} s (serviços simulados; intervalo do outbox 2 s)`);
  console.log(`[CIT-99] pagamento -> conta ativada: ${segundos} s (Asaas, Skymail e SMTP simulados)`);
  assert.ok(segundos < LIMITE_SEGUNDOS_SIMULADO, `levou ${segundos} s`);
});

test('CIT-99 CA4: o mesmo webhook entregue de novo não duplica conta, cobrança, caixa nem e-mail', async () => {
  const antes = {
    contas: await contar('SELECT count(*)::int AS n FROM conta_titular'),
    assinaturas: await contar('SELECT count(*)::int AS n FROM assinatura'),
    eventos: await contar('SELECT count(*)::int AS n FROM evento'),
    emails: await contar('SELECT count(*)::int AS n FROM email_envio'),
    brutos: await contar('SELECT count(*)::int AS n FROM asaas_webhook_evento'),
    smtp: stubSmtp.mensagens.length,
    cobrancasAsaas: stubAsaas.chamadasDe('POST /subscriptions').length,
    clientesAsaas: stubAsaas.chamadasDe('POST /customers').length,
    caixas: stubSkymail.chamadasDe('POST /mailbox').length,
    dominios: stubSkymail.chamadasDe('POST /domain').length
  };

  // Mesma entrega (mesmo id de evento), como na retentativa do Asaas.
  const repetido = await enviarWebhook(corpoWebhook);
  assert.equal(repetido.statusCode, 200);
  // Mesma cobrança paga, anunciada com outro id de evento: o ciclo do worker precisa processá-la e descartá-la.
  const outroEvento = await enviarWebhook({ ...corpoWebhook, id: `${corpoWebhook.id}_reenvio` });
  assert.equal(outroEvento.statusCode, 200);
  await aguardarCondicao(
    async () => (await contar("SELECT count(*)::int AS n FROM asaas_webhook_evento WHERE situacao = 'pendente'")) === 0,
    { timeoutMs: 20_000, descricao: 'bruto reenviado processado' }
  );
  // Dois ciclos do outbox depois: o que fosse duplicar já teria duplicado.
  await esperar(5000);

  assert.equal(await estadoDoPedido(), 'ativo');
  assert.equal(await contar('SELECT count(*)::int AS n FROM conta_titular'), antes.contas);
  assert.equal(await contar('SELECT count(*)::int AS n FROM assinatura'), antes.assinaturas);
  assert.equal(await contar('SELECT count(*)::int AS n FROM evento'), antes.eventos);
  assert.equal(await contar('SELECT count(*)::int AS n FROM email_envio'), antes.emails);
  assert.equal(await contar('SELECT count(*)::int AS n FROM asaas_webhook_evento'), antes.brutos + 1);
  assert.equal(stubSmtp.mensagens.length, antes.smtp);
  assert.equal(stubAsaas.chamadasDe('POST /subscriptions').length, antes.cobrancasAsaas);
  assert.equal(stubAsaas.chamadasDe('POST /customers').length, antes.clientesAsaas);
  assert.equal(stubSkymail.chamadasDe('POST /mailbox').length, antes.caixas);
  assert.equal(stubSkymail.chamadasDe('POST /domain').length, antes.dominios);
});

test('CIT-99 CA4: o link do e-mail de primeiro acesso valida e define a senha, e a conta do titular fica ativa', async () => {
  const mensagem = stubSmtp.mensagens.find((m) => decodificarQp(m.data).assunto === ASSUNTO_PRIMEIRO_ACESSO);
  assert.ok(mensagem, 'o e-mail de primeiro acesso saiu');
  const token = /#t=([A-Za-z0-9_-]+)/.exec(decodificarQp(mensagem.data).texto)?.[1];
  assert.ok(token, 'o e-mail traz o link com o token');

  const validacao = await app.inject({ method: 'POST', url: '/api/painel/senha/validar', headers: { origin: ORIGEM_PAINEL }, payload: { token } });
  assert.equal(validacao.statusCode, 200, validacao.body);
  const definicao = await app.inject({
    method: 'POST', url: '/api/painel/senha/definir', headers: { origin: ORIGEM_PAINEL }, payload: { token, senha: SENHA_PAINEL }
  });
  assert.ok(definicao.statusCode < 300, definicao.body);
  const conta = (await banco.admin.query(
    'SELECT c.estado, c.senha_hash IS NOT NULL AS tem_senha FROM conta_titular c JOIN pedido p ON p.cliente_id = c.cliente_id WHERE p.id = $1', [pedidoId]
  )).rows[0];
  assert.deepEqual(conta, { estado: 'ativa', tem_senha: true });
});

let cookiePainel;

test('CIT-99 CA4: o titular entra no painel com a senha definida e vê a compra ativa', async () => {
  const login = await app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email: EMAIL_CONTATO, senha: SENHA_PAINEL }
  });
  assert.equal(login.statusCode, 204, login.body);
  cookiePainel = /^__Host-citmail_sessao=([A-Za-z0-9_-]+);/.exec(login.headers['set-cookie'])[1];
  const resumo = await app.inject({ method: 'GET', url: '/api/painel/resumo', cookies: { '__Host-citmail_sessao': cookiePainel } });
  assert.equal(resumo.statusCode, 200, resumo.body);
  t_diagnostico(resumo.body);
});

function t_diagnostico(texto) {
  if (process.env.ENSAIO_DEBUG) console.log(texto);
}

test('CIT-99 CA4: o titular pede o cancelamento e o banco registra a solicitação, a assinatura e o evento', async () => {
  const assinaturas = (await banco.admin.query("SELECT asaas_assinatura_id FROM assinatura WHERE pedido_id = $1", [pedidoId])).rows;
  const hoje = (await banco.admin.query("SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + 10, 'YYYY-MM-DD') AS d")).rows[0].d;
  for (const { asaas_assinatura_id: id } of assinaturas) {
    stubAsaas.semearCobranca({ assinaturaId: id, status: 'PENDING', value: 49.9, dateCreated: hoje, dueDate: hoje });
  }
  const resposta = await app.inject({
    method: 'POST', url: '/api/painel/cancelamento', headers: { origin: ORIGEM_PAINEL },
    cookies: { '__Host-citmail_sessao': cookiePainel }, payload: { motivo: 'outro', comentario: 'ensaio' }
  });
  assert.equal(resposta.statusCode, 201, resposta.body);
  assert.equal(await contar('SELECT count(*)::int AS n FROM solicitacao_cancelamento'), 1);
  assert.equal(await contar("SELECT count(*)::int AS n FROM assinatura WHERE pedido_id = $1 AND estado <> 'ativa'", [pedidoId]) > 0, true);
  assert.equal(await contar("SELECT count(*)::int AS n FROM evento WHERE nome = 'cancelamento_solicitado'"), 1);
});

/** Compra com domínio novo pela API (contato e documento próprios). Devolve o pedido e as assinaturas por tipo. */
async function comprarComDominioNovo({ chave, nome, cliente }) {
  const corpo = {
    ...pedidoDeCompra(), chave_idempotencia: chave, dominio: { tipo: 'novo', nome },
    cliente: { nome: 'Comprador de Dominio', telefone: '11999990001', ...cliente }
  };
  const { totais } = calcularOrcamento({ ciclo: corpo.ciclo, contas: corpo.contas, addons: corpo.addons, dominio: corpo.dominio });
  corpo.total_exibido_centavos = totais.recorrente_ciclo_centavos + totais.avulso_centavos;
  const criado = await app.inject({ method: 'POST', url: '/api/pedidos', payload: corpo });
  assert.equal(criado.statusCode, 201, criado.body);
  const id = criado.json().pedidoId;
  const { rows } = await banco.admin.query('SELECT tipo, asaas_assinatura_id, valor_centavos FROM assinatura WHERE pedido_id = $1', [id]);
  return { id, email: cliente.email, dominio: `${nome}.com.br`, assinaturas: Object.fromEntries(rows.map((a) => [a.tipo, a])) };
}

/** Paga uma cobrança do pedido pelo webhook e espera o worker processar o bruto. */
async function pagar(compra, tipo) {
  const assinatura = compra.assinaturas[tipo];
  const id = `pay_novo_${compra.id.slice(0, 8)}_${tipo}`;
  const value = assinatura.valor_centavos / 100;
  semearPagamentoNoStub(stubAsaas, {
    id, subscription: assinatura.asaas_assinatura_id, value, externalReference: `pedido:${compra.id}:${tipo}`
  });
  const resposta = await enviarWebhook(corpoDoEvento({}, { id, subscription: assinatura.asaas_assinatura_id, value }));
  assert.equal(resposta.statusCode, 200);
  await aguardarCondicao(
    async () => (await contar("SELECT count(*)::int AS n FROM asaas_webhook_evento WHERE situacao = 'pendente'")) === 0,
    { timeoutMs: 30_000, descricao: `webhook de ${tipo} processado` }
  );
}

const estadoDe = async (id) => (await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [id])).rows[0].estado;

/** Baixa da equipe com a CLI real (`npm run dominio -- registrado`), no papel da aplicação. Devolve a saída. */
async function darBaixaNoRegistro(compra) {
  const tarefaId = await aguardarCondicao(async () => (await banco.admin.query(
    `SELECT t.id FROM tarefa_dominio t JOIN pedido_dominio d ON d.id = t.pedido_dominio_id
      WHERE d.pedido_id = $1 AND t.tipo = 'registro' AND t.concluida_em IS NULL`, [compra.id]
  )).rows[0]?.id, { timeoutMs: 30_000, descricao: 'tarefa de registro aberta' });
  const expiraEm = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
  const { stdout } = await executarArquivo(
    process.execPath,
    ['--import', './test/sem-rede.js', 'src/cli/dominio.js', 'registrado', String(tarefaId), '--expira-em', expiraEm, '--operador', 'equipe_ensaio'],
    {
      cwd: CAMINHO_API,
      env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: banco.url, PGOPTIONS: `-c role=${banco.nomeBanco}_aplicacao` }
    }
  );
  return stdout;
}

const postsDe = (rota, campo, valor) => stubSkymail.chamadasDe(`POST ${rota}`).filter((c) => c.corpo?.[campo] === valor).length;

/** O pedido chega a `ativo` com um domínio, uma caixa do titular, um `conta_ativada` e um e-mail de conta ativada. */
async function conferirAtivadoUmaVez(compra) {
  await aguardarCondicao(async () => (await estadoDe(compra.id)) === 'ativo', {
    timeoutMs: PRAZO_ATIVACAO_MS, descricao: 'pedido com domínio novo ativo'
  });
  const assuntos = () => stubSmtp.mensagens.filter((m) => m.rcptTo.includes(compra.email)).map((m) => decodificarQp(m.data).assunto).sort();
  await aguardarCondicao(() => assuntos().length >= EMAILS_ESPERADOS.length, { timeoutMs: 30_000, descricao: 'e-mails do pedido' });
  // Dois ciclos do outbox depois: o que fosse duplicar já teria duplicado.
  await esperar(5000);
  assert.equal(postsDe('/domain', 'domain', compra.dominio), 1);
  assert.equal(postsDe('/mailbox', 'mail', `contato@${compra.dominio}`), 1);
  assert.equal(await contar("SELECT count(*)::int AS n FROM evento WHERE nome = 'dominio_registrado' AND agregado_id = $1", [compra.id]), 1);
  assert.equal(await contar("SELECT count(*)::int AS n FROM evento WHERE nome = 'conta_ativada' AND agregado_id = $1", [compra.id]), 1);
  assert.deepEqual(assuntos(), EMAILS_ESPERADOS.map((e) => e.assunto).sort());
}

test('CIT-472: domínio novo registrado depois do pagamento das contas: espera a baixa da equipe e então chega a ativo uma única vez', async () => {
  const compra = await comprarComDominioNovo({
    chave: 'f3a1c0de-0000-4000-8000-000000000098', nome: 'ensaio-novo',
    cliente: { email: 'comprador-dois@exemplo.test', documento: '11144477735' }
  });
  await pagar(compra, 'contas');
  await pagar(compra, 'dominios');
  await aguardarCondicao(async () => (await estadoDe(compra.id)) === 'aguardando_registro_de_dominio', {
    timeoutMs: 30_000, descricao: 'pedido chegar a aguardando_registro_de_dominio'
  });
  // Dois ciclos do outbox depois, continua parado: nada provisiona o domínio novo sem a equipe.
  await esperar(5000);
  assert.equal(await estadoDe(compra.id), 'aguardando_registro_de_dominio');
  assert.equal(postsDe('/domain', 'domain', compra.dominio), 0);

  assert.match(await darBaixaNoRegistro(compra), /pedido pago e dominio_registrado emitido/);

  await conferirAtivadoUmaVez(compra);
});

test('CIT-472: domínio novo registrado antes do pagamento das contas: pedido_pago e dominio_registrado saem juntos e a conta é criada uma única vez', async () => {
  const compra = await comprarComDominioNovo({
    chave: 'f3a1c0de-0000-4000-8000-000000000097', nome: 'ensaio-antecipado',
    cliente: { email: 'comprador-tres@exemplo.test', documento: '39053344705' }
  });
  await pagar(compra, 'dominios');
  await darBaixaNoRegistro(compra);
  assert.equal(await estadoDe(compra.id), 'aguardando_pagamento');
  assert.equal(postsDe('/domain', 'domain', compra.dominio), 0);

  await pagar(compra, 'contas');

  await conferirAtivadoUmaVez(compra);
});
