// CIT-382 CA3, CA4 e CA5: função `anonimizar_cliente` e varredura `anonimizarExclusoes`, com banco migrado, papel da
// aplicação no código sob teste e sessões no Redis de teste. O prazo é vencido semeando `decidido_em` e `efetivada_em`
// recuados como dono do banco (a função só usa `now()`). Dados fictícios.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { construirApp } from '../src/app.js';
import { marcarEnviado, marcarFalha } from '../src/email/repositorio.js';
import { gerarToken, hashDoToken } from '../src/pedidos/token.js';
import { inserirOuBuscarCliente } from '../src/pedidos/repositorio.js';
import { anonimizarExclusoes, iniciarAnonimizacaoExclusoes } from '../src/painel/anonimizacao-exclusao.js';
import {
  criarCapturaDeLog, criarConfigTeste, criarSessoesTeste, semearContaPainel, semearPedidoPainel, semearSolicitacao,
} from './auxiliares.js';
import { criarLogCapturado } from './dominio-fixtures.js';
import { criarBancoWebhook } from './webhook-fixtures.js';

// Pedido criado antes da decisão semeada (há 30 dias ou mais).
const ANTES_DA_APROVACAO = new Date(Date.now() - 90 * 86_400_000);
const TAG = { tag: '@CIT-382' };
const ORIGEM = 'http://localhost:4200';
const SENHA = 'Senha-de-teste-123';
const EMAIL = 'titular@exemplo.com.br';
const OUTRO_EMAIL = 'vizinho@exemplo.com.br';
const COMENTARIO = 'Comentario ficticio do titular';
const PROTOCOLO = 'EXC-20261214-0A1B2C3D';
const PROTOCOLO_2 = 'EXC-20261214-7K3M9QX2';
const NOME_COOKIE = '__Host-citmail_sessao';
const URL_FATURA = 'https://sandbox.asaas.com/i/ficticia';
const TOKEN_PEDIDO = gerarToken();
const TABELAS = ['caixa_operacao', 'caixa_adicional', 'solicitacao_exclusao', 'solicitacao_cancelamento', 'solicitacao_senha', 'email_envio', 'assinatura', 'pedido', 'conta_titular', 'cliente'];

let banco;
let ctx;
let app;
let log;
let alertas;
let auditoriaAntes;

before(async () => {
  banco = await criarBancoWebhook();
  ctx = criarSessoesTeste();
  await ctx.pronta();
  app = construirApp(criarConfigTeste({ corsOrigens: [ORIGEM], painelOrigens: [ORIGEM] }), {
    pool: banco.app,
    logStream: criarCapturaDeLog().stream,
    painel: { sessoes: ctx.sessoes, limitador: ctx.limitador, trava: ctx.trava },
  });
});

after(async () => {
  await app?.close();
  await ctx?.fechar();
  await banco?.fechar();
});

beforeEach(async () => {
  await banco.admin.query(`TRUNCATE ${TABELAS.join(', ')}, pedido_dominio CASCADE`);
  await ctx.limparLimites();
  auditoriaAntes = (await banco.admin.query('SELECT COALESCE(max(id), 0) AS id FROM auditoria')).rows[0].id;
  log = criarLogCapturado();
  alertas = [];
});

const filas = { alertas: { async add(nome, dados, opcoes) { alertas.push({ nome, dados, opcoes }); } } };
const FILAS_FORA = { alertas: { add: async () => { throw new Error('redis fora'); } } };
const ciclo = (extras = {}) => anonimizarExclusoes({ pool: banco.app, sessoes: ctx.sessoes, filas, log, ...extras });
const chamar = async (id) => (await banco.app.query('SELECT public.anonimizar_cliente($1) AS r', [id])).rows[0].r;

async function semearEnvio(refs, mascara = 'ti***@exemplo.com.br') {
  const { rows } = await banco.admin.query(
    `INSERT INTO email_envio (chave_idempotencia, modelo, versao_modelo, refs, destinatario_mascarado, estado, enviado_em)
     VALUES (gen_random_uuid()::text, 'modelo_ficticio', 1, $1::jsonb, $2, 'enviado', now()) RETURNING id`,
    [JSON.stringify(refs), mascara],
  );
  return rows[0].id;
}

