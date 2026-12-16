// CIT-84: o job `caixa_operacao` pelo BullMQ real (Redis de teste) e o laço que repete no lugar da fila; e as recusas da flag
// `CITMAIL_CAIXA_CRIAR_HABILITADO` na partida. Banco temporário, stubs HTTP do Asaas e da Skymail. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { executarCicloCaixas, opcoesDoJob } from '../src/caixas/laco.js';
import { criarHandlerCaixaOperacao } from '../src/caixas/operacao.js';
import { JOB_CAIXA_OPERACAO } from '../src/caixas/vocabulario.js';
import { carregarConfig, carregarConfigWorker } from '../src/config.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarFilasTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel } from './auxiliares.js';
import { ambienteSkymail } from './skymail-fixtures.js';
import { criarStubAsaas } from './stub-asaas.js';
import { criarStubSkymail } from './stub-skymail.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-84' };
const SUB = 'sub_stub_fila84';
const DOMINIO = 'caixa-fila.com.br';
const CHAVE_PRIVADA = Buffer.from('CHAVE-MARCADOR-32-bytes-de-teste!').toString('base64');
const PUT = 'PUT /subscriptions/{id}';

let banco;
let sky;
let asaas;
let ctx;
let contador = 0;

before(async () => {
  banco = await criarBancoWebhook();
  sky = await criarStubSkymail({ chavePrivada: CHAVE_PRIVADA });
  asaas = await criarStubAsaas();
  ctx = criarSessoesTeste();
  await ctx.pronta();
});

after(async () => {
  await ctx?.fechar();
  await sky?.fechar();
  await asaas?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await ctx.limparTravas();
  sky.limpar();
  asaas.limpar();
  asaas.definir(PUT, undefined);
  await banco.limpar();
  await banco.admin.query('TRUNCATE caixa_operacao, caixa_adicional CASCADE');
  sky.semearLicenca({ productId: '101', amount: 20, count: 2 });
});

const recorrente = (pagas) => calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': pagas }, addons: {} }).totais.recorrente_ciclo_centavos;

async function esperar(condicao, descricao, ms = 8000) {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    if (await condicao()) return;
    await new Promise((resolver) => setTimeout(resolver, 50));
  }
  throw new Error(`tempo esgotado: ${descricao}`);
}

// Cliente com 2 x 5 GB pagas, titular e 1 adicional: a nova caixa é a 3ª e cobra 3 contas.
async function semearOperacao() {
  contador += 1;
  const conta = await semearContaPainel(banco.admin, { email: `fila-caixa-${contador}@exemplo.com.br`, senha: 'Senha-de-teste-123' });
  const orcamento = calcularOrcamento({ ciclo: 'mensal', contas: { '5gb': 2 }, addons: {} });
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(banco.admin, {
    clienteId: conta.clienteId, itens: { itens: orcamento.itens, avulsos: [] },
    dominios: [{ nome: DOMINIO, tipo: 'existente', papel: 'principal' }],
    assinaturas: [{ tipo: 'contas', asaasId: SUB, valorCentavos: recorrente(2) }],
  });
  asaas.semearAssinatura({
    id: SUB, externalReference: `pedido:${pedidoId}:contas`, nextDueDate: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), value: recorrente(2) / 100,
  });
  sky.semearCaixa({ endereco: `contato@${DOMINIO}`, accounttype: '101' });
  await banco.admin.query("INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado) VALUES ($1, $2, $3, '5gb', 'ativa')", [conta.clienteId, pedidoId, `extra@${DOMINIO}`]);
  sky.semearCaixa({ endereco: `extra@${DOMINIO}`, accounttype: '101' });
  const { rows: [caixa] } = await banco.admin.query(
    "INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho) VALUES ($1, $2, $3, '5gb') RETURNING id", [conta.clienteId, pedidoId, `nova@${DOMINIO}`],
  );
  const { rows: [op] } = await banco.admin.query(
    `INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para, valor_esperado_centavos, autor_id, ip, request_id)
     VALUES ($1, $2, $3, $4, 'criar', '5gb', 2, 3, $5, $6, '127.0.0.1', 'req-fila84') RETURNING id`,
    [conta.clienteId, pedidoId, assinaturaIds.contas, caixa.id, recorrente(3), conta.contaId],
  );
  return { id: op.id, endereco: `nova@${DOMINIO}` };
}

