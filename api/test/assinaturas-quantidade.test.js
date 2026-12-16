// CIT-83: alteração da quantidade de contas da assinatura (`alterarQuantidadeContas`), CA1-CA7,
// CA9 e CA10 (reconciliação na chamada). Serviço com o papel da aplicação, stub HTTP do Asaas,
// trava no Redis de teste e filas falsas que capturam os alertas. Pedidos e assinaturas
// semeados direto (superusuário); datas relativas ao hoje do banco. Dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { registrarAuditoria } from '../src/auditoria/servico.js';
import { criarServicoAssinaturas, travaAlteracaoMs } from '../src/assinaturas/quantidade.js';
import { criarLogger } from '../src/log.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import {
  construirAppTeste, criarCapturaDeLog, criarSessoesTeste, semearContaPainel, semearPedidoPainel,
} from './auxiliares.js';
import { criarStubAsaas, MARCADOR_CORPO } from './stub-asaas.js';

const TAG = { tag: '@CIT-83' };
const ORIGEM_PAINEL = 'http://localhost:4200';
const CONFIG = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] };
const SENHA = 'Senha-de-teste-123';
const NOME_COOKIE = '__Host-citmail_sessao';
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /;
const SUB = 'sub_stub_contas';
const PUT = 'PUT /subscriptions/{id}';
const GET = 'GET /subscriptions/{id}';
const IP = '127.0.0.1';

let ctx;
let stub;
let teste;
let poolApp;
let contaA;
let contaB;
let cookieA;
let filas;
let captura;
let log;
let auditoriaAntes;
const dias = new Map();
const dia = (n) => dias.get(n);

function adaptador() {
  return criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: 'CHAVE-FICTICIA-ASAAS', timeoutMs: 2000 });
}

// Filas falsas: capturam os alertas; `falhar` faz o `add` rejeitar.
function criarFilasFalsas() {
  const estado = { alertas: [], falhar: false };
  return {
    estado,
    alertas: {
      async add(name, data, opts) {
        if (estado.falhar) throw new Error('redis fora');
        estado.alertas.push({ name, data, opts });
      },
    },
  };
}

function servico(opcoes = {}) {
  return criarServicoAssinaturas({ banco: poolApp, asaas: adaptador(), trava: ctx.trava, filas, log, timeoutMs: 1000, ...opcoes });
}

// Pedido `ativo` de A com a assinatura `contas` no valor do retrato (`calcularOrcamento`) e o mesmo
// `value` no stub, `nextDueDate` em hoje + 30. `valorCentavos` sobrescreve o valor gravado.
async function semear({
  ciclo = 'mensal', contas = { '25gb': 1 }, addons = {}, estado = 'ativa', pedidoEstado = 'ativo', tipo = 'contas',
  valorCentavos, clienteId = contaA.clienteId,
} = {}) {
  const orcamento = calcularOrcamento({ ciclo, contas, addons });
  const valor = valorCentavos ?? orcamento.totais.recorrente_ciclo_centavos;
  const { pedidoId, assinaturaIds } = await semearPedidoPainel(teste.pool, {
    clienteId,
    estado: pedidoEstado,
    ciclo,
    itens: { itens: orcamento.itens, avulsos: [] },
    assinaturas: [{ tipo, asaasId: SUB, estado, valorCentavos: valor }],
  });
  stub.semearAssinatura({ id: SUB, externalReference: `pedido:${pedidoId}:${tipo}`, nextDueDate: dia(30), value: valor / 100 });
  return { pedidoId, assinaturaId: assinaturaIds[tipo], valor };
}

function entrada(assinaturaId, sobrescritas = {}) {
  return {
    clienteId: contaA.clienteId,
    assinaturaId,
    tipo: '25gb',
    quantidade: 2,
    quantidadeEsperada: 1,
    autor: { tipo: 'cliente', id: contaA.contaId },
    ip: IP,
    requestId: 'req-cit-83',
    ...sobrescritas,
  };
}

async function valorDaAssinatura(id) {
  return (await teste.pool.query('SELECT valor_centavos FROM assinatura WHERE id = $1', [id])).rows[0].valor_centavos;
}

async function quantidades(id) {
  const { rows } = await teste.pool.query(
    'SELECT tipo, quantidade FROM assinatura_quantidade WHERE assinatura_id = $1 ORDER BY tipo', [id],
  );
  return Object.fromEntries(rows.map((r) => [r.tipo, r.quantidade]));
}

