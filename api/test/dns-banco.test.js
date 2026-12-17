// CIT-333 CA11 (banco): migração `1796500000000_dns-dominio.sql`: GRANT UPDATE só nas 10 colunas novas de
// `pedido_dominio`, vocabulários de `dns_estado`/`dns_falha_motivo`/`dkim_estado`/`dns_incerto_recurso`,
// equivalência estado/motivo, par do incerto, as 4 operações novas em `skymail_chamada` e a guarda do down,
// contra bancos temporários. Dados fictícios.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { aplicarMigracoes, criarBancoTemporario, removerBancoTemporario } from './auxiliares.js';
import { criarBancoWebhook, semearPedido } from './webhook-fixtures.js';

const TAG = { tag: '@CIT-333' };
const DOMINIO = 'exemplo-cliente.com.br';
const OPERACOES_NOVAS = ['consultarEntradasDns', 'criarEntradasPadrao', 'consultarDkim', 'configurarDkim'];
const COLUNAS = [
  'dns_estado', 'dns_falha_motivo', 'dkim_estado', 'dns_instrucoes', 'dns_tentado_em', 'dns_configurado_em',
  'dns_incerto_em', 'dns_incerto_recurso', 'dns_post_entradas_em', 'dns_post_dkim_em',
];
const INSERT_CHAMADA = `INSERT INTO skymail_chamada
  (operacao, metodo, rota_modelo, recurso_tipo, recurso_ref, http_status, resultado, duracao_ms, tentativa, correlacao_id)
  VALUES ($1, 'GET', 'GET /dns/{d}/entry', 'dominio', $2, 200, 'sucesso', 5, 1, 'req-1')`;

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

test('CIT-333 CA11: o papel da aplicação atualiza as 10 colunas novas e não as de fora da lista (42501)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  await assert.doesNotReject(banco.app.query(
    `UPDATE pedido_dominio SET dns_estado = 'falha', dns_falha_motivo = 'esgotado', dkim_estado = 'pendente',
                               dns_instrucoes = '{"registros": []}', dns_tentado_em = now(), dns_configurado_em = now(),
                               dns_incerto_em = now(), dns_incerto_recurso = 'dkim', dns_post_entradas_em = now(),
                               dns_post_dkim_em = now()
      WHERE id = $1`,
    [dominioId],
  ));
  for (const atribuicao of ["nome = 'outro.com.br'", "tipo = 'novo'", "papel = 'extra'", 'criado_em = now()']) {
    assert.equal(await codigoDeErro(banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId])), '42501', atribuicao);
  }
});

test('CIT-333 CA11: valores fora do vocabulário são recusados (23514)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  const atualizar = (atribuicao) => banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId]);
  assert.equal(await codigoDeErro(atualizar("dns_estado = 'propagado'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_estado = 'falha', dns_falha_motivo = 'texto livre'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dkim_estado = 'falha'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_incerto_em = now(), dns_incerto_recurso = 'caixa'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_instrucoes = '[]'")), '23514');
  for (const estado of ['pendente', 'configurado', 'aguardando_dns_externo', 'divergente']) {
    await assert.doesNotReject(atualizar(`dns_estado = '${estado}', dns_falha_motivo = NULL`), estado);
  }
  for (const motivo of ['resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado', 'config_invalida', 'inelegivel']) {
    await assert.doesNotReject(atualizar(`dns_estado = 'falha', dns_falha_motivo = '${motivo}'`), motivo);
  }
});

test('CIT-333 CA11: falha sem motivo e motivo sem falha são recusados (23514)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  const atualizar = (atribuicao) => banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId]);
  assert.equal(await codigoDeErro(atualizar("dns_estado = 'falha'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_falha_motivo = 'esgotado'")), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_estado = 'configurado', dns_falha_motivo = 'esgotado'")), '23514');
});

test('CIT-333 CA11: incerto sem recurso e recurso sem incerto são recusados (23514)', TAG, async () => {
  const { dominioId } = await semearDominio(banco.admin);
  const atualizar = (atribuicao) => banco.app.query(`UPDATE pedido_dominio SET ${atribuicao} WHERE id = $1`, [dominioId]);
  assert.equal(await codigoDeErro(atualizar('dns_incerto_em = now()')), '23514');
  assert.equal(await codigoDeErro(atualizar("dns_incerto_recurso = 'entradas_padrao'")), '23514');
  for (const recurso of ['entradas_padrao', 'propriedade', 'dkim']) {
    await assert.doesNotReject(atualizar(`dns_incerto_em = now(), dns_incerto_recurso = '${recurso}'`), recurso);
  }
});

// `skymail_chamada` é só de inclusão: as linhas ficam no banco temporário deste arquivo.
test('CIT-333 CA11: skymail_chamada aceita as 4 operações novas', TAG, async () => {
  for (const operacao of OPERACOES_NOVAS) {
    await assert.doesNotReject(banco.app.query(INSERT_CHAMADA, [operacao, DOMINIO]), operacao);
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

test('CIT-333 CA11: o down com coluna nova preenchida é recusado (P0001) e as colunas continuam', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    const { dominioId } = await semearDominio(pool);
    await pool.query("UPDATE pedido_dominio SET dkim_estado = 'pendente' WHERE id = $1", [dominioId]);
    await aplicarMigracoes(url, 'down', 9); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101), inadimplencia (CIT-79) e dns_verificacao (CIT-74), vazias, saem antes da migração testada
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => {
      assert.match(erro.message, /dns: down recusado/);
      assert.equal(erro.code, 'P0001');
      return true;
    });
    assert.equal(await colunasNovas(pool), 10);
  });
});

test('CIT-333 CA11: o down com linha do log de operação nova é recusado (P0001)', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await pool.query(INSERT_CHAMADA, ['consultarDkim', DOMINIO]);
    await aplicarMigracoes(url, 'down', 9); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101), inadimplencia (CIT-79) e dns_verificacao (CIT-74), vazias, saem antes da migração testada
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001');
    assert.equal(await colunasNovas(pool), 10);
  });
});

test('CIT-333 CA11: o down com tudo limpo remove as colunas e as operações, e o up seguinte as recria', TAG, async () => {
  await comBancoMigrado(async (url, pool) => {
    await semearDominio(pool);
    await aplicarMigracoes(url, 'down', 9); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101), inadimplencia (CIT-79) e dns_verificacao (CIT-74), vazias, saem antes da migração testada
    await aplicarMigracoes(url, 'down', 1);
    assert.equal(await colunasNovas(pool), 0);
    assert.equal(await codigoDeErro(pool.query(INSERT_CHAMADA, ['consultarDkim', DOMINIO])), '23514');
    await aplicarMigracoes(url, 'up', 1);
    assert.equal(await colunasNovas(pool), 10);
    await assert.doesNotReject(pool.query(INSERT_CHAMADA, ['consultarDkim', DOMINIO]));
  });
});