// Titular que cancelou (motivo `outro`, com comentário) e pediu a exclusão. `decidido` e `efetivado`: idade (interval).
async function semearTitular({
  email = EMAIL, protocolo = PROTOCOLO, estado = 'aprovada', decidido = '30 days', efetivado = '45 days',
} = {}) {
  const { contaId, clienteId } = await semearContaPainel(banco.admin, { email, senha: SENHA });
  const { pedidoId } = await semearPedidoPainel(banco.admin, {
    clienteId, estado: 'cancelado', assinaturas: [{ tipo: 'contas', asaasId: `sub_${protocolo.slice(-8)}`, estado: 'cancelada', url: URL_FATURA }],
  });
  await banco.admin.query('UPDATE pedido SET contato_email = $2, token_hash = $3 WHERE id = $1', [
    pedidoId, email, email === EMAIL ? hashDoToken(TOKEN_PEDIDO) : null,
  ]);
  const { rows: [cancelamento] } = await banco.admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, comentario, encerra_em, estado, efetivada_em)
     VALUES ($1, $2, $3, 'outro', $4, current_date - 45, 'efetivada', now() - $5::interval) RETURNING id`,
    [contaId, clienteId, protocolo.replace('EXC', 'CAN'), COMENTARIO, efetivado],
  );
  const { rows: [{ id }] } = await banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, estado, decidido_em, decidido_por)
     VALUES ($1, $2, $3, $4, now() - $5::interval, 'operador') RETURNING id`,
    [contaId, clienteId, protocolo, estado, decidido],
  );
  const senhaId = await semearSolicitacao(banco.admin, { contaId, usada: true });
  for (const refs of [{ contaId }, { pedidoId }, { solicitacaoId: senhaId }, { solicitacaoId: cancelamento.id }, { solicitacaoId: id }]) {
    await semearEnvio(refs);
  }
  return { contaId, clienteId, pedidoId, cancelamentoId: cancelamento.id, id, protocolo };
}

// Todas as linhas das tabelas, em texto, para provar que nada mudou.
async function retrato() {
  const partes = {};
  for (const tabela of TABELAS) {
    partes[tabela] = (await banco.admin.query(`SELECT t::text AS linha FROM ${tabela} t ORDER BY id`)).rows.map((r) => r.linha);
  }
  return partes;
}

const uma = async (tabela, id) => (await banco.admin.query(`SELECT * FROM ${tabela} WHERE id = $1`, [id])).rows[0];
const auditorias = async () => (await banco.admin.query(
  `SELECT acao, autor_tipo, autor_id, alvo_tipo, alvo_id, resultado, detalhes FROM auditoria
    WHERE acao = 'dados_excluidos' AND id > $1`, [auditoriaAntes],
)).rows;

const entrar = (email) => app.inject({
  method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM }, payload: { email, senha: SENHA },
});
const cookieDe = (resposta) => /^__Host-citmail_sessao=([^;]+);/.exec(resposta.headers['set-cookie'])[1];
async function sessoesVivas() {
  return (await ctx.redis.keys(`${ctx.prefixo}:sessao:*`)).length;
}

// ---- Caixas adicionais (CIT-84) --------------------------------------------------------------

/** Caixa `local@caixas-anonimas.com.br`; com `operacao`, também a operação de criar nesse estado (aberta: com IP). */
async function semearCaixa(t, local, { estado = 'ativa', operacao, acao = 'criar' } = {}) {
  const { rows: [caixa] } = await banco.admin.query(
    `INSERT INTO caixa_adicional (cliente_id, pedido_id, endereco, tamanho, estado, encerrada_em)
     VALUES ($1, $2, $3, '5gb', $4, CASE WHEN $4 IN ('excluida', 'falhou') THEN now() END) RETURNING id`,
    [t.clienteId, t.pedidoId, `${local}@caixas-anonimas.com.br`, estado],
  );
  if (operacao) {
    const fechada = ['concluida', 'falhou'].includes(operacao);
    await banco.admin.query(
      `INSERT INTO caixa_operacao (cliente_id, pedido_id, assinatura_id, caixa_id, acao, estado, tipo, de, para,
                                   valor_esperado_centavos, autor_id, ip, concluida_em, codigo)
       SELECT $1, $2, a.id, $3, $7, $4, '5gb', CASE WHEN $7 = 'criar' THEN 2 ELSE 4 END, 3, 2850, $5, $6::inet, CASE WHEN $6::inet IS NULL THEN now() END,
              CASE WHEN $4 = 'falhou' THEN 'sem_licenca' END
         FROM assinatura a WHERE a.pedido_id = $2`,
      [t.clienteId, t.pedidoId, caixa.id, operacao, t.contaId, fechada ? null : '192.0.2.10', acao],
    );
  }
  return caixa.id;
}