async function alteracoes(id) {
  return (await teste.pool.query(
    `SELECT id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos, versao_tabela, autor_tipo, autor_id, estado,
            falha_motivo, concluida_em, alertado_em, geracao
       FROM assinatura_alteracao WHERE assinatura_id = $1 ORDER BY criado_em, id`,
    [id],
  )).rows;
}

async function auditorias() {
  return (await teste.pool.query(
    `SELECT autor_tipo, autor_id, acao, alvo_tipo, alvo_id, resultado, host(ip) AS ip, request_id, detalhes
       FROM auditoria WHERE acao = 'assinatura_alterada' AND id > $1 ORDER BY id`,
    [auditoriaAntes],
  )).rows;
}

async function semTrava() {
  assert.equal(await ctx.redis.exists(`${ctx.prefixo}:trava:cancelamento:${contaA.clienteId}`), 0, 'a trava foi liberada');
}

// Nada mudou: valor, nenhuma linha de quantidade nem alteração, nenhuma auditoria nem chamada ao Asaas.
async function nadaGravado(assinaturaId, valor) {
  assert.equal(await valorDaAssinatura(assinaturaId), valor);
  assert.deepStrictEqual(await quantidades(assinaturaId), {});
  assert.equal((await alteracoes(assinaturaId)).length, 0);
  assert.equal((await auditorias()).length, 0);
  assert.equal(stub.chamadas.length, 0, 'sem Asaas');
}

// Alteração pendente semeada (superusuário), como deixada por uma chamada interrompida.
async function semearPendente(assinaturaId, { tipo = '5gb', de = 4, para = 5, anterior = 4000, novo = 4750, recuo = '0 seconds' } = {}) {
  const { rows: [linha] } = await teste.pool.query(
    `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                       versao_tabela, autor_tipo, autor_id, criado_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'cliente', $8, now() - $9::interval) RETURNING id`,
    [assinaturaId, tipo, de, para, anterior, novo, VERSAO, contaA.contaId, recuo],
  );
  return linha.id;
}

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  teste = await construirAppTeste({
    sobrescritasConfig: CONFIG,
    asaas: adaptador(),
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
  const { rows: [{ banco }] } = await teste.pool.query('SELECT current_database() AS banco');
  poolApp = new Pool({ connectionString: teste.pool.options.connectionString, max: 4, options: `-c role=${banco}_aplicacao` });
  const { rows } = await teste.pool.query(
    `SELECT n, to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + n, 'YYYY-MM-DD') AS data
       FROM unnest(ARRAY[0, 10, 30]) AS n`,
  );
  for (const { n, data } of rows) dias.set(n, data);
  contaA = await semearContaPainel(teste.pool, { email: 'titular@exemplo.com.br', senha: SENHA });
  contaB = await semearContaPainel(teste.pool, { email: 'empresa@exemplo.com.br', senha: SENHA });
  const login = await teste.app.inject({
    method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL },
    payload: { email: 'titular@exemplo.com.br', senha: SENHA },
  });
  assert.equal(login.statusCode, 204);
  cookieA = COOKIE.exec(login.headers['set-cookie'])[1];
});

after(async () => {
  await poolApp?.end();
  await teste?.fechar();
  await ctx?.fechar();
  await stub?.fechar();
});

