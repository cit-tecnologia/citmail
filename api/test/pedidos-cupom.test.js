// CIT-100 (CA0, CA3): cupom em `POST /api/pedidos`. Banco temporário migrado, com o pool da aplicação no papel
// `<banco>_aplicacao` (só SELECT em `cupom`, INSERT nas 2 colunas novas do pedido) e um adaptador do Asaas falso que
// registra as chamadas em ordem. Cupons fictícios inseridos pelo dono: PROMO030, PROMO010 (não vantajoso no Cenário M),
// VENCIDO1, ESGOTADO (limite 1, já usado) e CORRIDA1 (limite 1). Cenário M = 2× 5 GB mensal (normal 2000).
// O Asaas falso modela as cobranças: a 1ª nasce com o valor da assinatura no POST e as seguintes, com o valor atual.
// Contrato assumido:
// - flag `config.cupomHabilitado` por `criarConfigTeste`; ligada, o corpo do pedido aceita `cupom` (texto) e nenhum
//   campo de valor (`desconto_centavos`, `primeira_fatura_centavos`);
// - com cupom aplicado, `criarAssinatura({ valorCentavos: 1646, ... })` e logo depois `atualizarValorAssinatura(id, 2000)`;
//   `pedido.cupom_id` e `primeira_fatura_contas_centavos` gravados, `assinatura.valor_centavos = 2000`;
// - cupom recusado na revalidação: 409 `{ erro: 'cupom_invalido', motivo }`, sem Asaas e sem linha em `pedido`;
// - na retomada, a assinatura achada passa por `consultarAssinatura` e só é atualizada se o valor difere do cheio.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { construirApp } from '../src/app.js';
import { ErroAsaas } from '../src/asaas/cliente.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import { tipoPessoa } from '../src/pedidos/documento.js';
import { VERSAO_PRIVACIDADE, VERSAO_TERMOS } from '../src/pedidos/aceite.js';
import { criarCapturaDeLog, criarConfigTeste, limitadorPermissivo } from './auxiliares.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-100' };
const AGORA = new Date('2026-12-15T12:00:00-03:00');

let banco;
let app;
let appRetomada;
let appSemFlag;
let asaas;
const cupons = {};

// Adaptador falso: estado em memória (assinaturas por referência) e registro das chamadas em ordem.
function criarAsaasFalso() {
  const estado = {
    chamadas: [],
    assinaturas: new Map(),
    falhaNoPut: null,
    valorConsultado: null,
    falhaNaRemocao: null,
    consultasSemCobranca: 0, // quantas consultas a cobrança leva para aparecer depois do POST
    alterarCobrancas: null, // (itens) => itens, para respostas fora do esperado
  };
  let sequencia = 0;
  const registra = (nome, dados = {}) => estado.chamadas.push({ nome, ...dados });
  return {
    estado,
    limpar() {
      estado.chamadas.length = 0;
      estado.assinaturas.clear();
      estado.falhaNoPut = null;
      estado.valorConsultado = null;
      estado.falhaNaRemocao = null;
      estado.consultasSemCobranca = 0;
      estado.alterarCobrancas = null;
    },
    // Próximo ciclo: cobrança com o valor atual da assinatura.
    gerarCobranca(id) {
      const assinatura = estado.assinaturas.get(id);
      assinatura.cobrancas.push({ id: `pay_${id}_${assinatura.cobrancas.length + 1}`, subscription: id, valorCentavos: assinatura.valorCentavos });
    },
    async listarFaturas(id) {
      registra('listarFaturas', { id });
      if (estado.consultasSemCobranca > 0) {
        estado.consultasSemCobranca -= 1;
        return { itens: [], temMais: false };
      }
      const itens = estado.assinaturas.get(id).cobrancas.map((c) => ({ ...c }));
      return { itens: estado.alterarCobrancas ? estado.alterarCobrancas(itens) : itens, temMais: false };
    },
    async buscarClientePorDocumento() { registra('buscarCliente'); return null; },
    async criarCliente() { registra('criarCliente'); sequencia += 1; return `cus_ficticio_${sequencia}`; },
    async listarAssinaturasPorReferencia(referencia) {
      registra('listarAssinaturas', { referencia });
      return [...estado.assinaturas.entries()].filter(([, a]) => a.referencia === referencia).map(([id]) => id);
    },
    async criarAssinatura({ valorCentavos, ciclo, referencia }) {
      sequencia += 1;
      const id = `sub_ficticio_${sequencia}`;
      registra('criarAssinatura', { id, valorCentavos, ciclo, referencia });
      estado.assinaturas.set(id, { referencia, valorCentavos, cobrancas: [] });
      this.gerarCobranca(id);
      return id;
    },
    async atualizarValorAssinatura(id, valorCentavos) {
      registra('atualizarValorAssinatura', { id, valorCentavos });
      if (estado.falhaNoPut) throw estado.falhaNoPut;
      const assinatura = estado.assinaturas.get(id);
      if (assinatura) assinatura.valorCentavos = valorCentavos;
      return { proximoVencimento: '2026-12-18' };
    },
    async consultarAssinatura(id) {
      registra('consultarAssinatura', { id });
      return { proximoVencimento: '2026-12-18', valorCentavos: estado.valorConsultado ?? estado.assinaturas.get(id).valorCentavos };
    },
    async urlPrimeiraFatura(id) { registra('urlPrimeiraFatura', { id }); return `https://pagamento.exemplo.test/${id}`; },
    async removerAssinatura(id) {
      registra('removerAssinatura', { id });
      if (estado.falhaNaRemocao) throw estado.falhaNaRemocao;
      estado.assinaturas.delete(id);
    },
  };
}