test('CIT-84: a anonimização troca o endereço de todas as caixas adicionais do titular, e só dele', TAG, async () => {
  const t = await semearTitular();
  const vizinho = await semearTitular({ email: OUTRO_EMAIL, protocolo: PROTOCOLO_2 });
  const ids = [
    await semearCaixa(t, 'maria.silva', { operacao: 'concluida' }),
    await semearCaixa(t, 'joao.souza'),
    await semearCaixa(t, 'ana.lima', { estado: 'falhou', operacao: 'falhou' }),
    await semearCaixa(t, 'rui.reis', { estado: 'excluida' }),
  ];
  const doVizinho = await semearCaixa(vizinho, 'vizinha');
  assert.equal(await chamar(t.id), 'executada');
  for (const id of ids) assert.equal((await uma('caixa_adicional', id)).endereco, `anon-${id}@anonimizado.invalid`);
  assert.equal((await uma('caixa_adicional', doVizinho)).endereco, 'vizinha@caixas-anonimas.com.br');
  const restos = await banco.admin.query(
    `SELECT (SELECT count(*)::int FROM caixa_operacao o WHERE o.cliente_id = $1 AND o.ip IS NOT NULL)
          + (SELECT count(*)::int FROM caixa_operacao o WHERE o.cliente_id = $1 AND o::text LIKE '%caixas-anonimas%') AS n`, [t.clienteId],
  );
  assert.equal(restos.rows[0].n, 0);
});

for (const operacao of ['pendente', 'cobrando', 'criando_caixa', 'desfazendo']) {
  test(`CIT-84: com operação de caixa aberta (${operacao}) a anonimização devolve bloqueada e nada muda; fechada, segue`, TAG, async () => {
    const t = await semearTitular();
    const id = await semearCaixa(t, 'maria.silva', { estado: 'criando', operacao });
    const antes = await retrato();
    assert.equal(await chamar(t.id), 'bloqueada');
    assert.deepEqual(await retrato(), antes);
    await banco.admin.query(
      "UPDATE caixa_operacao SET estado = 'falhou', codigo = 'servico_indisponivel', ip = NULL, concluida_em = now() WHERE caixa_id = $1", [id],
    );
    await banco.admin.query("UPDATE caixa_adicional SET estado = 'falhou', encerrada_em = now() WHERE id = $1", [id]);
    assert.equal(await chamar(t.id), 'executada');
    assert.equal((await uma('caixa_adicional', id)).endereco, `anon-${id}@anonimizado.invalid`);
  });
}

for (const [operacao, estado] of [['pendente', 'excluindo'], ['excluindo', 'excluindo'], ['cobranca_pendente', 'excluida']]) {
  test(`CIT-85: com exclusão de caixa aberta (${operacao}) a anonimização devolve bloqueada e nada muda`, { tag: '@CIT-85' }, async () => {
    const t = await semearTitular();
    await semearCaixa(t, 'maria.silva', { estado, operacao, acao: 'excluir' });
    const antes = await retrato();
    assert.equal(await chamar(t.id), 'bloqueada');
    assert.deepEqual(await retrato(), antes);
  });
}

// ---- CA3 ----------------------------------------------------------------------------------

