// CIT-100 CA7 (D7): varredura `criacao-abandonada` do worker. Pedido com cupom preso em `criando` além do prazo de
// retomada (queda entre a criação da assinatura com o valor da 1ª fatura e o PUT para o valor cheio): a varredura toma
// a posse, remove as assinaturas achadas pelo `externalReference` e grava `falhou_na_criacao` com
// `falha_motivo = 'criacao_abandonada'`, o que libera o uso do cupom. Banco temporário migrado, varredura com o papel
// `<banco>_aplicacao`, adaptador do Asaas falso. Só dados fictícios.
// Contrato assumido (`src/pedidos/criacao-abandonada.js`):
// - `encerrarCriacoesAbandonadas({ pool, asaas, log, asaasTimeoutMs, prazoMs, lote })` devolve `{ encerrados, adiados, falhas }`;
//   `prazoMs` é o prazo de retomada + folga (injetado nos testes);
// - `iniciarCriacaoAbandonada({ pool, asaas, log, habilitada, asaasTimeoutMs, prazoMs, intervaloMs, aoCiclo })` devolve
//   `null` (desligada ou sem adaptador) ou `{ close() }`;
// - só pedidos com `cupom_id`; só `criando` com `criando_desde` mais velho que `prazoMs`.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { construirApp } from '../src/app.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import { tipoPessoa } from '../src/pedidos/documento.js';
import { VERSAO_PRIVACIDADE, VERSAO_TERMOS } from '../src/pedidos/aceite.js';
import { encerrarCriacoesAbandonadas, iniciarCriacaoAbandonada } from '../src/pedidos/criacao-abandonada.js';
import { buscarSituacaoCupom } from '../src/precos/cupom.js';
import { criarLogger } from '../src/log.js';
import { criarCapturaDeLog, criarConfigTeste, limitadorPermissivo } from './auxiliares.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-100' };
const PRAZO_MS = 10 * 60 * 1000;

let banco;
let asaas;
let log;
let cupomId;
let sequencia = 0;

function criarAsaasFalso() {
  const estado = { assinaturas: new Map(), removidas: [], listagens: [], falhaNoPut: null, falhaNaRemocao: null, criadas: 0 };
  return {
    estado,
    limpar() {
      estado.assinaturas.clear();
      estado.removidas.length = 0;
      estado.listagens.length = 0;
      estado.falhaNoPut = null;
      estado.falhaNaRemocao = null;
      estado.criadas = 0;
    },
    semear(id, referencia) { estado.assinaturas.set(id, { referencia }); },
    async listarAssinaturasPorReferencia(referencia) {
      estado.listagens.push(referencia);
      return [...estado.assinaturas.entries()].filter(([, a]) => a.referencia === referencia).map(([id]) => id);
    },
    async removerAssinatura(id) {
      if (estado.falhaNaRemocao) throw estado.falhaNaRemocao;
      estado.removidas.push(id);
      estado.assinaturas.delete(id);
    },
    async buscarClientePorDocumento() { return null; },
    async criarCliente() { return 'cus_ficticio_1'; },
    async criarAssinatura({ referencia }) {
      estado.criadas += 1;
      const id = `sub_criada_${estado.criadas}`;
      estado.assinaturas.set(id, { referencia });
      return id;
    },
    async listarFaturas(id) { return { itens: [{ id: `pay_${id}`, subscription: id, valorCentavos: 1646 }], temMais: false }; },
    async atualizarValorAssinatura() {
      if (estado.falhaNoPut) throw estado.falhaNoPut;
      return { proximoVencimento: '2026-12-18' };
    },
    async consultarAssinatura(id) { return { proximoVencimento: '2026-12-18', valorCentavos: 1646, id }; },
    async urlPrimeiraFatura(id) { return `https://pagamento.exemplo.test/${id}`; },
  };
}

before(async () => {
  banco = await criarBancoWebhook();
  asaas = criarAsaasFalso();
  log = criarLogger({ level: 'silent', stream: criarCapturaDeLog().stream });
  const { rows } = await banco.admin.query(
    "INSERT INTO cupom (codigo, tipo, valor, limite_usos) VALUES ('ABANDONO', 'percentual', 30, 1) RETURNING id"
  );
  cupomId = rows[0].id;
});

