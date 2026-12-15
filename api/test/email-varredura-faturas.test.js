// CIT-102 CA1 e CA3 (lado da varredura), varredura `varredura_faturas`: a cada ciclo lê as faturas das assinaturas
// elegíveis (`listarFaturas`), grava `cobranca_aviso` + `email_envio` (`fatura_nova`) na mesma transação e nunca toca o
// caminho de pagamento. Banco temporário migrado, papel da aplicação, Asaas falso injetado (conta as chamadas, sem
// rede) e relógio injetado. Só dados fictícios.
//
// SUPOSIÇÕES DE INTERFACE (escrito em paralelo ao código; o plano `.omc/plans/CIT-102.md` manda):
// - `src/email/varredura-faturas.js` exporta `executarVarreduraFaturas({ pool, asaas, log, relogio })` (nunca
//   lança; `relogio` devolve ms) e `iniciarVarreduraFaturas({ pool, asaas, log, relogio, intervaloMs, aoCiclo })`,
//   que roda um ciclo logo ao iniciar, os seguintes a cada `intervaloMs`, e devolve `{ close() }`.
// - `asaas` é `{ listarFaturas(assinaturaId) -> { itens, temMais } }` (itens no formato de `cliente.js`).
// - Revisão: um ciclo varre todas as elegíveis em lotes (marca `faturas_varridas_em` antes do GET), com `pausaMs` entre
//   lotes; 429 encerra o ciclo; `signal` aborta; só `PENDING` avisa; cancelamento solicitado só avisa antes de `encerra_em`.
// - Tabela `cobranca_aviso(cobranca_asaas_id, assinatura_id, vencimento, criado_em, lembrete_solicitado_em)` e coluna
//   `assinatura.faturas_varridas_em`; lote de 50 assinaturas por ciclo, nulas primeiro.
// - `email_envio`: `modelo = 'fatura_nova'`, `chave_idempotencia = 'fatura_nova-<cobrancaAsaasId>'`,
//   `refs = { contaId, assinaturaId, cobrancaAsaasId }`.
// - Falha do Asaas: log nível warn ou superior, só com `ErroAsaas.name` e código (nunca a mensagem do erro);
//   `temMais: true` gera log nível warn.
// - Hoje é o dia de `America/Sao_Paulo`; a janela de emissão é hoje - 7 dias (inclusive).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ErroAsaas } from '../src/asaas/cliente.js';
import { criarLogger } from '../src/log.js';
import { executarVarreduraFaturas, iniciarVarreduraFaturas } from '../src/email/varredura-faturas.js';
import { criarCapturaDeLog } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-102' };
const LINK = 'https://www.asaas.com/i/cit102';
const HOJE = '2026-12-15';
const AGORA_MS = Date.parse('2026-12-15T15:00:00Z'); // 12:00 em Brasília
const AGORA_TARDE_MS = Date.parse('2026-12-16T02:30:00Z'); // 23:30 de 15/12 em Brasília, já 16/12 em UTC
const LOTE = 50;

let banco;
let captura;
let log;
let sequencia = 0;

before(async () => {
  banco = await criarBancoWebhook();
});

after(async () => {
  await banco.fechar();
});

beforeEach(async () => {
  await banco.admin.query(
    'TRUNCATE cobranca_aviso, solicitacao_cancelamento, email_envio, evento_processado, evento, conta_titular, assinatura, pedido_dominio, pedido, cliente CASCADE'
  );
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'debug', stream: captura.stream });
});

/**
 * Asaas falso: `respostas` mapeia `asaas_assinatura_id` a `{ itens, temMais }`, a um `Error` (lançado) ou a uma função.
 * Id fora do mapa devolve lista vazia. Conta as chamadas.
 */