function montarFilas(t) {
  const aux = criarFilasTeste({ tentativas: 1, backoffMs: 50 });
  const config = { ...carregarConfigWorker(ambienteSkymail(sky.baseUrl, { FILA_BACKOFF_MS: '30000' })), skymailTimeoutMs: 200, skymailIntervaloMs: 0 };
  const handler = criarHandlerCaixaOperacao({
    pool: banco.app,
    adaptador: criarAdaptadorSkymail(config, { pool: banco.app }),
    asaas: criarClienteAsaas({ baseUrl: asaas.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 300 }),
    trava: ctx.trava, filas: aux.filas, log: aux.log, config,
  });
  const alertas = [];
  aux.criarWorkers({ handlers: { [JOB_CAIXA_OPERACAO]: handler }, enviarAlerta: async (dados) => { alertas.push(dados); } });
  t.after(() => aux.fechar());
  return { aux, alertas };
}

const estadoDe = async (op) => (await banco.admin.query('SELECT estado FROM caixa_operacao WHERE id = $1', [op.id])).rows[0].estado;

test('CIT-84 F1: o job enfileirado pelo BullMQ real cobra 3 contas e cria a caixa; o job sai da fila ao terminar', TAG, async (t) => {
  const { aux } = montarFilas(t);
  const op = await semearOperacao();
  await aux.filas.jobs.add(JOB_CAIXA_OPERACAO, { operacaoId: op.id }, opcoesDoJob(op.id));
  await esperar(async () => (await estadoDe(op)) === 'concluida', 'operação concluida');
  assert.equal(asaas.chamadasDe(PUT).length, 1);
  assert.equal(Math.round(asaas.assinatura(SUB).value * 100), recorrente(3));
  assert.equal(sky.chamadasDe('POST /mailbox').length, 1);
  assert.ok(sky.caixa(op.endereco));
  await esperar(async () => (await aux.filas.jobs.getJob(`caixa-operacao-${op.id}`)) == null, 'job removido (removeOnComplete)');
});

test('CIT-84 regra 5: falha transitória da cobrança não gasta tentativa da fila: o job termina sem erro e o laço o enfileira de novo com o mesmo jobId', TAG, async (t) => {
  const { aux, alertas } = montarFilas(t);
  const op = await semearOperacao();
  asaas.definir(PUT, { status: 503 });
  await aux.filas.jobs.add(JOB_CAIXA_OPERACAO, { operacaoId: op.id }, opcoesDoJob(op.id));
  await esperar(async () => (await aux.filas.jobs.getJob(`caixa-operacao-${op.id}`)) == null && (await banco.admin.query('SELECT tentativas FROM caixa_operacao WHERE id = $1', [op.id])).rows[0].tentativas === 1, 'job terminou com a falha gravada');
  assert.equal(await estadoDe(op), 'cobrando');
  assert.equal(sky.chamadasDe('POST /mailbox').length, 0, 'nenhum POST sem a cobrança confirmada');
  assert.equal(alertas.filter((a) => a.job === JOB_CAIXA_OPERACAO).length, 0, 'o job não esgotou: a fila não alertou');
  asaas.definir(PUT, undefined);
  const ciclo = await executarCicloCaixas({ pool: banco.app, filas: aux.filas, log: aux.log, relogio: () => Date.now() + 2 * 3600000 });
  assert.equal(ciclo.enfileiradas, 1);
  await esperar(async () => (await estadoDe(op)) === 'concluida', 'operação concluida pelo laço');
  assert.equal(Math.round(asaas.assinatura(SUB).value * 100), recorrente(3));
  assert.equal(sky.chamadasDe('POST /mailbox').length, 1);
});