test('CIT-382 CA3: no D+30 troca todas as colunas do titular, mantém as retidas e grava 1 auditoria; o 2º ciclo não altera nada', TAG, async () => {
  const t = await semearTitular();
  const antes = {
    cliente: await uma('cliente', t.clienteId), pedido: await uma('pedido', t.pedidoId), conta: await uma('conta_titular', t.contaId),
    cancelamento: await uma('solicitacao_cancelamento', t.cancelamentoId), exclusao: await uma('solicitacao_exclusao', t.id),
  };
  const { rows: [assinatura] } = await banco.admin.query('SELECT * FROM assinatura');
  assert.deepEqual(await ciclo(), { executadas: 1, bloqueadas: 0, falhas: 0, alertadas: 0 });

  const anonimo = `anon-${t.clienteId}@anonimizado.invalid`;
  const semDatas = ({ atualizado_em: _, ...resto }) => resto;
  const cliente = await uma('cliente', t.clienteId);
  assert.ok(cliente.anonimizado_em instanceof Date);
  assert.deepEqual(semDatas(cliente), semDatas({
    ...antes.cliente, email: anonimo, telefone: '00000000000', anonimizado_em: cliente.anonimizado_em,
  }));
  assert.deepEqual(semDatas(await uma('pedido', t.pedidoId)), semDatas({
    ...antes.pedido, contato_nome: 'Titular anonimizado', contato_email: anonimo, contato_telefone: '00000000000', ip_aceite: '0.0.0.0', token_hash: null,
  }));
  assert.deepEqual(semDatas(await uma('conta_titular', t.contaId)), semDatas({
    ...antes.conta, email: anonimo, senha_hash: null, senha_definida_em: null, estado: 'cancelada',
  }));
  const cancelamento = await uma('solicitacao_cancelamento', t.cancelamentoId);
  assert.deepEqual(cancelamento, { ...antes.cancelamento, comentario: null, anonimizada_em: cliente.anonimizado_em });
  assert.deepEqual(await uma('solicitacao_exclusao', t.id), {
    ...antes.exclusao, estado: 'executada', execucao_tentada_em: (await uma('solicitacao_exclusao', t.id)).execucao_tentada_em,
  });
  assert.equal(assinatura.url_primeira_fatura, URL_FATURA);
  assert.deepEqual(semDatas(await uma('assinatura', assinatura.id)), semDatas({ ...assinatura, url_primeira_fatura: null }));
  const { rows: envios } = await banco.admin.query('SELECT DISTINCT destinatario_mascarado AS m, count(*)::int AS n FROM email_envio GROUP BY 1');
  assert.deepEqual(envios, [{ m: 'anonimizado', n: 5 }]);

  assert.deepEqual(await auditorias(), [{
    acao: 'dados_excluidos', autor_tipo: 'sistema', autor_id: null, alvo_tipo: 'cliente', alvo_id: t.clienteId,
    resultado: 'sucesso', detalhes: { protocolo: PROTOCOLO },
  }]);

  const depois = await retrato();
  const tudo = JSON.stringify(depois) + log.texto();
  for (const dado of [EMAIL, '11999990000', COMENTARIO, '127.0.0.1', URL_FATURA]) assert.ok(!tudo.includes(dado), dado);
  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 0, falhas: 0, alertadas: 0 });
  assert.equal(await chamar(t.id), 'fora_do_estado');
  assert.deepEqual(await retrato(), depois);
  assert.equal((await auditorias()).length, 1);
});

test('CIT-382 CA3: os dados de outro titular, aprovado há menos tempo, não mudam', TAG, async () => {
  const vizinho = await semearTitular({ email: OUTRO_EMAIL, protocolo: PROTOCOLO_2, decidido: '1 day' });
  const antes = await retrato();
  const t = await semearTitular();
  assert.equal((await ciclo()).executadas, 1);
  assert.equal((await uma('solicitacao_exclusao', t.id)).estado, 'executada');
  assert.equal((await uma('solicitacao_exclusao', vizinho.id)).estado, 'aprovada');
  const depois = await retrato();
  for (const tabela of TABELAS) {
    for (const linha of antes[tabela]) assert.ok(depois[tabela].includes(linha), `${tabela}: linha do vizinho mudou`);
  }
});

for (const [rotulo, decidido, efetivado] of [
  ['decisão há 29 dias e 23 horas', '29 days 23 hours', '60 days'],
  ['decisão há 60 dias e cancelamento efetivado há 29 dias', '60 days', '29 days'],
]) {
  test(`CIT-382 CA3: ${rotulo} → nada muda, nem pela varredura nem chamando a função direto`, TAG, async () => {
    const t = await semearTitular({ decidido, efetivado });
    const antes = await retrato();
    assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 0, falhas: 0, alertadas: 0 });
    assert.equal(await chamar(t.id), 'fora_do_prazo');
    assert.deepEqual(await retrato(), antes);
    assert.equal((await auditorias()).length, 0);
  });
}

test('CIT-382 CA3: sem cancelamento, o marco é a decisão', TAG, async () => {
  const t = await semearTitular();
  await banco.admin.query('DELETE FROM solicitacao_cancelamento');
  assert.equal(await chamar(t.id), 'executada');
});

test('CIT-382 CA3: solicitação aberta, recusada ou inexistente → fora_do_estado, nada muda', TAG, async () => {
  const t = await semearTitular({ estado: 'recusada' });
  const { rows: [aberta] } = await banco.admin.query(
    `INSERT INTO solicitacao_exclusao (conta_titular_id, cliente_id, protocolo, solicitado_em)
     VALUES ($1, $2, $3, now() - interval '90 days') RETURNING id`, [t.contaId, t.clienteId, PROTOCOLO_2],
  );
  const antes = await retrato();
  for (const id of [t.id, aberta.id, '00000000-0000-4000-8000-000000000000']) assert.equal(await chamar(id), 'fora_do_estado');
  assert.equal((await ciclo()).executadas, 0);
  assert.deepEqual(await retrato(), antes);
});