function montarApp(config, pedidos = {}) {
  const captura = criarCapturaDeLog();
  return construirApp(criarConfigTeste({ databaseUrl: banco.url, asaasTimeoutMs: 1000, ...config }), {
    pool: banco.app,
    logStream: captura.stream,
    asaas,
    pedidos: { agora: () => AGORA, limitador: limitadorPermissivo, esperasCobrancaMs: [5, 5, 5], ...pedidos },
  });
}

async function semearCupom({ codigo, tipo = 'percentual', valor = 30, validoAte = null, limite = null }) {
  const { rows } = await banco.admin.query(
    'INSERT INTO cupom (codigo, tipo, valor, valido_ate, limite_usos) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [codigo, tipo, valor, validoAte, limite]
  );
  cupons[codigo] = rows[0].id;
  return rows[0].id;
}

before(async () => {
  banco = await criarBancoWebhook();
  asaas = criarAsaasFalso();
  app = montarApp({ cupomHabilitado: true });
  appRetomada = montarApp({ cupomHabilitado: true }, { prazoCriandoMs: 0 });
  appSemFlag = montarApp({});
  await semearCupom({ codigo: 'PROMO030', valor: 30 });
  await semearCupom({ codigo: 'PROMO010', valor: 10 });
  await semearCupom({ codigo: 'VENCIDO1', validoAte: new Date(Date.now() - 3_600_000) });
  await semearCupom({ codigo: 'CORRIDA1', limite: 1 });
  const esgotado = await semearCupom({ codigo: 'ESGOTADO', limite: 1 });
  await pedidoDoCupom(esgotado);
});

after(async () => {
  await app.close();
  await appRetomada.close();
  await appSemFlag.close();
  await banco.fechar();
});

beforeEach(() => asaas.limpar());

// ---------------------------------------------------------------------------
// Dados
// ---------------------------------------------------------------------------

let sequenciaCpf = 0;

function cpfUnico() {
  sequenciaCpf += 1;
  const digitos = [...String(223456000 + sequenciaCpf * 13)].map(Number);
  for (const tamanho of [9, 10]) {
    let soma = 0;
    for (let i = 0; i < tamanho; i++) soma += digitos[i] * (tamanho + 1 - i);
    const resto = (soma * 10) % 11;
    digitos.push(resto === 10 ? 0 : resto);
  }
  const cpf = digitos.join('');
  assert.equal(tipoPessoa(cpf), 'fisica', 'o gerador de CPF do teste precisa produzir CPF válido');
  return cpf;
}