function criarAsaasFalso(respostas = {}) {
  const chamadas = [];
  return {
    chamadas,
    async listarFaturas(assinaturaId) {
      chamadas.push(assinaturaId);
      const resposta = respostas[assinaturaId] ?? { itens: [], temMais: false };
      if (resposta instanceof Error) throw resposta;
      return typeof resposta === 'function' ? resposta() : resposta;
    }
  };
}

/** Fatura no formato de `listarFaturas`. `subscription` é preenchida por `comFaturas`. */
const fatura = (id, extras = {}) => ({
  id, subscription: undefined, status: 'PENDING', valorCentavos: 5990, emissao: '2026-12-14', vencimento: '2026-12-20',
  pagoEm: null, invoiceUrl: LINK, bankSlipUrl: null, transactionReceiptUrl: null, ...extras
});

/** Lista de faturas de uma assinatura; `subscription` ausente vira o próprio id da assinatura. */
const comFaturas = (assinaturaAsaasId, itens, temMais = false) => ({
  itens: itens.map((item) => ({ ...item, subscription: item.subscription === undefined ? assinaturaAsaasId : item.subscription })),
  temMais
});

/**
 * Conta do titular, pedido e assinatura (`contas` por padrão). Devolve `{ asaasId, assinaturaId, pedidoId, contaId }`.
 * `dominio: true` cria a assinatura de domínios (e o pedido só entra com `dominioPagoEm`).
 */