for (const estado of [
  'aguardando_pagamento', 'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio', 'pago', 'ativo', 'falha_no_provisionamento',
]) {
  test(`CIT-382 CA3: assinatura viva de pedido ${estado} → bloqueada, segue aprovada e sem mudança nos dados`, TAG, async () => {
    const t = await semearTitular();
    await semearPedidoPainel(banco.admin, { clienteId: t.clienteId, estado, criadoEm: ANTES_DA_APROVACAO, assinaturas: [{ tipo: 'contas', asaasId: 'sub_viva' }] });
    const antes = await retrato();
    assert.equal(await chamar(t.id), 'bloqueada');
    assert.deepEqual(await retrato(), antes);
  });
}

test('CIT-382 CA3: bloqueada alerta a equipe uma vez a cada 24 h, só com protocolo e código; recusar encerra', TAG, async () => {
  const t = await semearTitular();
  await semearPedidoPainel(banco.admin, { clienteId: t.clienteId, estado: 'ativo', assinaturas: [{ tipo: 'contas', asaasId: 'sub_viva' }] });
  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 1, falhas: 0, alertadas: 1 });
  assert.deepEqual(alertas[0].dados, { tipo: 'exclusao_execucao', codigo: 'bloqueada', solicitacaoId: t.id, protocolo: PROTOCOLO });
  assert.equal((await ciclo()).alertadas, 0);
  await banco.admin.query("UPDATE solicitacao_exclusao SET execucao_alertada_em = now() - interval '25 hours'");
  assert.equal((await ciclo()).alertadas, 1);
  assert.equal(alertas.length, 2);
  assert.notEqual(alertas[0].opcoes.jobId, alertas[1].opcoes.jobId);
  const linha = await uma('solicitacao_exclusao', t.id);
  assert.equal(linha.estado, 'aprovada');
  assert.equal(linha.execucao_falha_em, null);
});

// Item 8: a trava do checkout é a do código real (`inserirOuBuscarCliente`), nos dois sentidos.
const DADOS_CLIENTE = async (clienteId) => {
  const c = await uma('cliente', clienteId);
  return { tipoPessoa: c.tipo_pessoa, documento: c.documento, nome: c.nome, email: c.email, telefone: c.telefone };
};

// Confirma que `promessa` continua pendente (à espera da trava) depois de 300 ms.
async function espera(promessa, rotulo) {
  const pendente = Symbol('pendente');
  const primeiro = await Promise.race([promessa, new Promise((resolve) => setTimeout(resolve, 300, pendente))]);
  assert.equal(primeiro, pendente, rotulo);
}

async function emTransacao(pool, fn) {
  const conexao = await pool.connect();
  try {
    await conexao.query('BEGIN');
    await fn(conexao);
  } finally {
    await conexao.query('ROLLBACK');
    conexao.release();
  }
}

test('CIT-382 CA3: checkout em curso com o mesmo cliente: a função espera, vê o pedido criando e não anonimiza', TAG, async () => {
  const t = await semearTitular();
  const cliente = await DADOS_CLIENTE(t.clienteId);
  await emTransacao(banco.admin, async (conexao) => {
    assert.deepEqual(await inserirOuBuscarCliente(conexao, cliente), { id: t.clienteId, anonimizado: false });
    await semearPedidoPainel(conexao, { clienteId: t.clienteId, estado: 'criando' });
    const chamada = chamar(t.id);
    await espera(chamada, 'a função espera a trava do cliente');
    await conexao.query('COMMIT');
    assert.equal(await chamada, 'bloqueada');
  });
  assert.equal((await uma('cliente', t.clienteId)).anonimizado_em, null);
});

test('CIT-382 CA3: anonimização em curso: o checkout espera e lê o cliente já anonimizado', TAG, async () => {
  const t = await semearTitular();
  const cliente = await DADOS_CLIENTE(t.clienteId);
  await emTransacao(banco.app, async (funcao) => {
    const { rows: [{ r }] } = await funcao.query('SELECT public.anonimizar_cliente($1) AS r', [t.id]);
    assert.equal(r, 'executada');
    await emTransacao(banco.app, async (checkout) => {
      const leitura = inserirOuBuscarCliente(checkout, cliente);
      await espera(leitura, 'o checkout espera a anonimização');
      await funcao.query('COMMIT');
      assert.deepEqual(await leitura, { id: t.clienteId, anonimizado: true });
    });
  });
});