async function limpar() {
  await ctx.limparLimites();
  await ctx.limparTravas();
  stub.limpar();
  await teste.pool.query('TRUNCATE assinatura_alteracao, assinatura_quantidade');
  await teste.pool.query('DELETE FROM assinatura');
  await teste.pool.query('DELETE FROM pedido_dominio');
  await teste.pool.query('DELETE FROM pedido');
  await teste.pool.query('DELETE FROM solicitacao_cancelamento');
  // A auditoria é só de inclusão: os casos leem só as linhas novas.
  auditoriaAntes = (await teste.pool.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
  filas = criarFilasFalsas();
  captura = criarCapturaDeLog();
  log = criarLogger({ level: 'info', stream: captura.stream });
}

beforeEach(limpar);

// ---------------------------------------------------------------------------
// CA1-CA3: valor recalculado e escrito no Asaas
// ---------------------------------------------------------------------------

test('CIT-83 CA1: 25 GB 1 → 2 atualiza o Asaas, o valor, a quantidade, a alteração e a auditoria; 2 → 1 volta', TAG, async () => {
  const { assinaturaId } = await semear();
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId));
  assert.deepStrictEqual(resposta, {
    status: 200,
    corpo: {
      alterada: true, assinatura_id: assinaturaId, tipo: '25gb', de: 1, para: 2,
      valor_anterior_centavos: 1600, valor_novo_centavos: 3200, proximo_vencimento: dia(30),
    },
  });
  const puts = stub.chamadasDe(PUT);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].caminho, `/subscriptions/${SUB}`);
  assert.deepStrictEqual(puts[0].corpo, { value: 32, updatePendingPayments: false });
  assert.equal(await valorDaAssinatura(assinaturaId), 3200);
  assert.deepStrictEqual(await quantidades(assinaturaId), { '25gb': 2 });
  const [alteracao, ...outras] = await alteracoes(assinaturaId);
  assert.equal(outras.length, 0);
  assert.ok(alteracao.concluida_em instanceof Date);
  assert.deepStrictEqual({ ...alteracao, id: undefined, concluida_em: undefined }, {
    id: undefined, tipo: '25gb', de: 1, para: 2, valor_anterior_centavos: 1600, valor_novo_centavos: 3200, versao_tabela: VERSAO,
    autor_tipo: 'cliente', autor_id: contaA.contaId, estado: 'aplicada', falha_motivo: null, concluida_em: undefined,
    alertado_em: null, geracao: 0,
  });
  assert.deepStrictEqual(await auditorias(), [{
    autor_tipo: 'cliente', autor_id: contaA.contaId, acao: 'assinatura_alterada', alvo_tipo: 'assinatura', alvo_id: assinaturaId,
    resultado: 'sucesso', ip: IP, request_id: 'req-cit-83',
    detalhes: { tipo: '25gb', de: 1, para: 2, valor_anterior_centavos: 1600, valor_novo_centavos: 3200 },
  }]);
  assert.equal(filas.estado.alertas.length, 0);
  await semTrava();
  assert.ok(!captura.texto().includes(SUB), 'id do Asaas fora do log');

  const volta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { quantidade: 1, quantidadeEsperada: 2 }));
  assert.equal(volta.status, 200);
  assert.equal(volta.corpo.valor_novo_centavos, 1600);
  assert.equal(await valorDaAssinatura(assinaturaId), 1600);
  assert.deepStrictEqual(await quantidades(assinaturaId), { '25gb': 1 });
  assert.equal(stub.assinatura(SUB).value, 16);
});

test('CIT-83 CA2: volume no mensal: 5 GB 4 → 5 → 4; 25 GB e 50 GB × 5; com talk 2', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  const sobe = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(sobe.corpo.valor_anterior_centavos, 4000);
  assert.equal(sobe.corpo.valor_novo_centavos, 4750);
  assert.deepStrictEqual(stub.chamadasDe(PUT).at(-1).corpo, { value: 47.5, updatePendingPayments: false });
  const desce = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 4, quantidadeEsperada: 5 }));
  assert.equal(desce.corpo.valor_novo_centavos, 4000);
  assert.deepStrictEqual(stub.chamadasDe(PUT).at(-1).corpo, { value: 40, updatePendingPayments: false });

  for (const [tipo, esperado] of [['25gb', 7600], ['50gb', 11875]]) {
    await limpar();
    const { assinaturaId: id } = await semear({ contas: { [tipo]: 4 } });
    const resposta = await servico().alterarQuantidadeContas(entrada(id, { tipo, quantidade: 5, quantidadeEsperada: 4 }));
    assert.equal(resposta.corpo.valor_novo_centavos, esperado, tipo);
    assert.equal(stub.chamadasDe(PUT)[0].corpo.value, esperado / 100, tipo);
  }

  await limpar();
  const { assinaturaId: comTalk } = await semear({ contas: { '5gb': 4 }, addons: { talk: 2 } });
  const resposta = await servico().alterarQuantidadeContas(entrada(comTalk, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(resposta.corpo.valor_anterior_centavos, 4940);
  assert.equal(resposta.corpo.valor_novo_centavos, 5690);
  assert.deepStrictEqual(stub.chamadasDe(PUT)[0].corpo, { value: 56.9, updatePendingPayments: false });
});