async function semear({
  estado = 'ativo', faturaRetida = false, assinaturaEstado = 'ativa', dominio = false, dominioPagoEm = null
} = {}) {
  sequencia += 1;
  const asaasId = `sub_cit102_${sequencia}`;
  const pedido = await semearPedido(banco.admin, {
    estado, faturaRetida, dominioPagoEm, assinaturas: dominio ? { dominios: asaasId } : { contas: asaasId },
    ...(dominio ? { dominios: [{ nome: `exemplo-${sequencia}.com.br`, tipo: 'novo', papel: 'principal' }] } : {})
  });
  const assinaturaId = dominio ? pedido.assinaturaDominiosId : pedido.assinaturaContasId;
  const { rows: [conta] } = await banco.admin.query(
    `INSERT INTO conta_titular (cliente_id, email, estado, senha_hash) VALUES ($1, $2, 'ativa', 'hash-ficticio') RETURNING id`,
    [pedido.clienteId, `titular102-${sequencia}@exemplo.test`]
  );
  if (assinaturaEstado === 'cancelamento_solicitado') {
    // O CHECK exige solicitação e data de encerramento junto do estado.
    const { rows: [solicitacao] } = await banco.admin.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, $3, 'preco', '2027-01-31') RETURNING id`,
      [conta.id, pedido.clienteId, `CAN-20261215-${String(sequencia).padStart(8, '0')}`]
    );
    await banco.admin.query(
      `UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = '2027-01-31'
        WHERE id = $1`,
      [assinaturaId, solicitacao.id]
    );
  } else if (assinaturaEstado !== 'ativa') {
    await banco.admin.query('UPDATE assinatura SET estado = $2 WHERE id = $1', [assinaturaId, assinaturaEstado]);
  }
  return { asaasId, assinaturaId, pedidoId: pedido.pedidoId, contaId: conta.id };
}

const ciclo = (asaas, relogio = AGORA_MS, extras = {}) =>
  executarVarreduraFaturas({ pool: banco.app, asaas, log, relogio: () => relogio, pausaMs: 0, ...extras });

const avisos = async () => (await banco.admin.query('SELECT * FROM cobranca_aviso ORDER BY cobranca_asaas_id')).rows;
const envios = async () => (await banco.admin.query('SELECT * FROM email_envio ORDER BY chave_idempotencia')).rows;
const totais = async () => [(await avisos()).length, (await envios()).length];

/** Semeia uma assinatura com as faturas dadas, roda 1 ciclo e devolve `{ asaas, semente }`. */
async function umaVolta(itens, { semente, relogio } = {}) {
  const assinatura = await semear(semente);
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, itens) });
  await ciclo(asaas, relogio);
  return { asaas, assinatura };
}

// --- CA1: o que gera aviso --------------------------------------------------

test('CIT-102 CA1: fatura PENDING nova grava 1 cobranca_aviso com assinatura e vencimento', TAG, async () => {
  const { assinatura } = await umaVolta([fatura('pay_a1')]);
  const linhas = await avisos();
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].cobranca_asaas_id, 'pay_a1');
  assert.equal(linhas[0].assinatura_id, assinatura.assinaturaId);
  assert.equal(linhas[0].vencimento.toISOString().slice(0, 10), '2026-12-20');
});

test('CIT-102 CA1: fatura PENDING nova grava 1 email_envio fatura_nova com a chave exata e as refs', TAG, async () => {
  const { assinatura } = await umaVolta([fatura('pay_a1')]);
  const linhas = await envios();
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].modelo, 'fatura_nova');
  assert.equal(linhas[0].chave_idempotencia, 'fatura_nova-pay_a1');
  assert.deepEqual(linhas[0].refs, {
    contaId: assinatura.contaId, assinaturaId: assinatura.assinaturaId, cobrancaAsaasId: 'pay_a1'
  });
});

test('CIT-102 CA1: a segunda volta não grava nada novo', TAG, async () => {
  const { asaas, assinatura } = await umaVolta([fatura('pay_a1')]);
  assert.deepEqual(await totais(), [1, 1]);
  await ciclo(asaas);
  await ciclo(asaas);
  assert.deepEqual(await totais(), [1, 1]);
  assert.deepEqual(asaas.chamadas.filter((id) => id === assinatura.asaasId).length, 3);
});

test('CIT-102 CA1: uma fatura nova numa volta seguinte gera só o aviso dela', TAG, async () => {
  const assinatura = await semear();
  const itens = [fatura('pay_a1')];
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: () => comFaturas(assinatura.asaasId, itens) });
  await ciclo(asaas);
  itens.push(fatura('pay_a2', { vencimento: '2027-01-20', emissao: HOJE }));
  await ciclo(asaas);
  assert.deepEqual((await envios()).map((e) => e.chave_idempotencia), ['fatura_nova-pay_a1', 'fatura_nova-pay_a2']);
  assert.equal((await avisos()).length, 2);
});

test('CIT-102 CA1: AWAITING_RISK_ANALYSIS não avisa (o cliente já pagou no cartão)', TAG, async () => {
  await umaVolta([fatura('pay_a1', { status: 'AWAITING_RISK_ANALYSIS' })]);
  assert.deepEqual(await totais(), [0, 0]);
});

for (const [rotulo, extras] of [
  ['paga (RECEIVED)', { status: 'RECEIVED' }],
  ['confirmada (CONFIRMED)', { status: 'CONFIRMED' }],
  ['vencida (OVERDUE)', { status: 'OVERDUE' }],
  ['de outra assinatura (subscription diferente)', { subscription: 'sub_de_outro' }],
  ['sem subscription', { subscription: null }],
  ['com vencimento ontem', { vencimento: '2026-12-14' }],
  ['com emissão há 8 dias', { emissao: '2026-12-07' }]
]) {
  test(`CIT-102 CA1: fatura ${rotulo} não gera aviso nem e-mail`, TAG, async () => {
    await umaVolta([fatura('pay_x1', extras)]);
    assert.deepEqual(await totais(), [0, 0]);
  });
}

test('CIT-102 CA1: vencimento hoje e emissão há 7 dias (limites) geram aviso', TAG, async () => {
  await umaVolta([fatura('pay_lim1', { vencimento: HOJE, emissao: '2026-12-08' })]);
  assert.deepEqual(await totais(), [1, 1]);
});

test('CIT-102 CA1: às 23:30 de Brasília (já dia seguinte em UTC) vale o dia de Brasília', TAG, async () => {
  await umaVolta([fatura('pay_fuso', { vencimento: HOJE, emissao: '2026-12-08' })], { relogio: AGORA_TARDE_MS });
  assert.deepEqual(await totais(), [1, 1]);
});

test('CIT-102 CA1: às 23:30 de Brasília a emissão há 8 dias de Brasília continua fora da janela', TAG, async () => {
  await umaVolta([fatura('pay_fuso2', { vencimento: HOJE, emissao: '2026-12-07' })], { relogio: AGORA_TARDE_MS });
  assert.deepEqual(await totais(), [0, 0]);
});

test('CIT-102 CA1: várias faturas na mesma assinatura avisam só as novas e elegíveis', TAG, async () => {
  await umaVolta([
    fatura('pay_ok'), fatura('pay_paga', { status: 'RECEIVED' }), fatura('pay_velha', { emissao: '2026-11-01' })
  ]);
  assert.deepEqual((await envios()).map((e) => e.chave_idempotencia), ['fatura_nova-pay_ok']);
});

// --- CA1: quem entra na varredura -------------------------------------------

async function semConsulta(semente) {
  const assinatura = await semear(semente);
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_nao')]) });
  await ciclo(asaas);
  assert.deepEqual(asaas.chamadas, []);
  assert.deepEqual(await totais(), [0, 0]);
}

for (const estado of ['criando', 'aguardando_pagamento', 'falhou_na_criacao', 'cancelado', 'expirado']) {
  test(`CIT-102 CA1: pedido de contas ${estado} nem consulta o Asaas`, TAG, async () => {
    await semConsulta({ estado });
  });
}

test('CIT-102 CA1: assinatura de domínios sem dominio_pago_em nem consulta o Asaas', TAG, async () => {
  await semConsulta({ dominio: true, estado: 'aguardando_pagamento_do_dominio' });
});

test('CIT-102 CA1: pedido com fatura_retida nem consulta o Asaas', TAG, async () => {
  await semConsulta({ faturaRetida: true });
});

test('CIT-102 CA1: assinatura cancelada nem consulta o Asaas', TAG, async () => {
  await semConsulta({ assinaturaEstado: 'cancelada' });
});

test('CIT-102 CA1: assinatura de domínios com dominio_pago_em preenchido é consultada e avisa', TAG, async () => {
  const { asaas, assinatura } = await umaVolta([fatura('pay_dom')], {
    semente: { dominio: true, estado: 'ativo', dominioPagoEm: '2026-12-01T12:00:00Z' }
  });
  assert.deepEqual(asaas.chamadas, [assinatura.asaasId]);
  assert.deepEqual(await totais(), [1, 1]);
});

test('CIT-102 CA1: assinatura com cancelamento_solicitado ainda é consultada e avisa', TAG, async () => {
  await umaVolta([fatura('pay_canc')], { semente: { assinaturaEstado: 'cancelamento_solicitado' } });
  assert.deepEqual(await totais(), [1, 1]);
});

// --- CA1: falhas, lote e rodízio ---------------------------------------------

test('CIT-102 CA1: erro do Asaas numa assinatura não impede as outras, e a marca de rodízio vem antes do GET', TAG, async () => {
  const ruim = await semear();
  const boa = await semear();
  const asaas = criarAsaasFalso({
    [ruim.asaasId]: new ErroAsaas('http_5xx', 503),
    [boa.asaasId]: comFaturas(boa.asaasId, [fatura('pay_boa')])
  });
  await ciclo(asaas);
  assert.deepEqual((await envios()).map((e) => e.chave_idempotencia), ['fatura_nova-pay_boa']);
  const { rows } = await banco.admin.query('SELECT id, faturas_varridas_em FROM assinatura');
  const varridaEm = (id) => rows.find((r) => r.id === id).faturas_varridas_em;
  assert.ok(varridaEm(ruim.assinaturaId) instanceof Date, 'a falha também marca a tentativa');
  assert.ok(varridaEm(boa.assinaturaId) instanceof Date);
});

test('CIT-102 CA1: com lote 1, a assinatura que sempre falha é tentada uma vez por ciclo e não trava as outras', TAG, async () => {
  const ruim = await semear();
  const boa = await semear();
  const asaas = criarAsaasFalso({
    [ruim.asaasId]: new ErroAsaas('http_5xx', 503),
    [boa.asaasId]: comFaturas(boa.asaasId, [fatura('pay_boa')])
  });
  const resultado = await ciclo(asaas, AGORA_MS, { lote: 1 });
  assert.equal(asaas.chamadas.filter((id) => id === ruim.asaasId).length, 1);
  assert.deepEqual((await envios()).map((e) => e.chave_idempotencia), ['fatura_nova-pay_boa']);
  assert.equal(resultado.falhas, 1);
  assert.equal(resultado.lotes, 2);
});

test('CIT-102 CA1: o ciclo termina e tenta cada assinatura uma vez mesmo se a marca de rodízio não grava', TAG, async () => {
  for (let i = 0; i < 3; i += 1) await semear();
  await banco.admin.query(`CREATE FUNCTION sem_marca_cit102() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.faturas_varridas_em := OLD.faturas_varridas_em; RETURN NEW; END $$`);
  await banco.admin.query('CREATE TRIGGER sem_marca_cit102 BEFORE UPDATE ON assinatura FOR EACH ROW EXECUTE FUNCTION sem_marca_cit102()');
  try {
    const asaas = criarAsaasFalso();
    const resultado = await ciclo(asaas, AGORA_MS, { lote: 1 });
    assert.equal(asaas.chamadas.length, 3);
    assert.equal(new Set(asaas.chamadas).size, 3);
    assert.equal(resultado.lotes, 3);
  } finally {
    await banco.admin.query('DROP TRIGGER sem_marca_cit102 ON assinatura');
    await banco.admin.query('DROP FUNCTION sem_marca_cit102()');
  }
});

test('CIT-102 CA1: o resultado do ciclo vai ao log só com contagens', TAG, async () => {
  await umaVolta([fatura('pay_log1')]);
  const linha = captura.linhas().find((l) => l.msg === 'varredura de faturas concluída');
  assert.ok(linha, 'esperava o log de conclusão do ciclo');
  assert.equal(linha.avisos, 1);
  assert.equal(linha.assinaturas, 1);
  assert.equal(linha.falhas, 0);
  assert.doesNotMatch(captura.texto(), /titular102|exemplo\.test|asaas\.com|5990|59,90/);
});

test('CIT-102 CA1: falhas no ciclo saem no log de conclusão em nível warn, com a contagem', TAG, async () => {
  const ruim = await semear();
  await ciclo(criarAsaasFalso({ [ruim.asaasId]: new ErroAsaas('http_5xx', 503) }));
  const linha = captura.linhas().find((l) => l.msg === 'varredura de faturas concluída');
  assert.equal(linha.level, 40);
  assert.equal(linha.falhas, 1);
});

test('CIT-102 CA1: um 429 do Asaas encerra o ciclo (as demais ficam para o próximo)', TAG, async () => {
  for (let i = 0; i < 3; i += 1) await semear();
  const chamadas = [];
  const asaas = {
    async listarFaturas(id) {
      chamadas.push(id);
      throw new ErroAsaas('http_429', 429, { retryAfterMs: 1000 });
    }
  };
  const resultado = await ciclo(asaas, AGORA_MS, { lote: 1 });
  assert.equal(chamadas.length, 1);
  assert.equal(resultado.limitado, true);
  const { rows: [{ n }] } = await banco.admin.query('SELECT count(*)::int AS n FROM assinatura WHERE faturas_varridas_em IS NULL');
  assert.equal(n, 2);
});

test('CIT-102 CA1: um signal já abortado não faz nenhuma chamada ao Asaas', TAG, async () => {
  await semear();
  const asaas = criarAsaasFalso();
  const controlador = new AbortController();
  controlador.abort();
  await ciclo(asaas, AGORA_MS, { signal: controlador.signal });
  assert.deepEqual(asaas.chamadas, []);
});

test('CIT-102 CA1: o abort durante o GET passa o signal ao Asaas e interrompe o ciclo sem contar falha', TAG, async () => {
  for (let i = 0; i < 3; i += 1) await semear();
  const controlador = new AbortController();
  const recebidos = [];
  const asaas = {
    async listarFaturas(_id, opcoes) {
      recebidos.push(opcoes?.signal);
      controlador.abort();
      throw new DOMException('abortado', 'AbortError');
    }
  };
  const resultado = await ciclo(asaas, AGORA_MS, { signal: controlador.signal });
  assert.equal(recebidos.length, 1);
  assert.equal(recebidos[0], controlador.signal);
  assert.equal(resultado.falhas, 0);
});

test('CIT-102 CA1: o close() aborta o GET em andamento e termina logo', TAG, async () => {
  await semear();
  let iniciou;
  const emGet = new Promise((resolver) => { iniciou = resolver; });
  const asaas = {
    listarFaturas(_id, { signal }) {
      iniciou();
      return new Promise((_resolver, rejeitar) => {
        signal.addEventListener('abort', () => rejeitar(new DOMException('abortado', 'AbortError')), { once: true });
      });
    }
  };
  const varredura = iniciarVarreduraFaturas({ pool: banco.app, asaas, log, relogio: () => AGORA_MS, pausaMs: 0 });
  await emGet;
  const inicio = Date.now();
  await varredura.close();
  assert.ok(Date.now() - inicio < 2000, 'o close() devia terminar sem esperar o GET');
});

test('CIT-102 CA1: o laço roda o ciclo mesmo sem aoCiclo (como no worker)', TAG, async () => {
  const assinatura = await semear();
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_sem_gancho')]) });
  const varredura = iniciarVarreduraFaturas({ pool: banco.app, asaas, log, relogio: () => AGORA_MS, pausaMs: 0 });
  const limite = Date.now() + 5000;
  while ((await totais())[1] === 0 && Date.now() < limite) await new Promise((resolver) => setTimeout(resolver, 50));
  await varredura.close();
  assert.deepEqual(await totais(), [1, 1]);
});

test('CIT-102 CA1: duas varreduras simultâneas gravam um único aviso e um único e-mail por fatura', TAG, async () => {
  const assinatura = await semear();
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_conc')]) });
  await Promise.all([ciclo(asaas), ciclo(asaas)]);
  assert.deepEqual(await totais(), [1, 1]);
});

test('CIT-102 CA1: se o pedido do e-mail falha, o aviso é desfeito e a próxima volta tenta de novo', TAG, async () => {
  const assinatura = await semear();
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_rb')]) });
  await banco.admin.query(`CREATE FUNCTION falha_cit102() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha de teste'; END $$`);
  await banco.admin.query('CREATE TRIGGER falha_cit102 BEFORE INSERT ON email_envio FOR EACH ROW EXECUTE FUNCTION falha_cit102()');
  try {
    const resultado = await ciclo(asaas);
    assert.equal(resultado.falhas, 1);
    assert.deepEqual(await totais(), [0, 0], 'a transação inteira volta atrás');
  } finally {
    await banco.admin.query('DROP TRIGGER falha_cit102 ON email_envio');
    await banco.admin.query('DROP FUNCTION falha_cit102()');
  }
  await ciclo(asaas);
  assert.deepEqual(await totais(), [1, 1]);
});