after(async () => {
  await banco.fechar();
});

beforeEach(async () => {
  asaas.limpar();
  await banco.admin.query('TRUNCATE assinatura, pedido_dominio, pedido, cliente CASCADE');
});

function ciclo(opcoes = {}) {
  return encerrarCriacoesAbandonadas({ pool: banco.app, asaas, log, asaasTimeoutMs: 1000, prazoMs: PRAZO_MS, ...opcoes });
}

/** Pedido `criando` há `minutos` minutos, com ou sem cupom. Devolve o id. */
async function semearCriando({ minutos = 60, comCupom = true } = {}) {
  sequencia += 1;
  const { rows: cliente } = await banco.admin.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', $1, 'Fulana de Teste', 'fulana@exemplo.test', '11999990000') RETURNING id`,
    [String(60000000000 + sequencia)]
  );
  const { rows } = await banco.admin.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, criando_desde, ciclo, itens, total_centavos,
                         versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em, versao_termos,
                         versao_privacidade, ip_aceite, cupom_id, primeira_fatura_contas_centavos)
     VALUES ($1, $2, repeat('a', 64), 'criando', now() - $3 * interval '1 minute', 'mensal', '{}'::jsonb, 2000,
             '2026-12-15.1', 'Fulana de Teste', 'fulana@exemplo.test', '11999990000', now(), '0.1', 'p1', '127.0.0.1', $4, $5)
     RETURNING id`,
    [cliente[0].id, randomUUID(), minutos, comCupom ? cupomId : null, comCupom ? 1646 : null]
  );
  return rows[0].id;
}

const pedidoDe = async (id) => (await banco.admin.query('SELECT * FROM pedido WHERE id = $1', [id])).rows[0];

// ---------------------------------------------------------------------------
// CA7
// ---------------------------------------------------------------------------

test('CA7: pedido com cupom em criando além do prazo: remove a assinatura achada pelo externalReference e grava falhou_na_criacao/criacao_abandonada', TAG, async () => {
  const id = await semearCriando();
  asaas.semear('sub_com_desconto', `pedido:${id}:contas`);
  asaas.semear('sub_de_outro_pedido', 'pedido:outro:contas');

  const resultado = await ciclo();

  assert.equal(resultado.encerrados, 1);
  assert.ok(asaas.estado.listagens.includes(`pedido:${id}:contas`), 'procura pelo externalReference das contas');
  assert.deepEqual(asaas.estado.removidas, ['sub_com_desconto']);
  const pedido = await pedidoDe(id);
  assert.equal(pedido.estado, 'falhou_na_criacao');
  assert.equal(pedido.falha_motivo, 'criacao_abandonada');
  assert.equal(pedido.criando_desde, null);
});

test('CA7: compensação incompleta adia: o pedido segue em criando e só é encerrado num ciclo em que a remoção dá certo', TAG, async () => {
  const id = await semearCriando();
  asaas.semear('sub_com_desconto', `pedido:${id}:contas`);
  asaas.estado.falhaNaRemocao = new Error('asaas fora');
  assert.deepEqual(await ciclo(), { encerrados: 0, adiados: 1, falhas: 0 });
  assert.equal((await pedidoDe(id)).estado, 'criando');
  assert.deepEqual(await buscarSituacaoCupom(banco.app, 'ABANDONO'), { motivo: 'esgotado' }, 'o uso continua preso');

  asaas.estado.falhaNaRemocao = null;
  assert.equal((await ciclo()).encerrados, 0, 'a posse renovada espera o prazo de novo');
  await banco.admin.query("UPDATE pedido SET criando_desde = now() - interval '1 hour' WHERE id = $1", [id]);
  assert.equal((await ciclo()).encerrados, 1);
  assert.deepEqual(asaas.estado.removidas, ['sub_com_desconto']);
});

test('CA7: procura também a assinatura de domínios do pedido pelo externalReference', TAG, async () => {
  const id = await semearCriando();
  asaas.semear('sub_dominios', `pedido:${id}:dominios`);
  asaas.semear('sub_contas', `pedido:${id}:contas`);

  await ciclo();

  assert.deepEqual([...asaas.estado.removidas].sort(), ['sub_contas', 'sub_dominios']);
});

test('CA7: o pedido sem assinatura achada no Asaas também vira falhou_na_criacao (nada a remover)', TAG, async () => {
  const id = await semearCriando();
  const resultado = await ciclo();
  assert.equal(resultado.encerrados, 1);
  assert.deepEqual(asaas.estado.removidas, []);
  assert.equal((await pedidoDe(id)).falha_motivo, 'criacao_abandonada');
});

test('CA7: o uso do cupom é liberado: o cupom de limite 1 volta a valer depois da varredura', TAG, async () => {
  await semearCriando();
  assert.deepEqual(await buscarSituacaoCupom(banco.app, 'ABANDONO'), { motivo: 'esgotado' });
  await ciclo();
  assert.equal((await buscarSituacaoCupom(banco.app, 'ABANDONO')).cupom?.id, cupomId);
});

test('CA7: pedido em criando dentro do prazo não é tocado (estado, posse e Asaas intactos)', TAG, async () => {
  const id = await semearCriando({ minutos: 2 });
  asaas.semear('sub_viva', `pedido:${id}:contas`);
  const antes = await pedidoDe(id);

  const resultado = await ciclo();

  assert.equal(resultado.encerrados, 0);
  const depois = await pedidoDe(id);
  assert.equal(depois.estado, 'criando');
  assert.equal(depois.criando_desde.getTime(), antes.criando_desde.getTime());
  assert.deepEqual(asaas.estado.removidas, []);
  assert.deepEqual(asaas.estado.listagens, []);
});

test('CA7: pedido em criando sem cupom não é tocado, mesmo vencido (lacuna anterior, fora do escopo)', TAG, async () => {
  const id = await semearCriando({ comCupom: false });
  asaas.semear('sub_sem_cupom', `pedido:${id}:contas`);

  const resultado = await ciclo();

  assert.equal(resultado.encerrados, 0);
  assert.equal((await pedidoDe(id)).estado, 'criando');
  assert.deepEqual(asaas.estado.removidas, []);
});

test('CA7: pedido com cupom que já saiu de criando não é tocado', TAG, async () => {
  const id = await semearCriando();
  await banco.admin.query(
    "UPDATE pedido SET estado = 'aguardando_pagamento', criando_desde = NULL WHERE id = $1", [id]
  );
  assert.equal((await ciclo()).encerrados, 0);
  assert.equal((await pedidoDe(id)).estado, 'aguardando_pagamento');
});

test('CA7: duas instâncias da varredura ao mesmo tempo: só uma age (posse atômica), uma única remoção', TAG, async () => {
  const id = await semearCriando();
  asaas.semear('sub_unica', `pedido:${id}:contas`);

  const [a, b] = await Promise.all([ciclo(), ciclo()]);

  assert.equal(a.encerrados + b.encerrados, 1);
  assert.deepEqual(asaas.estado.removidas, ['sub_unica']);
  assert.equal((await pedidoDe(id)).falha_motivo, 'criacao_abandonada');
});

test('CA7: o lote limita quantos pedidos um ciclo encerra; o resto vai no ciclo seguinte', TAG, async () => {
  await semearCriando();
  await semearCriando();
  await semearCriando();
  assert.equal((await ciclo({ lote: 2 })).encerrados, 2);
  assert.equal((await ciclo({ lote: 2 })).encerrados, 1);
});

test('CA7: o reenvio do cliente depois da varredura recebe a resposta de falha, sem criar outra assinatura', TAG, async () => {
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ databaseUrl: banco.url, cupomHabilitado: true, asaasTimeoutMs: 1000 }), {
    pool: banco.app,
    logStream: captura.stream,
    asaas,
    pedidos: { agora: () => new Date('2026-12-15T12:00:00-03:00'), limitador: limitadorPermissivo },
  });
  try {
    const dados = { ciclo: 'mensal', contas: { '5gb': 2 }, addons: {}, dominio: { tipo: 'existente', nome: 'exemplo-ficticio.com' } };
    const { totais } = calcularOrcamento(dados);
    const digitos = [8, 7, 6, 5, 4, 3, 2, 1, 9];
    for (const tamanho of [9, 10]) {
      let soma = 0;
      for (let i = 0; i < tamanho; i++) soma += digitos[i] * (tamanho + 1 - i);
      const resto = (soma * 10) % 11;
      digitos.push(resto === 10 ? 0 : resto);
    }
    const documento = digitos.join('');
    assert.equal(tipoPessoa(documento), 'fisica');
    const corpo = {
      chave_idempotencia: randomUUID(),
      versao_tabela: VERSAO,
      ...dados,
      cupom: 'ABANDONO',
      total_exibido_centavos: totais.recorrente_ciclo_centavos,
      cliente: { nome: 'Fulana de Teste', email: 'fulana@exemplo.test', telefone: '11999990000', documento },
      aceite: { termos: true, versao_termos: VERSAO_TERMOS, versao_privacidade: VERSAO_PRIVACIDADE },
    };
    asaas.estado.falhaNoPut = new Error('queda entre a criação e o PUT');
    const queda = await app.inject({ method: 'POST', url: '/api/pedidos', payload: corpo });
    assert.notEqual(queda.statusCode, 201);
    const { rows: [preso] } = await banco.admin.query('SELECT id, estado FROM pedido WHERE chave_idempotencia = $1', [corpo.chave_idempotencia]);
    assert.equal(preso.estado, 'criando');
    await banco.admin.query("UPDATE pedido SET criando_desde = now() - interval '2 hours' WHERE id = $1", [preso.id]);

    assert.equal((await ciclo()).encerrados, 1);
    assert.equal((await pedidoDe(preso.id)).falha_motivo, 'criacao_abandonada');
    const criadasAntes = asaas.estado.criadas;

    asaas.estado.falhaNoPut = null;
    const reenvio = await app.inject({ method: 'POST', url: '/api/pedidos', payload: corpo });
    assert.ok(reenvio.statusCode >= 400, `o reenvio recebe a resposta de falha, veio ${reenvio.statusCode}`);
    assert.equal(asaas.estado.criadas, criadasAntes, 'nenhuma assinatura nova');
    assert.equal((await pedidoDe(preso.id)).estado, 'falhou_na_criacao');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// Laço
// ---------------------------------------------------------------------------

test('CA7: iniciarCriacaoAbandonada com a flag desligada devolve null e não toca no pedido', TAG, async () => {
  const id = await semearCriando();
  const laco = iniciarCriacaoAbandonada({ pool: banco.app, asaas, log, habilitada: false, asaasTimeoutMs: 1000, prazoMs: PRAZO_MS });
  assert.equal(laco, null);
  assert.equal((await pedidoDe(id)).estado, 'criando');
});

test('CA7: iniciarCriacaoAbandonada sem adaptador do Asaas devolve null', TAG, () => {
  assert.equal(iniciarCriacaoAbandonada({ pool: banco.app, asaas: null, log, habilitada: true, asaasTimeoutMs: 1000 }), null);
});

test('CA7: iniciarCriacaoAbandonada ligada roda um ciclo ao iniciar, encerra o pedido vencido e fecha com close()', TAG, async () => {
  const id = await semearCriando();
  asaas.semear('sub_laco', `pedido:${id}:contas`);
  let resultado;
  const primeiro = new Promise((resolve) => {
    const laco = iniciarCriacaoAbandonada({
      pool: banco.app, asaas, log, habilitada: true, asaasTimeoutMs: 1000, prazoMs: PRAZO_MS, intervaloMs: 3_600_000,
      aoCiclo: (r) => { resultado = r; resolve(laco); },
    });
    assert.ok(laco, 'o laço inicia');
  });
  const laco = await primeiro;
  await laco.close();
  assert.equal(resultado.encerrados, 1);
  assert.equal((await pedidoDe(id)).falha_motivo, 'criacao_abandonada');
  assert.deepEqual(asaas.estado.removidas, ['sub_laco']);
});