test('CIT-83 CA3: anual sem volume, só os 20%: 5 GB 4 → 5 e com talk 2', TAG, async () => {
  const { assinaturaId } = await semear({ ciclo: 'anual', contas: { '5gb': 4 } });
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(resposta.status, 200);
  assert.equal(resposta.corpo.valor_anterior_centavos, 38400);
  assert.equal(resposta.corpo.valor_novo_centavos, 48000);
  assert.deepStrictEqual(stub.chamadasDe(PUT)[0].corpo, { value: 480, updatePendingPayments: false });

  await limpar();
  const { assinaturaId: comTalk } = await semear({ ciclo: 'anual', contas: { '5gb': 4 }, addons: { talk: 2 } });
  const comAddon = await servico().alterarQuantidadeContas(entrada(comTalk, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(comAddon.corpo.valor_anterior_centavos, 49680);
  assert.equal(comAddon.corpo.valor_novo_centavos, 59280);
  assert.deepStrictEqual(stub.chamadasDe(PUT)[0].corpo, { value: 592.8, updatePendingPayments: false });
});

// ---------------------------------------------------------------------------
// CA4: a cobrança já gerada mantém o valor; a seguinte vem com o novo
// ---------------------------------------------------------------------------

test('CIT-83 CA4: a PENDING já gerada continua 40,00; a seguinte (gerarCobranca) vem com 47,50; controle com updatePendingPayments: true', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  stub.semearCobranca({ assinaturaId: SUB, id: 'pay_stub_pendente', status: 'PENDING', value: 40, dateCreated: dia(0), dueDate: dia(10) });
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(resposta.status, 200);
  assert.equal(stub.cobrancasDe(SUB).find((c) => c.id === 'pay_stub_pendente').value, 40);
  const seguinte = stub.gerarCobranca(SUB, dia(30));
  assert.equal(stub.cobrancasDe(SUB).find((c) => c.id === seguinte).value, 47.5);

  // Controle: o stub atualiza a PENDING quando o corpo pede.
  const controle = await fetch(`${stub.baseUrl}/subscriptions/${SUB}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 50, updatePendingPayments: true }),
  });
  assert.equal(controle.status, 200);
  await controle.text();
  assert.equal(stub.cobrancasDe(SUB).find((c) => c.id === 'pay_stub_pendente').value, 50);
});

// ---------------------------------------------------------------------------
// CA5: falha do Asaas → pendente com alerta ou falhou; nunca divergente sem registro
// ---------------------------------------------------------------------------

async function conferirPendente(assinaturaId, codigo, valor) {
  assert.equal(await valorDaAssinatura(assinaturaId), valor, 'valor intacto');
  assert.deepStrictEqual(await quantidades(assinaturaId), {}, 'quantidades intactas');
  const [alteracao, ...outras] = await alteracoes(assinaturaId);
  assert.equal(outras.length, 0);
  assert.equal(alteracao.estado, 'pendente');
  assert.equal(alteracao.concluida_em, null);
  assert.ok(alteracao.alertado_em instanceof Date, 'alertado_em preenchido');
  assert.deepStrictEqual(filas.estado.alertas, [{
    name: 'assinatura',
    data: { tipo: 'assinatura', codigo, alteracaoId: alteracao.id, assinaturaId },
    opts: { jobId: `alerta-assinatura-${codigo}-${alteracao.id}-1` },
  }]);
  assert.equal((await auditorias()).length, 0);
  await semTrava();
}

test('CIT-83 CA5: PUT com 500, 429 ou sem resposta → 503 asaas_indisponivel, pendente com alerta, valor intacto, trava liberada', TAG, async () => {
  for (const comportamento of [{ status: 500 }, { status: 429 }, { semResposta: true }]) {
    await limpar();
    const { assinaturaId, valor } = await semear();
    stub.definir(PUT, comportamento);
    const resposta = await servico({ timeoutMs: 200 }).alterarQuantidadeContas(entrada(assinaturaId));
    assert.deepStrictEqual(resposta, { status: 503, corpo: { erro: 'asaas_indisponivel' } }, JSON.stringify(comportamento));
    await conferirPendente(assinaturaId, 'asaas_indisponivel', valor);
    assert.ok(!captura.texto().includes(MARCADOR_CORPO));
  }
});

test('CIT-83 CA5: PUT 400 → 502 asaas_recusou, falhou (http_4xx), sem alerta; 404 → falhou (nao_encontrada) com alerta assinatura_inativa', TAG, async () => {
  const { assinaturaId, valor } = await semear();
  stub.definir(PUT, { status: 400 });
  assert.deepStrictEqual(await servico().alterarQuantidadeContas(entrada(assinaturaId)), { status: 502, corpo: { erro: 'asaas_recusou' } });
  let [alteracao] = await alteracoes(assinaturaId);
  assert.equal(alteracao.estado, 'falhou');
  assert.equal(alteracao.falha_motivo, 'http_4xx');
  assert.ok(alteracao.concluida_em instanceof Date);
  assert.equal(filas.estado.alertas.length, 0);
  assert.equal(await valorDaAssinatura(assinaturaId), valor);
  await semTrava();

  await limpar();
  const { assinaturaId: outra } = await semear();
  stub.definir(PUT, { status: 404 });
  assert.deepStrictEqual(await servico().alterarQuantidadeContas(entrada(outra)), { status: 502, corpo: { erro: 'asaas_recusou' } });
  [alteracao] = await alteracoes(outra);
  assert.equal(alteracao.estado, 'falhou');
  assert.equal(alteracao.falha_motivo, 'nao_encontrada');
  assert.deepStrictEqual(filas.estado.alertas.map((a) => a.data.codigo), ['assinatura_inativa']);
});

test('CIT-83 CA5: resposta do PUT com outro value → pendente com alerta resposta_invalida', TAG, async () => {
  const { assinaturaId, valor } = await semear();
  stub.definir(PUT, { status: 200, corpo: { id: SUB, value: 16, nextDueDate: dia(30) } });
  assert.deepStrictEqual(await servico().alterarQuantidadeContas(entrada(assinaturaId)), { status: 503, corpo: { erro: 'asaas_indisponivel' } });
  await conferirPendente(assinaturaId, 'resposta_invalida', valor);
});

test('CIT-83 CA5: auditoria que lança depois do PUT → 503 alteracao_nao_concluida, ROLLBACK, pendente com alerta banco_apos_asaas', TAG, async () => {
  const { assinaturaId, valor } = await semear();
  const auditoria = async () => { throw new Error('auditoria fora'); };
  const resposta = await servico({ auditoria }).alterarQuantidadeContas(entrada(assinaturaId));
  assert.deepStrictEqual(resposta, { status: 503, corpo: { erro: 'alteracao_nao_concluida' } });
  assert.equal(stub.chamadasDe(PUT).length, 1);
  await conferirPendente(assinaturaId, 'banco_apos_asaas', valor);
});

// ---------------------------------------------------------------------------
// CA6 e CA7: recusas sem Asaas e sem linha
// ---------------------------------------------------------------------------

test('CIT-83 CA6: abaixo do mínimo, total zero, acima do teto e add-on acima do teto → 400 com os campos', TAG, async () => {
  const casos = [
    [{ contas: { '5gb': 2 } }, { tipo: '5gb', quantidade: 1, quantidadeEsperada: 2 }, ['contas.5gb']],
    [{ contas: { '25gb': 1 } }, { tipo: '25gb', quantidade: 0, quantidadeEsperada: 1 }, ['contas']],
    [{ contas: { '25gb': 1 } }, { tipo: '25gb', quantidade: 501, quantidadeEsperada: 1 }, ['quantidade']],
    [{ contas: { '5gb': 5 }, addons: { talk: 5 } }, { tipo: '5gb', quantidade: 4, quantidadeEsperada: 5 }, ['addons.talk']],
  ];
  for (const [semeadura, sobrescritas, campos] of casos) {
    await limpar();
    const { assinaturaId, valor } = await semear(semeadura);
    const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, sobrescritas));
    assert.deepStrictEqual(resposta, { status: 400, corpo: { erro: 'dados_invalidos', campos } }, JSON.stringify(sobrescritas));
    await nadaGravado(assinaturaId, valor);
  }
});

test('CIT-83 CA7: posse, estado, tipo, pedido, valor, esperada e no-op, sem Asaas e sem linha', TAG, async () => {
  const casos = [
    [{}, { clienteId: contaB.clienteId }, 404, { erro: 'assinatura_inexistente' }],
    [{ estado: 'cancelamento_solicitado' }, {}, 409, { erro: 'cancelamento_solicitado' }],
    [{ estado: 'cancelada' }, {}, 409, { erro: 'assinatura_inativa' }],
    [{ tipo: 'dominios', ciclo: 'anual' }, {}, 409, { erro: 'assinatura_de_dominios' }],
    [{ pedidoEstado: 'pago' }, {}, 409, { erro: 'pedido_nao_ativo' }],
    [{ valorCentavos: 1700 }, {}, 409, { erro: 'valor_divergente' }],
    [{}, { quantidadeEsperada: 3 }, 409, { erro: 'quantidade_divergente', atual: 1 }],
    [{}, { quantidade: 1 }, 200, { alterada: false }],
  ];
  for (const [semeadura, sobrescritas, status, corpo] of casos) {
    await limpar();
    const { assinaturaId, valor } = await semear(semeadura);
    const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, sobrescritas));
    assert.deepStrictEqual(resposta, { status, corpo }, JSON.stringify(semeadura));
    await nadaGravado(assinaturaId, valor);
  }
  // Entrada fora do formato: 400 antes de qualquer leitura.
  const resposta = await servico().alterarQuantidadeContas({
    clienteId: 'x', assinaturaId: 'y', tipo: '1tb', quantidade: -1, quantidadeEsperada: 1.5, autor: { tipo: 'cliente', id: 'z' },
  });
  assert.deepStrictEqual(resposta, {
    status: 400,
    corpo: { erro: 'dados_invalidos', campos: ['clienteId', 'assinaturaId', 'tipo', 'quantidade', 'quantidadeEsperada', 'autor'] },
  });
  const semIp = await servico().alterarQuantidadeContas(entrada('00000000-0000-4000-8000-000000000001', { ip: undefined }));
  assert.deepStrictEqual(semIp, { status: 400, corpo: { erro: 'dados_invalidos', campos: ['ip'] } });
});

test('CIT-83: sem adaptador do Asaas → 503 asaas_indisponivel, sem linha', TAG, async () => {
  const { assinaturaId, valor } = await semear();
  const resposta = await servico({ asaas: undefined }).alterarQuantidadeContas(entrada(assinaturaId));
  assert.deepStrictEqual(resposta, { status: 503, corpo: { erro: 'asaas_indisponivel' } });
  await nadaGravado(assinaturaId, valor);
});

// ---------------------------------------------------------------------------
// CA9: materialização, concorrência e trava compartilhada com o cancelamento
// ---------------------------------------------------------------------------

test('CIT-83 CA9: 50 GB 0 → 1 com 5 GB 4 materializa as quantidades; 25 GB 1 → 0 com 5 GB 4', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '50gb', quantidade: 1, quantidadeEsperada: 0 }));
  assert.equal(resposta.status, 200);
  assert.equal(resposta.corpo.valor_novo_centavos, 6500);
  assert.deepStrictEqual(await quantidades(assinaturaId), { '50gb': 1, '5gb': 4 });

  await limpar();
  const { assinaturaId: outra } = await semear({ contas: { '5gb': 4, '25gb': 1 } });
  const desce = await servico().alterarQuantidadeContas(entrada(outra, { tipo: '25gb', quantidade: 0, quantidadeEsperada: 1 }));
  assert.equal(desce.status, 200);
  assert.equal(desce.corpo.valor_novo_centavos, 4000);
  assert.deepStrictEqual(await quantidades(outra), { '25gb': 0, '5gb': 4 });
});

test('CIT-83 CA9: durante o PUT (sem transação aberta), a 2ª alteração e o cancelamento do mesmo cliente recebem 409', TAG, async () => {
  const { assinaturaId } = await semear();
  stub.definir(PUT, { atrasoMs: 300 });
  const primeira = servico().alterarQuantidadeContas(entrada(assinaturaId));
  await stub.esperarChamada(PUT);

  const { rows: [{ abertas }] } = await teste.pool.query(
    `SELECT count(*)::int AS abertas FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
  );
  assert.equal(abertas, 0, 'nenhuma transação aberta durante o PUT');
  assert.deepStrictEqual(await servico().alterarQuantidadeContas(entrada(assinaturaId)), {
    status: 409, corpo: { erro: 'alteracao_em_andamento' },
  });
  const cancelamento = await teste.app.inject({
    method: 'POST', url: '/api/painel/cancelamento', headers: { origin: ORIGEM_PAINEL }, payload: { motivo: 'preco' },
    cookies: { [NOME_COOKIE]: cookieA },
  });
  assert.equal(cancelamento.statusCode, 409, cancelamento.body);
  assert.deepStrictEqual(cancelamento.json(), { erro: 'cancelamento_em_andamento' });

  assert.equal((await primeira).status, 200);
  assert.equal(stub.chamadasDe(PUT).length, 1);
  assert.deepStrictEqual((await alteracoes(assinaturaId)).map((a) => a.estado), ['aplicada']);
  await semTrava();
});

test('CIT-83 CA9: trava cancelamento pré-gravada → 409 alteracao_em_andamento; Redis fora do ar → 503 sessao_indisponivel', TAG, async () => {
  const { assinaturaId, valor } = await semear();
  const chave = `${ctx.prefixo}:trava:cancelamento:${contaA.clienteId}`;
  await ctx.redis.set(chave, 'de-outro', 'PX', 60000);
  assert.deepStrictEqual(await servico().alterarQuantidadeContas(entrada(assinaturaId)), {
    status: 409, corpo: { erro: 'alteracao_em_andamento' },
  });
  assert.equal(await ctx.redis.get(chave), 'de-outro', 'a trava alheia continua');
  await nadaGravado(assinaturaId, valor);

  const trava = { pronto: () => false };
  assert.deepStrictEqual(await servico({ trava }).alterarQuantidadeContas(entrada(assinaturaId)), {
    status: 503, corpo: { erro: 'sessao_indisponivel' },
  });
  assert.equal(travaAlteracaoMs(8000), 72000);
});

// ---------------------------------------------------------------------------
// CA10: reconciliação da pendente na chamada
// ---------------------------------------------------------------------------

test('CIT-83 CA10: pendente com o Asaas já no valor novo → aplicada (auditoria do sistema); a chamada vê atual 5', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  const pendenteId = await semearPendente(assinaturaId);
  stub.assinatura(SUB).value = 47.5;
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 6, quantidadeEsperada: 4 }));
  assert.deepStrictEqual(resposta, { status: 409, corpo: { erro: 'quantidade_divergente', atual: 5 } });
  assert.deepStrictEqual(stub.rotulos(), [GET]);
  const [alteracao] = await alteracoes(assinaturaId);
  assert.equal(alteracao.id, pendenteId);
  assert.equal(alteracao.estado, 'aplicada');
  assert.equal(await valorDaAssinatura(assinaturaId), 4750);
  assert.deepStrictEqual(await quantidades(assinaturaId), { '5gb': 5 });
  const [auditoria] = await auditorias();
  assert.equal(auditoria.autor_tipo, 'sistema');
  assert.equal(auditoria.autor_id, null);
  assert.deepStrictEqual(auditoria.detalhes, {
    tipo: '5gb', de: 4, para: 5, valor_anterior_centavos: 4000, valor_novo_centavos: 4750,
    alteracao_id: pendenteId, autor_original_tipo: 'cliente', autor_original_id: contaA.contaId,
  });
  await semTrava();
});