async function pedidoDoCupom(cupomId) {
  const { rows } = await banco.admin.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', '50000000001', 'Fulana de Teste', 'fulana@exemplo.test', '11999990000') RETURNING id`
  );
  await banco.admin.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos,
                         versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em, versao_termos,
                         versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos)
     VALUES ($1, $2, repeat('a', 64), 'aguardando_pagamento', 'mensal', '{}'::jsonb, 2000, '2026-12-15.1',
             'Fulana de Teste', 'fulana@exemplo.test', '11999990000', now(), '0.1', 'p1', '127.0.0.1', $3, 1646)`,
    [rows[0].id, randomUUID(), cupomId]
  );
}

// Pedido válido do Cenário M: 2× 5 GB mensal, domínio existente, total exibido = 2000 (sem cupom).
function montarCorpo(sobre = {}) {
  const base = {
    chave_idempotencia: randomUUID(),
    versao_tabela: VERSAO,
    ciclo: 'mensal',
    contas: { '5gb': 2 },
    addons: {},
    dominio: { tipo: 'existente', nome: 'exemplo-ficticio.com' },
    cliente: { nome: 'Fulana de Teste', email: 'fulana@exemplo.test', telefone: '11999990000', documento: cpfUnico() },
    aceite: { termos: true, versao_termos: VERSAO_TERMOS, versao_privacidade: VERSAO_PRIVACIDADE },
    ...sobre,
  };
  const { ciclo, contas, addons, dominio } = base;
  const { totais } = calcularOrcamento({ ciclo, contas, addons, dominio });
  return { total_exibido_centavos: totais.recorrente_ciclo_centavos + totais.avulso_centavos, ...base };
}

async function enviar(corpo, alvo = app) {
  const resposta = await alvo.inject({ method: 'POST', url: '/api/pedidos', payload: corpo });
  return { status: resposta.statusCode, corpo: resposta.json() };
}

async function linhas(sql, parametros = []) {
  return (await banco.admin.query(sql, parametros)).rows;
}

const pedidoPorChave = async (chave) => (await linhas('SELECT * FROM pedido WHERE chave_idempotencia = $1', [chave]))[0];
const chamadasDe = (nome) => asaas.estado.chamadas.filter((c) => c.nome === nome);
const ordem = () => asaas.estado.chamadas.map((c) => c.nome);

// ---------------------------------------------------------------------------
// CA3: o servidor ignora o valor do navegador
// ---------------------------------------------------------------------------

for (const [rotulo, extra] of [
  ['desconto_centavos', { desconto_centavos: 1000 }],
  ['primeira_fatura_centavos', { primeira_fatura_centavos: 1 }],
  ['cupom como objeto', { cupom: { codigo: 'PROMO030', primeira_fatura_centavos: 1 } }],
]) {
  test(`CA3: ${rotulo} no corpo do pedido responde 400, sem Asaas e sem linha em pedido`, TAG, async () => {
    const corpo = montarCorpo(extra);
    const resposta = await enviar(corpo);
    assert.equal(resposta.status, 400);
    assert.deepEqual(asaas.estado.chamadas, []);
    assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
  });
}

test('CA3: PROMO030 cria a assinatura de contas com 1646 e depois atualiza para o valor cheio de 2000, nessa ordem', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 201);

  const criar = chamadasDe('criarAssinatura');
  const atualizar = chamadasDe('atualizarValorAssinatura');
  assert.equal(criar.length, 1);
  assert.equal(criar[0].valorCentavos, 1646);
  assert.deepEqual(atualizar.map(({ id, valorCentavos }) => ({ id, valorCentavos })), [{ id: criar[0].id, valorCentavos: 2000 }]);
  const nomes = ordem();
  assert.ok(nomes.indexOf('criarAssinatura') < nomes.indexOf('atualizarValorAssinatura'), 'criar antes de atualizar');
});

test('CA3: o pedido com PROMO030 grava cupom_id e primeira_fatura_contas_centavos 1646, e a assinatura grava o valor cheio 2000', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'promo030' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 201);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.cupom_id, cupons.PROMO030);
  assert.equal(pedido.primeira_fatura_contas_centavos, 1646);
  assert.equal(pedido.total_centavos, 2000);
  const [assinatura] = await linhas("SELECT valor_centavos FROM assinatura WHERE pedido_id = $1 AND tipo = 'contas'", [pedido.id]);
  assert.equal(assinatura.valor_centavos, 2000);
});

test('CA3: o valor com desconto vale só para a assinatura de contas; a de domínios não leva cupom', TAG, async () => {
  const corpo = montarCorpo({
    cupom: 'PROMO030',
    addons: { extraDom: 1 },
    dominio: { tipo: 'novo', nome: 'exemplo-ficticio' },
    dominios_extras: ['outro-ficticio.com.br'],
  });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 201);
  const criadas = chamadasDe('criarAssinatura');
  const dominios = criadas.find((c) => c.referencia.endsWith(':dominios'));
  const contas = criadas.find((c) => c.referencia.endsWith(':contas'));
  assert.equal(contas.valorCentavos, 1646);
  assert.ok(dominios.valorCentavos > 0, 'a assinatura de domínios nasce com o valor cheio dos avulsos');
  assert.equal(chamadasDe('atualizarValorAssinatura').every((c) => c.id === contas.id), true);
});

test('CA6: PROMO010 (não vantajoso) segue sem cupom: 201, assinatura com 2000, sem PUT, sem cupom_id', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO010' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 201);
  assert.equal(chamadasDe('criarAssinatura')[0].valorCentavos, 2000);
  assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.cupom_id, null);
  assert.equal(pedido.primeira_fatura_contas_centavos, null);
});

test('CA3: o pedido sem cupom cria a assinatura com 2000 e não chama o PUT', TAG, async () => {
  const corpo = montarCorpo();
  assert.equal((await enviar(corpo)).status, 201);
  assert.equal(chamadasDe('criarAssinatura')[0].valorCentavos, 2000);
  assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
  assert.equal((await pedidoPorChave(corpo.chave_idempotencia)).cupom_id, null);
});

// ---------------------------------------------------------------------------
// CA3: cupom recusado entre o orçamento e o pedido
// ---------------------------------------------------------------------------

for (const [codigo, motivo] of [['ESGOTADO', 'esgotado'], ['VENCIDO1', 'expirado'], ['NAOEXISTE', 'inexistente']]) {
  test(`CA3: ${codigo} responde 409 cupom_invalido com motivo ${motivo}, sem chamada ao Asaas e sem linha em pedido`, TAG, async () => {
    const corpo = montarCorpo({ cupom: codigo });
    const resposta = await enviar(corpo);
    assert.equal(resposta.status, 409);
    assert.deepEqual(resposta.corpo, { erro: 'cupom_invalido', motivo });
    assert.deepEqual(asaas.estado.chamadas, []);
    assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
  });
}

test('CA3: o cupom recusado não cria cliente nem consome a chave de idempotência (reenvio sem cupom cria o pedido)', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'ESGOTADO' });
  assert.equal((await enviar(corpo)).status, 409);
  const { cupom: _cupom, ...semCupom } = corpo;
  assert.equal((await enviar(semCupom)).status, 201);
});

test('CA3: dois pedidos simultâneos para um cupom de limite 1, com o papel da aplicação, dão um 201 e um 409 esgotado', TAG, async () => {
  const [a, b] = await Promise.all([
    enviar(montarCorpo({ cupom: 'CORRIDA1' })),
    enviar(montarCorpo({ cupom: 'CORRIDA1' })),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const recusado = a.status === 409 ? a : b;
  assert.deepEqual(recusado.corpo, { erro: 'cupom_invalido', motivo: 'esgotado' });
  const [{ n }] = await linhas('SELECT count(*)::int AS n FROM pedido WHERE cupom_id = $1', [cupons.CORRIDA1]);
  assert.equal(n, 1);
  assert.equal(chamadasDe('criarAssinatura').filter((c) => c.valorCentavos === 1646).length, 1);
});

test('CA3: a corrida entre 6 pedidos para limite 1 deixa exatamente um uso gravado', TAG, async () => {
  await semearCupom({ codigo: 'CORRIDA6', limite: 1 });
  const respostas = await Promise.all(Array.from({ length: 6 }, () => enviar(montarCorpo({ cupom: 'CORRIDA6' }))));
  assert.equal(respostas.filter((r) => r.status === 201).length, 1);
  assert.equal(respostas.filter((r) => r.status === 409).length, 5);
  const [{ n }] = await linhas('SELECT count(*)::int AS n FROM pedido WHERE cupom_id = $1', [cupons.CORRIDA6]);
  assert.equal(n, 1);
});

// ---------------------------------------------------------------------------
// 1ª cobrança confirmada antes do PUT
// ---------------------------------------------------------------------------

test('cobrança: confirma a única cobrança antes do PUT, grava o id dela, e a 1ª fica em 1646 e a 2ª sai em 2000', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  assert.equal((await enviar(corpo)).status, 201);
  const nomes = ordem();
  assert.ok(nomes.indexOf('criarAssinatura') < nomes.indexOf('listarFaturas'));
  assert.ok(nomes.indexOf('listarFaturas') < nomes.indexOf('atualizarValorAssinatura'));
  const [{ id }] = chamadasDe('criarAssinatura');
  asaas.gerarCobranca(id);
  assert.deepEqual(asaas.estado.assinaturas.get(id).cobrancas.map((c) => c.valorCentavos), [1646, 2000]);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  const [assinatura] = await linhas('SELECT cobranca_com_cupom_id FROM assinatura WHERE pedido_id = $1', [pedido.id]);
  assert.equal(assinatura.cobranca_com_cupom_id, `pay_${id}_1`);
});

test('cobrança: a que nasce depois do POST é esperada; o PUT só sai depois dela', TAG, async () => {
  asaas.estado.consultasSemCobranca = 2;
  assert.equal((await enviar(montarCorpo({ cupom: 'PROMO030' }))).status, 201);
  assert.equal(chamadasDe('listarFaturas').length, 3);
  const nomes = ordem();
  assert.ok(nomes.lastIndexOf('listarFaturas') < nomes.indexOf('atualizarValorAssinatura'));
});

for (const [rotulo, preparar] of [
  ['que nunca aparece', (e) => { e.consultasSemCobranca = Infinity; }],
  ['com outro valor', (e) => { e.alterarCobrancas = ([c]) => [{ ...c, valorCentavos: 2000 }]; }],
  ['duplicada', (e) => { e.alterarCobrancas = ([c]) => [c, { ...c, id: 'pay_segunda' }]; }],
  ['de outra assinatura', (e) => { e.alterarCobrancas = ([c]) => [{ ...c, subscription: 'sub_outra' }]; }],
]) {
  test(`cobrança ${rotulo}: sem PUT, compensa, 502 e falhou_na_criacao`, TAG, async () => {
    preparar(asaas.estado);
    const corpo = montarCorpo({ cupom: 'PROMO030' });
    assert.equal((await enviar(corpo)).status, 502);
    assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
    assert.equal(asaas.estado.assinaturas.size, 0);
    const pedido = await pedidoPorChave(corpo.chave_idempotencia);
    assert.deepEqual([pedido.estado, pedido.falha_motivo], ['falhou_na_criacao', 'asaas_cobranca_nao_confirmada']);
  });
}

test('cobrança: a espera respeita o prazo total do pedido (504, sem PUT)', TAG, async () => {
  asaas.estado.consultasSemCobranca = Infinity;
  const curto = montarApp({ cupomHabilitado: true }, { prazoPedidoMs: 300, esperasCobrancaMs: [60_000] });
  try {
    const inicio = Date.now();
    assert.equal((await enviar(montarCorpo({ cupom: 'PROMO030' }), curto)).status, 504);
    assert.ok(Date.now() - inicio < 10_000);
    assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
  } finally {
    await curto.close();
  }
});

test('cobrança: o pedido sem cupom não consulta cobranças nem grava id', TAG, async () => {
  const corpo = montarCorpo();
  assert.equal((await enviar(corpo)).status, 201);
  assert.equal(chamadasDe('listarFaturas').length, 0);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal((await linhas('SELECT cobranca_com_cupom_id AS c FROM assinatura WHERE pedido_id = $1', [pedido.id]))[0].c, null);
});

// ---------------------------------------------------------------------------
// Um uso por cliente e 1ª fatura exibida
// ---------------------------------------------------------------------------

test('uso por cliente: o 2º pedido do mesmo documento com o cupom recebe 409 nao_permitido, sem Asaas nem linha; sem cupom passa', TAG, async () => {
  const primeiro = montarCorpo({ cupom: 'PROMO030' });
  assert.equal((await enviar(primeiro)).status, 201);
  asaas.estado.chamadas.length = 0;
  const segundo = montarCorpo({ cupom: 'PROMO030', cliente: primeiro.cliente });
  const resposta = await enviar(segundo);
  assert.equal(resposta.status, 409);
  assert.deepEqual(resposta.corpo, { erro: 'cupom_invalido', motivo: 'nao_permitido' });
  assert.deepEqual(asaas.estado.chamadas, []);
  assert.equal(await pedidoPorChave(segundo.chave_idempotencia), undefined);
  assert.equal((await enviar(montarCorpo({ cliente: primeiro.cliente }))).status, 201);
});

test('CIT-382: documento anonimizado com cupom (já usado ou novo) recebe contratacao_nao_concluida, não cupom_invalido', TAG, async () => {
  const primeiro = montarCorpo({ cupom: 'PROMO030' });
  assert.equal((await enviar(primeiro)).status, 201);
  await linhas('UPDATE cliente SET anonimizado_em = now() WHERE documento = $1', [primeiro.cliente.documento]);
  asaas.estado.chamadas.length = 0;
  await semearCupom({ codigo: 'NUNCA-USADO' });
  for (const cupom of ['PROMO030', 'NUNCA-USADO']) {
    const corpo = montarCorpo({ cupom, cliente: primeiro.cliente });
    const resposta = await enviar(corpo);
    assert.equal(resposta.status, 409);
    assert.equal(resposta.corpo.erro, 'contratacao_nao_concluida', cupom);
    assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
  }
  assert.deepEqual(asaas.estado.chamadas, []);
});

test('uso por cliente: dois pedidos simultâneos do mesmo documento, em cupom sem limite, dão um 201 e um 409', TAG, async () => {
  const { cliente } = montarCorpo();
  const respostas = await Promise.all([1, 2].map(() => enviar(montarCorpo({ cupom: 'PROMO030', cliente }))));
  assert.deepEqual(respostas.map((r) => r.status).sort(), [201, 409]);
});

test('uso por cliente: o reenvio da mesma chave devolve o pedido criado, não nao_permitido', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  assert.equal((await enviar(corpo)).status, 201);
  assert.equal((await enviar(corpo)).status, 201);
});

for (const [rotulo, extra, status] of [
  ['igual à calculada', { cupom: 'PROMO030', primeira_fatura_exibida_centavos: 1646 }, 201],
  ['diferente da calculada', { cupom: 'PROMO030', primeira_fatura_exibida_centavos: 1 }, 409],
  ['com cupom que deixou de ser vantajoso', { cupom: 'PROMO010', primeira_fatura_exibida_centavos: 1646 }, 409],
  ['sem cupom', { primeira_fatura_exibida_centavos: 1646 }, 409],
]) {
  test(`1ª fatura exibida ${rotulo}: ${status}`, TAG, async () => {
    const corpo = montarCorpo(extra);
    const resposta = await enviar(corpo);
    assert.equal(resposta.status, status);
    if (status === 201) return;
    assert.deepEqual(resposta.corpo, { erro: 'primeira_fatura_divergente' });
    assert.deepEqual(asaas.estado.chamadas, []);
    assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
  });
}

// ---------------------------------------------------------------------------
// CA3: PUT que falha e retomada
// ---------------------------------------------------------------------------

test('CA3: se o PUT para o valor cheio falha com o Asaas, a compensação remove a assinatura e o pedido falha na criação (uso liberado)', TAG, async () => {
  asaas.estado.falhaNoPut = new ErroAsaas('http_5xx', 503);
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 502);
  assert.equal(chamadasDe('removerAssinatura').length, 1);
  assert.equal(asaas.estado.assinaturas.size, 0);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.estado, 'falhou_na_criacao');
  assert.equal(pedido.falha_motivo, 'asaas_http_5xx');
});

test('compensação incompleta: PUT e DELETE falhando deixam o pedido em criando (409), sem esquecer a assinatura; a retomada conclui', TAG, async () => {
  asaas.estado.falhaNoPut = new ErroAsaas('http_5xx', 503);
  asaas.estado.falhaNaRemocao = new ErroAsaas('http_5xx', 503);
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  const resposta = await enviar(corpo, appRetomada);
  assert.equal(resposta.status, 409);
  assert.deepEqual(resposta.corpo, { erro: 'pedido_em_criacao' });
  const preso = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(preso.estado, 'criando');
  assert.equal(preso.falha_motivo, null);
  assert.equal(asaas.estado.assinaturas.size, 1);

  asaas.estado.falhaNoPut = null;
  asaas.estado.falhaNaRemocao = null;
  assert.equal((await enviar(corpo, appRetomada)).status, 201);
  assert.equal([...asaas.estado.assinaturas.values()][0].valorCentavos, 2000);
});

test('compensação incompleta sem cupom: segue falhou_na_criacao, como antes', TAG, async () => {
  asaas.estado.falhaNaRemocao = new ErroAsaas('http_5xx', 503);
  const original = asaas.criarAssinatura;
  asaas.criarAssinatura = async function (dados) {
    if (dados.referencia.endsWith(':dominios')) throw new ErroAsaas('http_5xx', 503);
    return original.call(this, dados);
  };
  try {
    const corpo = montarCorpo({ dominio: { tipo: 'novo', nome: 'exemplo-ficticio' } });
    assert.equal((await enviar(corpo)).status, 502);
    assert.equal((await pedidoPorChave(corpo.chave_idempotencia)).estado, 'falhou_na_criacao');
  } finally {
    asaas.criarAssinatura = original;
  }
});

test('CA3: na retomada, a assinatura achada com o valor da 1ª fatura (1646) é atualizada para 2000, sem criar outra', TAG, async () => {
  asaas.estado.falhaNoPut = new Error('queda entre a criação e o PUT');
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  const queda = await enviar(corpo, appRetomada);
  assert.notEqual(queda.status, 201);
  assert.equal((await pedidoPorChave(corpo.chave_idempotencia)).estado, 'criando');
  assert.equal(chamadasDe('criarAssinatura').length, 1);

  asaas.estado.falhaNoPut = null;
  asaas.estado.chamadas.length = 0;
  const retomada = await enviar(corpo, appRetomada);
  assert.equal(retomada.status, 201);
  assert.equal(chamadasDe('criarAssinatura').length, 0);
  assert.equal(chamadasDe('consultarAssinatura').length, 1);
  const atualizar = chamadasDe('atualizarValorAssinatura');
  assert.equal(atualizar.length, 1);
  assert.equal(atualizar[0].valorCentavos, 2000);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.estado, 'aguardando_pagamento');
  assert.equal(pedido.primeira_fatura_contas_centavos, 1646);
});

test('CA3: na retomada, a assinatura achada que já está no valor cheio não recebe novo PUT', TAG, async () => {
  asaas.estado.falhaNoPut = new Error('queda entre o PUT e a gravação');
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  await enviar(corpo, appRetomada);

  asaas.estado.falhaNoPut = null;
  asaas.estado.valorConsultado = 2000;
  asaas.estado.chamadas.length = 0;
  const retomada = await enviar(corpo, appRetomada);
  assert.equal(retomada.status, 201);
  assert.equal(chamadasDe('consultarAssinatura').length, 1);
  assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
});

// ---------------------------------------------------------------------------
// CA0: flag desligada
// ---------------------------------------------------------------------------

test('CA0: com a flag desligada, cupom no corpo do pedido recebe 400 campo não permitido em cupom', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO030' });
  const resposta = await enviar(corpo, appSemFlag);
  assert.equal(resposta.status, 400);
  assert.deepEqual(resposta.corpo.campos, [{ campo: 'cupom', mensagem: 'campo não permitido' }]);
  assert.deepEqual(asaas.estado.chamadas, []);
  assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
});

test('CA0: com a flag desligada, o pedido sem cupom segue igual a hoje: assinatura com 2000, sem PUT, sem cupom_id', TAG, async () => {
  const corpo = montarCorpo();
  assert.equal((await enviar(corpo, appSemFlag)).status, 201);
  assert.equal(chamadasDe('criarAssinatura')[0].valorCentavos, 2000);
  assert.equal(chamadasDe('atualizarValorAssinatura').length, 0);
  assert.equal((await pedidoPorChave(corpo.chave_idempotencia)).cupom_id, null);
});