// --- Cancelamento solicitado: a efetivação remove as cobranças a partir de `encerra_em` (2027-01-31) --------------

for (const [rotulo, vencimento, esperado] of [
  ['vence antes de encerra_em avisa', '2027-01-30', [1, 1]],
  ['vence em encerra_em não avisa', '2027-01-31', [0, 0]],
  ['vence depois de encerra_em não avisa', '2027-02-05', [0, 0]]
]) {
  test(`CIT-102 CA1: cancelamento solicitado, fatura que ${rotulo}`, TAG, async () => {
    await umaVolta([fatura('pay_canc', { vencimento })], { semente: { assinaturaEstado: 'cancelamento_solicitado' } });
    assert.deepEqual(await totais(), esperado);
  });
}

test('CIT-102 CA1: cancelamento solicitado sem encerra_em não avisa', TAG, async () => {
  const assinatura = await semear({ assinaturaEstado: 'cancelamento_solicitado' });
  await banco.admin.query('UPDATE assinatura SET encerra_em = NULL WHERE id = $1', [assinatura.assinaturaId]);
  await ciclo(criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_sem')]) }));
  assert.deepEqual(await totais(), [0, 0]);
});

test('CIT-102 CA1: a falha do Asaas vai ao log só com nome e código, sem a mensagem do erro', TAG, async () => {
  const ruim = await semear();
  const erro = new ErroAsaas('http_5xx', 503);
  erro.message = 'SEGREDO-NA-MENSAGEM https://api.asaas.com/v3/x titular@exemplo.test';
  await ciclo(criarAsaasFalso({ [ruim.asaasId]: erro }));
  const alertas = captura.linhas().filter((l) => l.level >= 40);
  assert.ok(alertas.length >= 1, 'a falha deve ir ao log');
  assert.doesNotMatch(captura.texto(), /SEGREDO-NA-MENSAGEM|api\.asaas\.com|titular@exemplo/);
});

test('CIT-102 CA1: o ciclo nunca lança, mesmo com erro de tipo inesperado vindo do Asaas', TAG, async () => {
  const ruim = await semear();
  await assert.doesNotReject(ciclo(criarAsaasFalso({ [ruim.asaasId]: new TypeError('quebrou') })));
});

test('CIT-102 CA1: temMais true gera log de aviso e os itens recebidos são processados', TAG, async () => {
  const assinatura = await semear();
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_mais')], true) });
  await ciclo(asaas);
  assert.deepEqual(await totais(), [1, 1]);
  assert.ok(captura.linhas().some((l) => l.level === 40), 'esperava um log de aviso (warn)');
});

test('CIT-102 CA1: 51 assinaturas com lote 50 -> um ciclo varre as 51, em 2 lotes, sem repetir', TAG, async () => {
  for (let i = 0; i < LOTE + 1; i += 1) await semear();
  const asaas = criarAsaasFalso();
  const resultado = await ciclo(asaas);
  assert.equal(asaas.chamadas.length, LOTE + 1);
  assert.equal(new Set(asaas.chamadas).size, LOTE + 1);
  assert.equal(resultado.lotes, 2);
  await ciclo(asaas);
  assert.equal(asaas.chamadas.length, 2 * (LOTE + 1), 'o ciclo seguinte varre todas de novo');
});

test('CIT-102 CA1: a varredura grava faturas_varridas_em das assinaturas lidas com sucesso', TAG, async () => {
  const assinatura = await semear();
  await ciclo(criarAsaasFalso());
  const { rows: [linha] } = await banco.admin.query('SELECT faturas_varridas_em FROM assinatura WHERE id = $1', [assinatura.assinaturaId]);
  assert.ok(linha.faturas_varridas_em instanceof Date);
});

test('CIT-102 CA1: o laço roda um ciclo ao iniciar, repete a cada intervaloMs e para no close', TAG, async () => {
  const assinatura = await semear();
  const asaas = criarAsaasFalso({ [assinatura.asaasId]: comFaturas(assinatura.asaasId, [fatura('pay_laco')]) });
  let ciclos = 0;
  let aoSegundo;
  const segundo = new Promise((resolver) => { aoSegundo = resolver; });
  const varredura = iniciarVarreduraFaturas({
    pool: banco.app, asaas, log, relogio: () => AGORA_MS, intervaloMs: 20,
    aoCiclo: () => { ciclos += 1; if (ciclos === 2) aoSegundo(); }
  });
  await segundo;
  await varredura.close();
  const depois = ciclos;
  await new Promise((resolver) => setTimeout(resolver, 100));
  assert.equal(ciclos, depois);
  assert.deepEqual(await totais(), [1, 1]);
});

// --- CA3: nada muda no caminho de pagamento (negativo) ----------------------

async function fotoDoPagamento() {
  const pedidos = (await banco.admin.query('SELECT id, estado, dominio_pago_em FROM pedido ORDER BY id')).rows;
  const assinaturas = (await banco.admin.query('SELECT id, estado FROM assinatura ORDER BY id')).rows;
  const eventos = (await banco.admin.query('SELECT count(*)::int AS n FROM evento')).rows[0].n;
  return { pedidos, assinaturas, eventos };
}

test('CIT-102 CA3: voltas com todos os status deixam pedido.estado, dominio_pago_em e assinatura.estado iguais e 0 eventos', TAG, async () => {
  const conta = await semear();
  const dominio = await semear({ dominio: true, estado: 'ativo', dominioPagoEm: '2026-12-01T12:00:00Z' });
  const pendente = await semear({ estado: 'aguardando_pagamento' });
  const status = ['PENDING', 'AWAITING_RISK_ANALYSIS', 'RECEIVED', 'CONFIRMED', 'OVERDUE', 'REFUNDED', 'DELETED'];
  const itens = (asaasId) => comFaturas(asaasId, status.map((s, i) => fatura(`pay_${asaasId}_${i}`, { status: s })));
  const asaas = criarAsaasFalso({
    [conta.asaasId]: itens(conta.asaasId), [dominio.asaasId]: itens(dominio.asaasId), [pendente.asaasId]: itens(pendente.asaasId)
  });
  const antes = await fotoDoPagamento();
  await ciclo(asaas);
  await ciclo(asaas);
  assert.deepEqual(await fotoDoPagamento(), antes);
  assert.equal(antes.eventos, 0);
});

test('CIT-102 CA3: a varredura nunca grava evento pedido_pago nem dominio_pago, mesmo com fatura paga na lista', TAG, async () => {
  await umaVolta([fatura('pay_p1', { status: 'RECEIVED' }), fatura('pay_p2', { status: 'CONFIRMED' }), fatura('pay_p3')]);
  const nomes = (await banco.admin.query('SELECT nome FROM evento')).rows.map((r) => r.nome);
  assert.deepEqual(nomes, []);
});

test('CIT-102 CA3: o pedido aguardando_pagamento continua aguardando_pagamento e sem dominio_pago_em depois da varredura', TAG, async () => {
  const { assinatura } = await umaVolta([fatura('pay_ag1')], { semente: { estado: 'aguardando_pagamento' } });
  const { rows: [pedido] } = await banco.admin.query('SELECT estado, dominio_pago_em FROM pedido WHERE id = $1', [assinatura.pedidoId]);
  assert.equal(pedido.estado, 'aguardando_pagamento');
  assert.equal(pedido.dominio_pago_em, null);
  assert.deepEqual(await totais(), [0, 0]);
});

test('CIT-102 CA3: o pedido pago (ainda sem provisionar) continua pago depois da varredura com fatura PENDING', TAG, async () => {
  const { assinatura } = await umaVolta([fatura('pay_pg1')], { semente: { estado: 'pago' } });
  const { rows: [pedido] } = await banco.admin.query('SELECT estado FROM pedido WHERE id = $1', [assinatura.pedidoId]);
  assert.equal(pedido.estado, 'pago');
  assert.deepEqual(await totais(), [1, 1]);
});