test('CIT-83 CA10: pendente com o Asaas no valor anterior → falhou (nao_aplicada) e a chamada segue (200)', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  await semearPendente(assinaturaId);
  const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.equal(resposta.status, 200);
  assert.equal(resposta.corpo.valor_novo_centavos, 4750);
  assert.deepStrictEqual((await alteracoes(assinaturaId)).map((a) => [a.estado, a.falha_motivo]), [['falhou', 'nao_aplicada'], ['aplicada', null]]);
  assert.equal(await valorDaAssinatura(assinaturaId), 4750);
});

test('CIT-83 CA10: pendente com valor desconhecido, GET 500 ou assinatura removida no Asaas → continua pendente', TAG, async () => {
  const casos = [
    [() => { stub.assinatura(SUB).value = 33; }, 409, 'alteracao_pendente', ['valor_desconhecido']],
    [() => stub.definir(GET, { status: 500 }), 503, 'asaas_indisponivel', []],
    [() => { stub.assinatura(SUB).deleted = true; }, 409, 'alteracao_pendente', ['assinatura_inativa']],
  ];
  for (const [preparar, status, erro, alertas] of casos) {
    await limpar();
    const { assinaturaId, valor } = await semear({ contas: { '5gb': 4 } });
    const pendenteId = await semearPendente(assinaturaId);
    preparar();
    const resposta = await servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
    assert.deepStrictEqual(resposta, { status, corpo: { erro } }, erro);
    assert.equal(stub.chamadasDe(PUT).length, 0);
    assert.deepStrictEqual((await alteracoes(assinaturaId)).map((a) => [a.id, a.estado]), [[pendenteId, 'pendente']]);
    assert.equal(await valorDaAssinatura(assinaturaId), valor);
    assert.deepStrictEqual(filas.estado.alertas.map((a) => a.data.codigo), alertas);
    for (const alerta of filas.estado.alertas) {
      assert.equal(alerta.opts.jobId, `alerta-assinatura-${alerta.data.codigo}-${pendenteId}-1`);
    }
    await semTrava();
  }
});