test('CIT-382 CA3: pedido não pago criado depois da aprovação não adia a execução; o pago adia', TAG, async () => {
  const t = await semearTitular();
  const { pedidoId } = await semearPedidoPainel(banco.admin, {
    clienteId: t.clienteId, estado: 'aguardando_pagamento', assinaturas: [{ tipo: 'contas', asaasId: 'sub_viva' }],
  });
  await banco.admin.query("UPDATE pedido SET estado = 'pago' WHERE id = $1", [pedidoId]);
  assert.equal(await chamar(t.id), 'bloqueada', 'pago depois da aprovação');
  await banco.admin.query("UPDATE pedido SET estado = 'aguardando_pagamento' WHERE id = $1", [pedidoId]);
  assert.equal(await chamar(t.id), 'executada');
});

test('CIT-382 CA3: pedido criando: até 1 h bloqueia; depois avisa a equipe uma vez e só anonimiza 24 h depois do aviso', TAG, async () => {
  const t = await semearTitular();
  const { pedidoId } = await semearPedidoPainel(banco.admin, { clienteId: t.clienteId, estado: 'criando' });
  const criandoHa = (idade) => banco.admin.query('UPDATE pedido SET criando_desde = now() - $2::interval WHERE id = $1', [pedidoId, idade]);
  await criandoHa('59 minutes');
  assert.equal(await chamar(t.id), 'bloqueada');
  await criandoHa('61 minutes');
  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 1, falhas: 0, alertadas: 1 });
  assert.deepEqual(alertas.map((a) => a.dados), [
    { tipo: 'exclusao_execucao', codigo: 'pedido_parado', solicitacaoId: t.id, protocolo: PROTOCOLO },
  ]);
  await banco.admin.query("UPDATE solicitacao_exclusao SET pedido_parado_alertado_em = now() - interval '23 hours 59 minutes'");
  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 1, falhas: 0, alertadas: 0 });
  await banco.admin.query("UPDATE solicitacao_exclusao SET pedido_parado_alertado_em = now() - interval '24 hours 1 minute'");
  assert.equal((await ciclo()).executadas, 1);
});

test('CIT-382 CA3: pedido parado com a fila fora: sem aviso aceito, não anonimiza', TAG, async () => {
  const t = await semearTitular();
  const { pedidoId } = await semearPedidoPainel(banco.admin, { clienteId: t.clienteId, estado: 'criando' });
  await banco.admin.query("UPDATE pedido SET criando_desde = now() - interval '3 days' WHERE id = $1", [pedidoId]);
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(await ciclo({ filas: FILAS_FORA }), { executadas: 0, bloqueadas: 1, falhas: 0, alertadas: 0 });
  }
  assert.equal((await uma('solicitacao_exclusao', t.id)).pedido_parado_alertado_em, null);
});

test('CIT-382 CA3: conta e cliente de titulares diferentes → erro P0001 e nada muda nos dois', TAG, async () => {
  const t = await semearTitular();
  const vizinho = await semearTitular({ email: OUTRO_EMAIL, protocolo: PROTOCOLO_2, estado: 'recusada' });
  await banco.admin.query('UPDATE solicitacao_exclusao SET cliente_id = $2 WHERE id = $1', [t.id, vizinho.clienteId]);
  const antes = await retrato();
  await assert.rejects(chamar(t.id), { code: 'P0001' });
  assert.deepEqual(await retrato(), antes);
  assert.equal((await auditorias()).length, 0);
});

test('CIT-382 CA3: a consulta pública pelo token do pedido devolvia a fatura e passa a 404', TAG, async () => {
  const t = await semearTitular();
  await banco.admin.query("UPDATE pedido SET estado = 'aguardando_pagamento', criado_em = now() WHERE id = $1", [t.pedidoId]);
  await banco.admin.query("UPDATE assinatura SET estado = 'ativa' WHERE pedido_id = $1", [t.pedidoId]);
  const consultar = () => app.inject({ method: 'POST', url: '/api/pedidos/status', payload: { token: TOKEN_PEDIDO } });
  const antes = await consultar();
  assert.equal(antes.statusCode, 200);
  assert.ok(antes.body.includes(URL_FATURA));
  assert.equal(await chamar(t.id), 'executada');
  const depois = await consultar();
  assert.equal(depois.statusCode, 404);
  assert.ok(!depois.body.includes(URL_FATURA));
});

