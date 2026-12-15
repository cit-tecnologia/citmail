// CIT-100 (CA0, CA3): cupom em `POST /api/pedidos`. Banco temporário migrado, com o pool da aplicação no papel
// `<banco>_aplicacao` (só SELECT em `cupom`, INSERT nas 2 colunas novas do pedido) e um adaptador do Asaas falso que
// registra as chamadas em ordem. Cupons fictícios inseridos pelo dono: PROMO30, PROMO10 (não vantajoso no Cenário M),
// VENCIDO, ESGOTADO (limite 1, já usado) e CORRIDA (limite 1). Cenário M = 2× 5 GB mensal (normal 2000).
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
      estado.assinaturas.set(id, { referencia, valorCentavos });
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
    async removerAssinatura(id) { registra('removerAssinatura', { id }); estado.assinaturas.delete(id); },
  };
}

function montarApp(config, pedidos = {}) {
  const captura = criarCapturaDeLog();
  return construirApp(criarConfigTeste({ databaseUrl: banco.url, asaasTimeoutMs: 1000, ...config }), {
    pool: banco.app,
    logStream: captura.stream,
    asaas,
    pedidos: { agora: () => AGORA, limitador: limitadorPermissivo, ...pedidos },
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
  await semearCupom({ codigo: 'PROMO30', valor: 30 });
  await semearCupom({ codigo: 'PROMO10', valor: 10 });
  await semearCupom({ codigo: 'VENCIDO', validoAte: new Date(Date.now() - 3_600_000) });
  await semearCupom({ codigo: 'CORRIDA', limite: 1 });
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
  ['cupom como objeto', { cupom: { codigo: 'PROMO30', primeira_fatura_centavos: 1 } }],
]) {
  test(`CA3: ${rotulo} no corpo do pedido responde 400, sem Asaas e sem linha em pedido`, TAG, async () => {
    const corpo = montarCorpo(extra);
    const resposta = await enviar(corpo);
    assert.equal(resposta.status, 400);
    assert.deepEqual(asaas.estado.chamadas, []);
    assert.equal(await pedidoPorChave(corpo.chave_idempotencia), undefined);
  });
}

test('CA3: PROMO30 cria a assinatura de contas com 1646 e depois atualiza para o valor cheio de 2000, nessa ordem', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO30' });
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

test('CA3: o pedido com PROMO30 grava cupom_id e primeira_fatura_contas_centavos 1646, e a assinatura grava o valor cheio 2000', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'promo30' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 201);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.cupom_id, cupons.PROMO30);
  assert.equal(pedido.primeira_fatura_contas_centavos, 1646);
  assert.equal(pedido.total_centavos, 2000);
  const [assinatura] = await linhas("SELECT valor_centavos FROM assinatura WHERE pedido_id = $1 AND tipo = 'contas'", [pedido.id]);
  assert.equal(assinatura.valor_centavos, 2000);
});

test('CA3: o valor com desconto vale só para a assinatura de contas; a de domínios não leva cupom', TAG, async () => {
  const corpo = montarCorpo({
    cupom: 'PROMO30',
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

test('CA6: PROMO10 (não vantajoso) segue sem cupom: 201, assinatura com 2000, sem PUT, sem cupom_id', TAG, async () => {
  const corpo = montarCorpo({ cupom: 'PROMO10' });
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

for (const [codigo, motivo] of [['ESGOTADO', 'esgotado'], ['VENCIDO', 'expirado'], ['NAOEXISTE', 'inexistente']]) {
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
    enviar(montarCorpo({ cupom: 'CORRIDA' })),
    enviar(montarCorpo({ cupom: 'CORRIDA' })),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const recusado = a.status === 409 ? a : b;
  assert.deepEqual(recusado.corpo, { erro: 'cupom_invalido', motivo: 'esgotado' });
  const [{ n }] = await linhas('SELECT count(*)::int AS n FROM pedido WHERE cupom_id = $1', [cupons.CORRIDA]);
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
// CA3: PUT que falha e retomada
// ---------------------------------------------------------------------------

test('CA3: se o PUT para o valor cheio falha com o Asaas, a compensação remove a assinatura e o pedido falha na criação (uso liberado)', TAG, async () => {
  asaas.estado.falhaNoPut = new ErroAsaas('http_5xx', 503);
  const corpo = montarCorpo({ cupom: 'PROMO30' });
  const resposta = await enviar(corpo);
  assert.equal(resposta.status, 502);
  assert.equal(chamadasDe('removerAssinatura').length, 1);
  assert.equal(asaas.estado.assinaturas.size, 0);
  const pedido = await pedidoPorChave(corpo.chave_idempotencia);
  assert.equal(pedido.estado, 'falhou_na_criacao');
  assert.equal(pedido.falha_motivo, 'asaas_http_5xx');
});

test('CA3: na retomada, a assinatura achada com o valor da 1ª fatura (1646) é atualizada para 2000, sem criar outra', TAG, async () => {
  asaas.estado.falhaNoPut = new Error('queda entre a criação e o PUT');
  const corpo = montarCorpo({ cupom: 'PROMO30' });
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
  const corpo = montarCorpo({ cupom: 'PROMO30' });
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
  const corpo = montarCorpo({ cupom: 'PROMO30' });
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