test('CIT-83: auditoria real com IP do cliente; a pendente concorrente pelo índice vira 409 alteracao_pendente', TAG, async () => {
  const { assinaturaId } = await semear();
  // Uma pendente criada depois da releitura (corrida): o INSERT recebe 23505.
  let inseriu = false;
  const banco = {
    query: async (sql, parametros) => {
      if (!inseriu && sql.includes('INSERT INTO assinatura_alteracao')) {
        inseriu = true;
        await semearPendente(assinaturaId, { tipo: '25gb', de: 1, para: 3, anterior: 1600, novo: 4800 });
      }
      return poolApp.query(sql, parametros);
    },
    connect: () => poolApp.connect(),
  };
  const resposta = await servico({ banco, auditoria: registrarAuditoria }).alterarQuantidadeContas(entrada(assinaturaId));
  assert.deepStrictEqual(resposta, { status: 409, corpo: { erro: 'alteracao_pendente' } });
  assert.equal(stub.chamadasDe(PUT).length, 0);
});

test('CIT-83 CA10: 2ª chamada com o valor ainda desconhecido não realerta nem regrava alertado_em', TAG, async () => {
  const { assinaturaId } = await semear({ contas: { '5gb': 4 } });
  const pendenteId = await semearPendente(assinaturaId);
  stub.assinatura(SUB).value = 33;
  const chamar = () => servico().alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 5, quantidadeEsperada: 4 }));
  assert.deepStrictEqual(await chamar(), { status: 409, corpo: { erro: 'alteracao_pendente' } });
  const [primeira] = await alteracoes(assinaturaId);
  assert.equal(primeira.geracao, 1);
  assert.ok(primeira.alertado_em instanceof Date);

  assert.deepStrictEqual(await chamar(), { status: 409, corpo: { erro: 'alteracao_pendente' } });
  const [segunda] = await alteracoes(assinaturaId);
  assert.equal(segunda.geracao, 1);
  assert.equal(segunda.alertado_em.getTime(), primeira.alertado_em.getTime(), 'alertado_em não é regravado');
  assert.deepStrictEqual(filas.estado.alertas.map((a) => a.opts.jobId), [`alerta-assinatura-valor_desconhecido-${pendenteId}-1`]);
});

test('CIT-83 CA10: falha do banco ao concluir a pendente reconciliada → 503 alteracao_indisponivel, continua pendente', TAG, async () => {
  const { assinaturaId, valor } = await semear({ contas: { '5gb': 4 } });
  const pendenteId = await semearPendente(assinaturaId);
  stub.assinatura(SUB).value = 47.5;
  const auditoria = async () => { throw new Error('auditoria fora'); };
  const resposta = await servico({ auditoria }).alterarQuantidadeContas(entrada(assinaturaId, { tipo: '5gb', quantidade: 6, quantidadeEsperada: 4 }));
  assert.deepStrictEqual(resposta, { status: 503, corpo: { erro: 'alteracao_indisponivel' } });
  assert.deepStrictEqual((await alteracoes(assinaturaId)).map((a) => [a.id, a.estado]), [[pendenteId, 'pendente']]);
  assert.equal(await valorDaAssinatura(assinaturaId), valor);
  assert.equal(stub.chamadasDe(PUT).length, 0);
  await semTrava();
});