test('CIT-382 CA3: envio de e-mail em curso durante a anonimização não regrava a máscara', TAG, async () => {
  const t = await semearTitular();
  const pendente = async () => {
    const id = await semearEnvio({ contaId: t.contaId }, null);
    await banco.admin.query("UPDATE email_envio SET estado = 'pendente', enviado_em = NULL WHERE id = $1", [id]);
    return id;
  };
  const [enviado, falho] = [await pendente(), await pendente()];
  const destinatarioMascarado = 'ti***@exemplo.com.br';
  await emTransacao(banco.app, async (funcao) => {
    await funcao.query('SELECT public.anonimizar_cliente($1)', [t.id]);
    const marca = marcarEnviado(banco.app, enviado, 1, { destinatarioMascarado, messageId: null });
    await espera(marca, 'a marca espera a anonimização');
    await funcao.query('COMMIT');
    assert.equal(await marca, true);
  });
  await marcarFalha(banco.app, falho, 1, { erroCodigo: 'ETIMEDOUT', destinatarioMascarado, definitiva: true });
  for (const [id, estado] of [[enviado, 'enviado'], [falho, 'falhou']]) {
    const linha = await uma('email_envio', id);
    assert.deepEqual([linha.estado, linha.destinatario_mascarado], [estado, 'anonimizado']);
  }
});

// ---- CA4 ----------------------------------------------------------------------------------

test('CIT-382 CA4: depois da execução a conta fica sem sessão no Redis, a de outra conta continua e o login antigo é 401 genérico', TAG, async () => {
  await semearTitular();
  await semearContaPainel(banco.admin, { email: OUTRO_EMAIL, senha: SENHA });
  assert.equal((await entrar(EMAIL)).statusCode, 204);
  assert.equal((await entrar(EMAIL)).statusCode, 204);
  const cookieVizinho = cookieDe(await entrar(OUTRO_EMAIL));
  assert.equal(await sessoesVivas(), 3);
  assert.equal((await ciclo()).executadas, 1);
  assert.equal(await sessoesVivas(), 1);
  const vizinho = await app.inject({ method: 'GET', url: '/api/painel/sessao', cookies: { [NOME_COOKIE]: cookieVizinho } });
  assert.equal(vizinho.statusCode, 200);

  const antigo = await entrar(EMAIL);
  const inexistente = await entrar('ninguem@exemplo.com.br');
  assert.equal(antigo.statusCode, 401);
  assert.deepEqual(antigo.json(), inexistente.json());
});

test('CIT-382 CA4: Redis com erro ao encerrar as sessões → dados anonimizados mesmo assim e a sessão que sobrou é recusada (401)', TAG, async () => {
  await semearTitular();
  const cookie = cookieDe(await entrar(EMAIL));
  const sessoes = { encerrarTodas: async () => { throw Object.assign(new Error('host:porta'), { name: 'ErroRedis' }); } };
  assert.equal((await ciclo({ sessoes })).executadas, 1);
  assert.match(log.texto(), /sessões da conta anonimizada não encerradas/);
  assert.ok(!log.texto().includes('host:porta'));
  const resposta = await app.inject({ method: 'GET', url: '/api/painel/sessao', cookies: { [NOME_COOKIE]: cookie } });
  assert.equal(resposta.statusCode, 401);
});

test('CIT-382 CA4: link de senha aberto deixa de valer: validar e definir recusam, o login segue 401 e a conta fica cancelada', TAG, async () => {
  const t = await semearTitular();
  const token = gerarToken();
  const aberta = await semearSolicitacao(banco.admin, { contaId: t.contaId, token });
  const senhaNova = 'Outra-senha-ficticia-456';
  const postar = (rota, payload) => app.inject({ method: 'POST', url: `/api/painel/senha/${rota}`, headers: { origin: ORIGEM }, payload });
  assert.equal((await postar('validar', { token })).statusCode, 200, 'o link valia antes');

  assert.equal((await ciclo()).executadas, 1);
  assert.ok((await postar('validar', { token })).statusCode >= 400);
  assert.ok((await postar('definir', { token, senha: senhaNova })).statusCode >= 400);
  const linha = await uma('solicitacao_senha', aberta);
  assert.equal(linha.token_hash, null);
  assert.ok(linha.usada_em instanceof Date);
  const conta = await uma('conta_titular', t.contaId);
  assert.deepEqual([conta.estado, conta.senha_hash], ['cancelada', null]);
  for (const email of [EMAIL, conta.email]) {
    const login = await app.inject({
      method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM }, payload: { email, senha: senhaNova },
    });
    assert.equal(login.statusCode, 401, email);
  }
});

