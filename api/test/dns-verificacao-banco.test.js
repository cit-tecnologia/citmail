// CIT-74 CA1 (banco): migração `1796600000000_dns-verificacao.sql`: GRANT UPDATE só nas 8 colunas novas de
// `pedido_dominio`, vocabulários de `dns_verificacao_resultado` e `dns_alerta_estado`, `dns_verificacao_registros`
// só array e a guarda do down, contra bancos temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-74' };
const DOMINIO = 'exemplo-cliente.com.br';
const COLUNAS = [
  'dns_verificado_em', 'dns_verificacao_iniciada_em', 'dns_verificacao_ultima_em', 'dns_verificacao_proxima_em',
  'dns_verificacao_solicitada_em', 'dns_verificacao_resultado', 'dns_verificacao_registros', 'dns_alerta_estado',
];
const T = '2027-01-15T08:00:00.000Z';

let banco;

before(async () => {
  banco = await criarBancoWebhook();
});

after(() => banco.fechar());

beforeEach(() => banco.limpar());

async function codigoDeErro(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro.code;
  }
  return undefined;
}

async function semearDominio(admin) {
  const { pedidoId } = await semearPedido(admin, {
    estado: 'ativo', assinaturas: {}, dominios: [{ nome: DOMINIO, tipo: 'existente', papel: 'principal' }],
  });
  const { rows } = await admin.query('SELECT id FROM pedido_dominio WHERE pedido_id = $1', [pedidoId]);
  return { pedidoId, dominioId: rows[0].id };
}

test('CIT-74 CA1: o papel da aplicação atualiza as 8 colunas novas e não as de fora da lista (42501)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  await assert.doesNotReject(banco.app.query(
    'UPDATE pedido_dominio SET dns_verificacao_solicitada_em = $2::timestamptz WHERE id = $1', [dominioId, T],
  ));
  await assert.doesNotReject(banco.app.query(
    `UPDATE pedido_dominio SET dns_verificado_em = $2::timestamptz, dns_verificacao_iniciada_em = $2::timestamptz,
                               dns_verificacao_ultima_em = $2::timestamptz, dns_verificacao_proxima_em = $2::timestamptz,
                               dns_verificacao_resultado = 'verificado', dns_verificacao_registros = '[]',
                               dns_alerta_estado = 'dns_regressao'
      WHERE id = $1`,
    [dominioId, T],
  ));
  for (const atribuicao of ["nome = 'outro.com.br'", "tipo = 'novo'", "papel = 'extra'", 'criado_em = now()']) {
    assert.equal(await codigoDeErro(banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId])), '42501', atribuicao);
  }
});

test('CIT-74 CA1: valores fora do vocabulário e registros que não sejam array são recusados (23514)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  const atualizar = (atribuicao) => banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId]);
  assert.equal(await codigoDeErro(atualizar("dns_verificacao_resultado = 'propagado'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_alerta_estado = 'dns_qualquer'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_verificacao_registros = '{}'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_verificacao_registros = '\"texto\"'")), '23514');
  for (const resultado of ['pendente', 'verificado', 'regressao', 'indeterminado']) {
    await assert.doesNotReject(atualizar(`dns_verificacao_resultado = '${resultado}'`), resultado);
  }
  for (const codigo of ['dns_divergente', 'dns_regressao', 'dns_nao_verificado', 'verificacao_falha']) {
    await assert.doesNotReject(atualizar(`dns_alerta_estado = '${codigo}'`), codigo);
  }
});

async function comBancoMigrado(corpo) {
  const { nomeBanco, url } = await criarBancoTemporario();
  try {
    await aplicarMigracoes(url);
    const pool = new Pool({ connectionString: url, max: 2 });
    try {
      await corpo(url, pool);
    } finally {
      await pool.end();
    }
  } finally {
    await removerBancoTemporario(nomeBanco);
  }
}

const colunasNovas = async (pool) => (await pool.query(
  "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'pedido_dominio' AND column_name = ANY($1)",
  [COLUNAS],
)).rows[0].n;

test('CIT-74 CA1: o down com coluna nova preenchida é recusado (P0001) e as colunas continuam', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const { dominioId } = await semearDominio(pool);
    await aplicarMigracoes(url, 'down', 8); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101) e inadimplencia (CIT-79), vazias, saem antes da migração testada
    for (const coluna of COLUNAS) {
      const valor = coluna === 'dns_verificacao_resultado' ? "'pendente'"
        : coluna === 'dns_verificacao_registros' ? "'[]'"
          : coluna === 'dns_alerta_estado' ? "'dns_divergente'" : 'now()';
      await pool.query(`UPDATE pedido_dominio SET ${coluna} = ${valor} WHERE id = $1`, [dominioId]);
      await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => {
        assert.match(erro.message, /dns_verificacao: down recusado/);
        assert.equal(erro.code, 'P0001');
        return true;
      }, coluna);
      await pool.query(`UPDATE pedido_dominio SET ${coluna} = NULL WHERE id = $1`, [dominioId]);
    }
    assert.equal(await colunasNovas(pool), 8);
  });
});

test('CIT-74 CA1: o down limpo remove as 8 colunas, o da 333 continua funcionando e o up recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await semearDominio(pool);
    await aplicarMigracoes(url, 'down', 8); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101) e inadimplencia (CIT-79), vazias, saem antes da migração testada
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await colunasNovas(pool), 0);
    await assert.doesNotReject(aplicarMigracoes(url, 'down', 1), 'down da dns-dominio (CIT-333)');
    assert.equal((await pool.query(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'pedido_dominio' AND column_name = 'dns_estado'",
    )).rows[0].n, 0);
    await aplicarMigracoes(url, 'up', 2);
    assert.equal(await colunasNovas(pool), 8);
  });
});