// --- Flag na partida -------------------------------------------------------------------------------------------------

const FLAGS = [['CITMAIL_CAIXA_CRIAR_HABILITADO', 'caixaCriarHabilitado'], ['CITMAIL_CAIXA_EXCLUIR_HABILITADO', 'caixaExcluirHabilitado']];
const AMBIENTE = {
  ...ambienteSkymail('http://127.0.0.1:1'),
  CORS_ORIGENS: 'http://127.0.0.1:4200',
  NODE_ENV: 'test',
  PAINEL_HABILITADO: 'true',
  ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS',
  ASAAS_BASE_URL: 'https://asaas.exemplo.test/v3',
  CITMAIL_CAIXA_CRIAR_HABILITADO: 'true',
};

test('CIT-84 flag: com PAINEL_HABILITADO, o serviço de e-mail e a chave do Asaas, a flag liga', TAG, () => {
  assert.equal(carregarConfig(AMBIENTE).caixaCriarHabilitado, true);
});

test('CIT-84 flag: a flag é desligada por padrão', TAG, () => {
  const { CITMAIL_CAIXA_CRIAR_HABILITADO: _, ...semFlag } = AMBIENTE;
  assert.equal(carregarConfig(semFlag).caixaCriarHabilitado, false);
});

for (const [faltando, mensagem] of [
  ['PAINEL_HABILITADO', /CITMAIL_CAIXA_CRIAR_HABILITADO inválida.*PAINEL_HABILITADO/],
  ['CITMAIL_SERVICO_EMAIL_HABILITADO', /CITMAIL_CAIXA_CRIAR_HABILITADO inválida.*CITMAIL_SERVICO_EMAIL_HABILITADO/],
  ['ASAAS_API_KEY', /ASAAS_API_KEY/],
]) {
  test(`CIT-84 flag: ligada sem ${faltando} é recusada na partida, sem o valor de nenhum segredo na mensagem`, TAG, () => {
    const ambiente = { ...AMBIENTE, [faltando]: 'false' };
    if (faltando === 'ASAAS_API_KEY') { delete ambiente.ASAAS_API_KEY; delete ambiente.ASAAS_BASE_URL; }
    assert.throws(() => carregarConfig(ambiente), (erro) => {
      assert.match(erro.message, mensagem);
      assert.ok(!erro.message.includes('CHAVE-FICTICIA-ASAAS') && !erro.message.includes('SENHA-MARCADOR'));
      return true;
    });
  });
}

const { CITMAIL_CAIXA_CRIAR_HABILITADO: _criar, ...SEM_FLAGS } = AMBIENTE;

test('CIT-85 flag: CITMAIL_CAIXA_EXCLUIR_HABILITADO nasce desligada e é independente da de criar', { tag: '@CIT-85' }, () => {
  for (const [ligada] of FLAGS) {
    const config = carregarConfig({ ...SEM_FLAGS, [ligada]: 'true' });
    for (const [nome, campo] of FLAGS) assert.equal(config[campo], nome === ligada, `${campo} com ${ligada}`);
  }
  assert.equal(carregarConfig(SEM_FLAGS).caixaExcluirHabilitado, false);
});

for (const faltando of ['PAINEL_HABILITADO', 'CITMAIL_SERVICO_EMAIL_HABILITADO', 'ASAAS_API_KEY']) {
  test(`CIT-85 flag: ligada sem ${faltando} é recusada na partida`, { tag: '@CIT-85' }, () => {
    const ambiente = { ...SEM_FLAGS, CITMAIL_CAIXA_EXCLUIR_HABILITADO: 'true', [faltando]: 'false' };
    if (faltando === 'ASAAS_API_KEY') { delete ambiente.ASAAS_API_KEY; delete ambiente.ASAAS_BASE_URL; }
    assert.throws(() => carregarConfig(ambiente), (erro) => new RegExp(`^CITMAIL_CAIXA_EXCLUIR_HABILITADO inválida: exige ${faltando}`).test(erro.message));
  });
}