// ---- CA5 ----------------------------------------------------------------------------------

test('CIT-382 CA5: erro na função desfaz tudo, grava execucao_falha_em e alerta 1 vez a cada 24 h; o ciclo seguinte conclui', TAG, async (t) => {
  const titular = await semearTitular();
  await banco.admin.query(`CREATE FUNCTION falha_injetada() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'falha com %', OLD.email USING ERRCODE = 'XX000'; END $$`);
  await banco.admin.query('CREATE TRIGGER falha_injetada BEFORE UPDATE ON cliente FOR EACH ROW EXECUTE FUNCTION falha_injetada()');
  const limpar = () => banco.admin.query('DROP FUNCTION IF EXISTS falha_injetada() CASCADE');
  t.after(limpar);
  const { solicitacao_exclusao: _, ...antes } = await retrato();

  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 0, falhas: 1, alertadas: 1 });
  const linha = await uma('solicitacao_exclusao', titular.id);
  assert.equal(linha.estado, 'aprovada');
  assert.ok(linha.execucao_falha_em instanceof Date);
  const { solicitacao_exclusao: __, ...depois } = await retrato();
  assert.deepEqual(depois, antes, 'a transação desfez as demais tabelas');
  assert.equal((await auditorias()).length, 0);
  assert.deepEqual(alertas.map((a) => a.dados), [
    { tipo: 'exclusao_execucao', codigo: 'falha', solicitacaoId: titular.id, protocolo: PROTOCOLO },
  ]);
  assert.match(log.texto(), /XX000/);
  assert.ok(!log.texto().includes(EMAIL), 'a mensagem do banco não vai ao log');
  assert.deepEqual(await ciclo(), { executadas: 0, bloqueadas: 0, falhas: 1, alertadas: 0 });

  await limpar();
  assert.equal((await ciclo()).executadas, 1);
  assert.equal((await uma('solicitacao_exclusao', titular.id)).estado, 'executada');
});

test('CIT-382 CA5: fila fora → sem marca do alerta e o ciclo seguinte reenvia; uma falha não impede a solicitação seguinte', TAG, async () => {
  const bloqueado = await semearTitular({ decidido: '50 days' });
  await semearPedidoPainel(banco.admin, { clienteId: bloqueado.clienteId, estado: 'ativo', assinaturas: [{ tipo: 'contas', asaasId: 'sub_viva' }] });
  await semearTitular({ email: OUTRO_EMAIL, protocolo: PROTOCOLO_2 });
  assert.deepEqual(await ciclo({ filas: FILAS_FORA }), { executadas: 1, bloqueadas: 1, falhas: 0, alertadas: 0 });
  assert.equal((await uma('solicitacao_exclusao', bloqueado.id)).execucao_alertada_em, null);
  assert.equal((await ciclo()).alertadas, 1);
});

test('CIT-382 CA5: com a fila fora, a bloqueada vai para o fim e não ocupa o lote do ciclo seguinte', TAG, async () => {
  const bloqueado = await semearTitular({ decidido: '50 days' });
  await semearPedidoPainel(banco.admin, { clienteId: bloqueado.clienteId, estado: 'ativo', assinaturas: [{ tipo: 'contas', asaasId: 'sub_viva' }] });
  const livre = await semearTitular({ email: OUTRO_EMAIL, protocolo: PROTOCOLO_2 });
  assert.equal((await ciclo({ filas: FILAS_FORA, lote: 1 })).bloqueadas, 1);
  assert.equal((await ciclo({ filas: FILAS_FORA, lote: 1 })).executadas, 1);
  assert.equal((await uma('solicitacao_exclusao', livre.id)).estado, 'executada');
});

test('CIT-382 CA5: banco fora → o ciclo não lança; o laço roda ao iniciar e para no close()', TAG, async () => {
  const fora = { query: async () => { throw Object.assign(new Error('fora'), { code: 'ECONNREFUSED' }); } };
  assert.deepEqual(await ciclo({ pool: fora }), { executadas: 0, bloqueadas: 0, falhas: 0, alertadas: 0 });
  await semearTitular();
  let laco;
  const resultado = await new Promise((resolve) => {
    laco = iniciarAnonimizacaoExclusoes({ pool: banco.app, sessoes: ctx.sessoes, filas, log, aoCiclo: resolve });
  });
  await laco.close();
  assert.equal(resultado.executadas, 1);
});
