import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import { criarBancoTemporario, removerBancoTemporario, aplicarMigracoes } from './auxiliares.js';

async function contar(url, sql, parametros = []) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const resultado = await cliente.query(sql, parametros);
    return resultado.rowCount;
  } finally {
    await cliente.end();
  }
}

function funcaoDefinirAtualizadoEmExiste(url) {
  return contar(url, 'SELECT 1 FROM pg_proc WHERE proname = $1', ['definir_atualizado_em']);
}

async function linhasEmPgmigrations(url) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const resultado = await cliente.query('SELECT count(*)::int AS total FROM pgmigrations');
    return resultado.rows[0].total;
  } finally {
    await cliente.end();
  }
}

test('CA3: aplica, reverte e reaplica todas as migrações num banco vazio sem erro', async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));

  await assert.doesNotReject(
    aplicarMigracoes(url, 'up', Infinity),
    'aplicar (up) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 1, 'função definir_atualizado_em deveria existir após up');

  await assert.doesNotReject(
    aplicarMigracoes(url, 'down', Infinity),
    'reverter (down) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 0, 'função definir_atualizado_em não deveria existir após down');
  assert.equal(await linhasEmPgmigrations(url), 0, 'pgmigrations deveria ficar sem linhas após down completo');

  await assert.doesNotReject(
    aplicarMigracoes(url, 'up', Infinity),
    'reaplicar (up) não deveria rejeitar',
  );
  assert.equal(await funcaoDefinirAtualizadoEmExiste(url), 1, 'função definir_atualizado_em deveria existir após reaplicar');
});

async function consultar(url, sql, parametros = []) {
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    return (await cliente.query(sql, parametros)).rows;
  } finally {
    await cliente.end();
  }
}

const COLUNA_TOKEN = "SELECT data_type, is_nullable, character_maximum_length FROM information_schema.columns WHERE table_name = 'pedido' AND column_name = 'token_hash'";

test('CIT-69 CA2: a migração do token cria token_hash nulável, único, com CHECK, e o down a remove', async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);

  const [coluna] = await consultar(url, COLUNA_TOKEN);
  assert.equal(coluna.is_nullable, 'YES', 'pedidos antigos ficam sem token');
  assert.equal(coluna.character_maximum_length, 64);
  const [{ tem }] = await consultar(
    url,
    'SELECT has_column_privilege($1, $2, $3, $4) AS tem',
    [`${nomeBanco}_aplicacao`, 'pedido', 'token_hash', 'UPDATE'],
  );
  assert.equal(tem, true, 'o papel da aplicação grava o hash');

  // As 8 últimas: data de cancelamento pendente (CIT-289), quantidade da assinatura (CIT-83), solicitação de cancelamento (CIT-88),
  // dados cadastrais (CIT-87), solicitação de senha (CIT-71), tarefa de domínio, envio de e-mail e o token.
  await aplicarMigracoes(url, 'down', 22);
  assert.equal((await consultar(url, COLUNA_TOKEN)).length, 0, 'o down remove token_hash');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, COLUNA_TOKEN)).length, 1, 'o up reaplica token_hash');
});

test('CIT-71 CA9: down da solicitação de senha com linha → P0001; vazio, desce e sobe de novo', { tag: '@CIT-71' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000999', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id",
      [clienteId],
    );
    await cliente.query(
      "INSERT INTO solicitacao_senha (conta_titular_id, tipo, expira_em) VALUES ($1, 'primeiro_acesso', now() + interval '1 hour')",
      [contaId],
    );

    // A data de cancelamento pendente (CIT-289), a quantidade da assinatura (CIT-83) e a solicitação de cancelamento (CIT-88),
    // vazias, e os dados cadastrais (CIT-87) vêm depois e descem.
    await aplicarMigracoes(url, 'down', 18);
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await cliente.query("SELECT to_regclass('solicitacao_senha') AS t")).rows[0].t, 'solicitacao_senha');

    await cliente.query('DELETE FROM solicitacao_senha');
  } finally {
    await cliente.end();
  }
  await aplicarMigracoes(url, 'down', 1);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_senha') AS t"))[0].t, null);
  const [{ tem }] = await consultar(
    url,
    'SELECT has_column_privilege($1, $2, $3, $4) AS tem',
    [`${nomeBanco}_aplicacao`, 'conta_titular', 'senha_hash', 'UPDATE'],
  );
  assert.equal(tem, false, 'o down revoga o UPDATE da senha');
  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_senha') AS t"))[0].t, 'solicitacao_senha');
});

test('CIT-88 CA6: grants do cancelamento; down com solicitação → P0001; vazio, desce (colunas, FK, tabela e ação somem) e sobe de novo', { tag: '@CIT-88' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;

  for (const coluna of ['estado', 'solicitacao_cancelamento_id', 'encerra_em']) {
    assert.equal(await privilegio('assinatura', coluna, 'UPDATE'), true, `UPDATE assinatura.${coluna}`);
  }
  assert.equal(await privilegio('assinatura', 'valor_centavos', 'UPDATE'), true, 'CIT-83: UPDATE assinatura.valor_centavos');
  const colunas = (await consultar(
    url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento'",
  )).map((c) => c.column_name);
  // CIT-289: mais 4 colunas de controle e UPDATE na data e nelas; CIT-290: mais 7 e UPDATE em `estado` e nelas.
  assert.equal(colunas.length, 20);
  const inseriveis = ['conta_titular_id', 'cliente_id', 'protocolo', 'motivo', 'comentario', 'encerra_em'];
  const atualizaveis = [
    'encerra_em', 'data_tentada_em', 'data_falha', 'data_alertada_em', 'data_geracao', 'estado', 'efetivada_em',
    'efetivacao_tentada_em', 'efetivacao_falha', 'efetivacao_falhas', 'efetivacao_alertada_em', 'efetivacao_geracao'
  ];
  for (const coluna of colunas) {
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'UPDATE'), atualizaveis.includes(coluna), `UPDATE ${coluna}`);
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'SELECT'), true, `SELECT ${coluna}`);
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'INSERT'), inseriveis.includes(coluna), `INSERT ${coluna}`);
  }
  const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, 'solicitacao_cancelamento', 'DELETE']);
  assert.equal(apaga, false);

  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000988', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id", [clienteId],
    );
    await cliente.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, 'CAN-20261201-7K3M9QX2', 'preco', current_date)`,
      [contaId, clienteId],
    );
    // A quantidade da assinatura (CIT-83), vazia, e a data pendente (CIT-289), com a solicitação já com data, vêm depois e
    // descem antes.
    await aplicarMigracoes(url, 'down', 16);
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await cliente.query("SELECT to_regclass('solicitacao_cancelamento') AS t")).rows[0].t, 'solicitacao_cancelamento');
    await cliente.query('DELETE FROM solicitacao_cancelamento');
  } finally {
    await cliente.end();
  }

  await aplicarMigracoes(url, 'down', 1);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_cancelamento') AS t"))[0].t, null);
  assert.equal((await consultar(
    url,
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'assinatura' AND column_name IN ('solicitacao_cancelamento_id', 'encerra_em')`,
  )).length, 0);
  assert.equal((await consultar(
    url, "SELECT 1 FROM pg_constraint WHERE conname IN ('assinatura_solicitacao_cancelamento_fk', 'assinatura_cancelamento_check')",
  )).length, 0);
  const [{ definicao }] = await consultar(
    url, "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  assert.ok(!definicao.includes('cancelamento_solicitado'));
  assert.equal(await privilegio('assinatura', 'estado', 'UPDATE'), false, 'o down revoga o UPDATE do estado');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal((await consultar(url, "SELECT to_regclass('solicitacao_cancelamento') AS t"))[0].t, 'solicitacao_cancelamento');
  assert.equal(await privilegio('assinatura', 'estado', 'UPDATE'), true);
});

test('CIT-83 CA9: grants e CHECKs da quantidade e da alteração; down com alteração → P0001; vazio, desce e sobe de novo', { tag: '@CIT-83' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;
  const colunasDe = async (tabela) => (await consultar(
    url, 'SELECT column_name FROM information_schema.columns WHERE table_name = $1', [tabela],
  )).map((c) => c.column_name);

  const GRANTS = {
    assinatura_quantidade: { insert: ['assinatura_id', 'tipo', 'quantidade'], update: ['quantidade'] },
    assinatura_alteracao: {
      insert: ['assinatura_id', 'tipo', 'de', 'para', 'valor_anterior_centavos', 'valor_novo_centavos', 'versao_tabela',
        'autor_tipo', 'autor_id'],
      update: ['estado', 'falha_motivo', 'concluida_em', 'alertado_em', 'geracao', 'tentado_em'],
    },
  };
  for (const [tabela, { insert, update }] of Object.entries(GRANTS)) {
    for (const coluna of await colunasDe(tabela)) {
      assert.equal(await privilegio(tabela, coluna, 'SELECT'), true, `SELECT ${tabela}.${coluna}`);
      assert.equal(await privilegio(tabela, coluna, 'INSERT'), insert.includes(coluna), `INSERT ${tabela}.${coluna}`);
      assert.equal(await privilegio(tabela, coluna, 'UPDATE'), update.includes(coluna), `UPDATE ${tabela}.${coluna}`);
    }
    const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, tabela, 'DELETE']);
    assert.equal(apaga, false, `DELETE ${tabela}`);
  }

  const cliente = new Client({ connectionString: url });
  await cliente.connect();
  const codigo = (promessa) => promessa.then(() => null, (erro) => erro.code);
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '12345678909', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: pedidoId }] } = await cliente.query(
      `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos, versao_tabela_precos,
                           contato_nome, contato_email, contato_telefone, aceite_em, versao_termos, versao_privacidade, ip_aceite)
       VALUES ($1, gen_random_uuid(), repeat('a', 64), 'ativo', 'mensal', '{}'::jsonb, 4000, 'v', 'Titular Ficticio',
               'titular@exemplo.com.br', '11999990000', now(), '0.1', 'p1', '127.0.0.1') RETURNING id`,
      [clienteId],
    );
    const { rows: [{ id: assinaturaId }] } = await cliente.query(
      `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
       VALUES ($1, $2, 'contas', 'mensal', 4000, 'sub_stub_contas') RETURNING id`,
      [pedidoId, clienteId],
    );
    const alteracao = (de, para) => cliente.query(
      `INSERT INTO assinatura_alteracao (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos,
                                         versao_tabela, autor_tipo, autor_id)
       VALUES ($1, '5gb', $2, $3, 4000, 4750, 'v', 'sistema', gen_random_uuid())`,
      [assinaturaId, de, para],
    );
    assert.equal(await codigo(cliente.query(
      "INSERT INTO assinatura_quantidade (assinatura_id, tipo, quantidade) VALUES ($1, '5gb', 501)", [assinaturaId],
    )), '23514', 'quantidade 501');
    assert.equal(await codigo(alteracao(4, 4)), '23514', 'de = para');
    await alteracao(4, 5);
    assert.equal(await codigo(alteracao(5, 6)), '23505', '2ª pendente');

    // A data de cancelamento pendente (CIT-289), sem solicitação, vem depois e desce antes.
    await aplicarMigracoes(url, 'down', 15);
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await cliente.query("SELECT to_regclass('assinatura_alteracao') AS t")).rows[0].t, 'assinatura_alteracao');
    await cliente.query('DELETE FROM assinatura_alteracao');
  } finally {
    await cliente.end();
  }

  await aplicarMigracoes(url, 'down', 1);
  for (const tabela of ['assinatura_alteracao', 'assinatura_quantidade']) {
    assert.equal((await consultar(url, 'SELECT to_regclass($1) AS t', [tabela]))[0].t, null, tabela);
  }
  assert.equal(await privilegio('assinatura', 'valor_centavos', 'UPDATE'), false, 'o down revoga o UPDATE do valor');
  const [{ definicao }] = await consultar(
    url, "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  assert.ok(!definicao.includes('assinatura_alterada'));
  assert.ok(definicao.includes('cancelamento_solicitado'));

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal(await privilegio('assinatura', 'valor_centavos', 'UPDATE'), true);
});

test('CIT-289 CA10: data pendente: grants só nas colunas de controle, CHECKs, down com solicitação sem data → P0001; vazio, desce e sobe de novo', { tag: '@CIT-289' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;
  const CONTROLE = ['encerra_em', 'data_tentada_em', 'data_falha', 'data_alertada_em', 'data_geracao'];

  // Colunas novas existem; `encerra_em` aceita nulo.
  const colunas = (await consultar(
    url, "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento'",
  ));
  const nomes = colunas.map((c) => c.column_name);
  for (const coluna of CONTROLE) assert.ok(nomes.includes(coluna), `coluna ${coluna}`);
  assert.equal(colunas.find((c) => c.column_name === 'encerra_em').is_nullable, 'YES');

  // UPDATE só nas colunas de controle; INSERT e SELECT como antes; sem DELETE.
  const inseriveis = ['conta_titular_id', 'cliente_id', 'protocolo', 'motivo', 'comentario', 'encerra_em'];
  for (const coluna of nomes) {
    assert.equal(
      await privilegio('solicitacao_cancelamento', coluna, 'UPDATE'),
      CONTROLE.includes(coluna) || coluna === 'estado' || coluna.startsWith('efetiva'),
      `UPDATE ${coluna}`,
    );
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'SELECT'), true, `SELECT ${coluna}`);
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'INSERT'), inseriveis.includes(coluna), `INSERT ${coluna}`);
  }
  const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, 'solicitacao_cancelamento', 'DELETE']);
  assert.equal(apaga, false);
  const [{ definicao }] = await consultar(
    url, "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  assert.ok(definicao.includes('cancelamento_data_calculada'));

  const cliente = new Client({ connectionString: url });
  const aplicacao = new Client({ connectionString: url, options: `-c role=${papel}` });
  await cliente.connect();
  await aplicacao.connect();
  const codigo = (promessa) => promessa.then(() => null, (erro) => erro.code);
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000977', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id", [clienteId],
    );
    // O papel da aplicação registra sem data (INSERT sem `encerra_em`).
    const { rows: [{ id: solicitacaoId }] } = await aplicacao.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo)
       VALUES ($1, $2, 'CAN-20261201-7K3M9QX2', 'preco') RETURNING id`,
      [contaId, clienteId],
    );
    const { rows: [{ id: pedidoId }] } = await cliente.query(
      `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos, versao_tabela_precos,
                           contato_nome, contato_email, contato_telefone, aceite_em, versao_termos, versao_privacidade, ip_aceite)
       VALUES ($1, gen_random_uuid(), repeat('a', 64), 'ativo', 'mensal', '{}'::jsonb, 4000, 'v', 'Titular Ficticio',
               'titular@exemplo.com.br', '11999990000', now(), '0.1', 'p1', '127.0.0.1') RETURNING id`,
      [clienteId],
    );
    const { rows: [{ id: assinaturaId }] } = await cliente.query(
      `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
       VALUES ($1, $2, 'contas', 'mensal', 4000, 'sub_stub_contas') RETURNING id`,
      [pedidoId, clienteId],
    );

    // CHECK da assinatura: em `cancelamento_solicitado` basta a solicitação (data pode faltar); a data sem solicitação, não.
    assert.equal(await codigo(aplicacao.query(
      "UPDATE assinatura SET estado = 'cancelamento_solicitado' WHERE id = $1", [assinaturaId],
    )), '23514', 'cancelamento_solicitado sem solicitação');
    assert.equal(await codigo(aplicacao.query(
      'UPDATE assinatura SET encerra_em = current_date WHERE id = $1', [assinaturaId],
    )), '23514', 'data sem solicitação');
    assert.equal(await codigo(aplicacao.query(
      "UPDATE assinatura SET estado = 'cancelamento_solicitado', solicitacao_cancelamento_id = $2, encerra_em = NULL WHERE id = $1",
      [assinaturaId, solicitacaoId],
    )), null, 'cancelamento_solicitado com solicitação e sem data');

    // O papel da aplicação grava os campos de controle e a data; não toca `motivo`, `comentario` nem `protocolo` (o `estado` é da CIT-290, com trigger).
    assert.equal(await codigo(aplicacao.query(
      `UPDATE solicitacao_cancelamento SET data_tentada_em = now(), data_falha = 'http_5xx', data_alertada_em = now(),
              data_geracao = 1 WHERE id = $1`, [solicitacaoId],
    )), null, 'UPDATE das colunas de controle');
    for (const coluna of ['motivo', 'comentario', 'protocolo', 'solicitado_em']) {
      const valor = { motivo: "'outro'", comentario: "'x'", protocolo: "'CAN-20261201-AAAAAAAA'", solicitado_em: 'now()' }[coluna];
      assert.equal(await codigo(aplicacao.query(`UPDATE solicitacao_cancelamento SET ${coluna} = ${valor} WHERE id = $1`, [solicitacaoId])),
        '42501', `UPDATE ${coluna} recusado`);
    }
    assert.equal(await codigo(aplicacao.query('DELETE FROM solicitacao_cancelamento WHERE id = $1', [solicitacaoId])), '42501', 'DELETE recusado');

    // CHECKs das colunas de controle.
    assert.equal(await codigo(cliente.query(
      "UPDATE solicitacao_cancelamento SET data_falha = 'Invalido-com-maiuscula' WHERE id = $1", [solicitacaoId],
    )), '23514', 'data_falha fora do padrão');
    assert.equal(await codigo(cliente.query(
      'UPDATE solicitacao_cancelamento SET data_geracao = -1 WHERE id = $1', [solicitacaoId],
    )), '23514', 'data_geracao negativa');

    // A efetivação (CIT-290), sem solicitação efetivada, vem depois e desce antes.
    await aplicarMigracoes(url, 'down', 14);

    // Down recusado com solicitação sem data (e assinatura em `cancelamento_solicitado` sem data).
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await consultar(url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento' AND column_name = 'data_geracao'")).length, 1);

    // Com data gravada na solicitação e na assinatura, o down passa.
    await cliente.query('UPDATE solicitacao_cancelamento SET encerra_em = current_date + 9 WHERE id = $1', [solicitacaoId]);
    await cliente.query('UPDATE assinatura SET encerra_em = current_date + 9 WHERE id = $1', [assinaturaId]);
  } finally {
    await aplicacao.end();
    await cliente.end();
  }

  await aplicarMigracoes(url, 'down', 1);
  const depois = (await consultar(
    url, "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento'",
  ));
  for (const coluna of CONTROLE.slice(1)) assert.ok(!depois.some((c) => c.column_name === coluna), `${coluna} removida`);
  assert.equal(depois.find((c) => c.column_name === 'encerra_em').is_nullable, 'NO', 'NOT NULL restaurado');
  const [{ definicao: aposDown }] = await consultar(
    url, "SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = 'auditoria_acao_check'",
  );
  assert.ok(!aposDown.includes('cancelamento_data_calculada'));
  assert.ok(aposDown.includes('assinatura_alterada'));
  assert.equal(await privilegio('solicitacao_cancelamento', 'encerra_em', 'UPDATE'), false, 'o down revoga o UPDATE da data');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal(await privilegio('solicitacao_cancelamento', 'data_geracao', 'UPDATE'), true);
  assert.equal(await privilegio('solicitacao_cancelamento', 'motivo', 'UPDATE'), false);
});

test('CIT-290 CA12: efetivação: grants por coluna, CHECKs, trigger de transição, down com efetivada → P0001; vazio, desce e sobe de novo', { tag: '@CIT-290' }, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;
  const COLUNAS_SOLICITACAO = [
    'estado', 'efetivada_em', 'efetivacao_tentada_em', 'efetivacao_falha', 'efetivacao_falhas', 'efetivacao_alertada_em',
    'efetivacao_geracao',
  ];
  const COLUNAS_ASSINATURA = [
    'asaas_encerrada_em', 'asaas_encerramento', 'pendencia_codigos', 'pendencia_alertada_em', 'asaas_put_recusado_em',
  ];

  for (const coluna of COLUNAS_SOLICITACAO) {
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'UPDATE'), true, `UPDATE solicitacao ${coluna}`);
  }
  for (const coluna of COLUNAS_ASSINATURA) assert.equal(await privilegio('assinatura', coluna, 'UPDATE'), true, `UPDATE assinatura ${coluna}`);
  for (const coluna of ['motivo', 'comentario', 'protocolo', 'solicitado_em']) {
    assert.equal(await privilegio('solicitacao_cancelamento', coluna, 'UPDATE'), false, `UPDATE ${coluna} recusado`);
  }
  const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, 'solicitacao_cancelamento', 'DELETE']);
  assert.equal(apaga, false);

  const cliente = new Client({ connectionString: url });
  const aplicacao = new Client({ connectionString: url, options: `-c role=${papel}` });
  await cliente.connect();
  await aplicacao.connect();
  const codigo = (promessa) => promessa.then(() => null, (erro) => erro.code);
  try {
    const { rows: [{ id: clienteId }] } = await cliente.query(
      `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
       VALUES ('fisica', '30000000977', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    );
    const { rows: [{ id: contaId }] } = await cliente.query(
      "INSERT INTO conta_titular (cliente_id, email) VALUES ($1, 'titular@exemplo.com.br') RETURNING id", [clienteId],
    );
    const { rows: [{ id: solicitacaoId }] } = await cliente.query(
      `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
       VALUES ($1, $2, 'CAN-20261201-7K3M9QX2', 'preco', current_date + 9) RETURNING id`,
      [contaId, clienteId],
    );
    const { rows: [{ id: pedidoId }] } = await cliente.query(
      `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos, versao_tabela_precos,
                           contato_nome, contato_email, contato_telefone, aceite_em, versao_termos, versao_privacidade, ip_aceite)
       VALUES ($1, gen_random_uuid(), repeat('a', 64), 'ativo', 'mensal', '{}'::jsonb, 4000, 'v', 'Titular Ficticio',
               'titular@exemplo.com.br', '11999990000', now(), '0.1', 'p1', '127.0.0.1') RETURNING id`,
      [clienteId],
    );
    const { rows: [{ id: assinaturaId }] } = await cliente.query(
      `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
       VALUES ($1, $2, 'contas', 'mensal', 4000, 'sub_ficticio_contas') RETURNING id`,
      [pedidoId, clienteId],
    );

    // O papel da aplicação não toca `motivo` e não apaga.
    assert.equal(await codigo(aplicacao.query("UPDATE solicitacao_cancelamento SET motivo = 'outro' WHERE id = $1", [solicitacaoId])), '42501', 'UPDATE motivo');
    assert.equal(await codigo(aplicacao.query('DELETE FROM solicitacao_cancelamento WHERE id = $1', [solicitacaoId])), '42501', 'DELETE');

    // CHECKs: `efetivada` exige `efetivada_em`; código de falha no padrão; pendências na lista; encerramento em par.
    assert.equal(await codigo(cliente.query(
      "UPDATE solicitacao_cancelamento SET estado = 'efetivada' WHERE id = $1", [solicitacaoId],
    )), '23514', 'efetivada sem efetivada_em');
    assert.equal(await codigo(cliente.query(
      "UPDATE solicitacao_cancelamento SET efetivacao_falha = 'Invalido-com-maiuscula' WHERE id = $1", [solicitacaoId],
    )), '23514', 'efetivacao_falha fora do padrão');
    assert.equal(await codigo(cliente.query(
      'UPDATE solicitacao_cancelamento SET efetivacao_falhas = -1 WHERE id = $1', [solicitacaoId],
    )), '23514', 'efetivacao_falhas negativa');
    assert.equal(await codigo(cliente.query(
      "UPDATE assinatura SET pendencia_codigos = ARRAY['outro_codigo'] WHERE id = $1", [assinaturaId],
    )), '23514', 'pendencia_codigos fora da lista');
    assert.equal(await codigo(cliente.query(
      "UPDATE assinatura SET asaas_encerrada_em = now() WHERE id = $1", [assinaturaId],
    )), '23514', 'asaas_encerrada_em sem asaas_encerramento');
    assert.equal(await codigo(cliente.query(
      "UPDATE assinatura SET asaas_encerramento = 'outro' WHERE id = $1", [assinaturaId],
    )), '23514', 'asaas_encerramento fora da lista');
    assert.equal(await codigo(aplicacao.query(
      `UPDATE assinatura SET asaas_encerrada_em = now(), asaas_encerramento = 'data_fim',
              pendencia_codigos = ARRAY['divida_em_aberto', 'a_conferir'], pendencia_alertada_em = now() WHERE id = $1`, [assinaturaId],
    )), null, 'o papel da aplicação grava as colunas da fase A e B');

    // Trigger: aberta → efetivada passa (papel da aplicação); efetivada → aberta é recusada.
    assert.equal(await codigo(aplicacao.query(
      "UPDATE solicitacao_cancelamento SET estado = 'efetivada', efetivada_em = now() WHERE id = $1", [solicitacaoId],
    )), null, 'aberta → efetivada');
    assert.equal(await codigo(cliente.query(
      "UPDATE solicitacao_cancelamento SET estado = 'aberta', efetivada_em = NULL WHERE id = $1", [solicitacaoId],
    )), 'P0001', 'efetivada → aberta');

    // Down recusado com solicitação efetivada (e com assinatura encerrada no Asaas).
    await assert.rejects(aplicarMigracoes(url, 'down', 14), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));
    assert.equal((await consultar(url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'solicitacao_cancelamento' AND column_name = 'efetivada_em'")).length, 1);

    // Sem efetivada nem assinatura encerrada, o down passa.
    await cliente.query('ALTER TABLE solicitacao_cancelamento DISABLE TRIGGER solicitacao_cancelamento_transicao');
    await cliente.query("UPDATE solicitacao_cancelamento SET estado = 'aberta', efetivada_em = NULL WHERE id = $1", [solicitacaoId]);
    await cliente.query('ALTER TABLE solicitacao_cancelamento ENABLE TRIGGER solicitacao_cancelamento_transicao');
    await cliente.query('UPDATE assinatura SET asaas_encerrada_em = NULL, asaas_encerramento = NULL WHERE id = $1', [assinaturaId]);
  } finally {
    await aplicacao.end();
    await cliente.end();
  }

  await aplicarMigracoes(url, 'down', 1);
  const colunas = (await consultar(
    url, "SELECT column_name FROM information_schema.columns WHERE table_name IN ('solicitacao_cancelamento', 'assinatura')",
  )).map((c) => c.column_name);
  for (const coluna of [...COLUNAS_SOLICITACAO.slice(1), ...COLUNAS_ASSINATURA]) assert.ok(!colunas.includes(coluna), `${coluna} removida`);
  assert.equal(await privilegio('solicitacao_cancelamento', 'estado', 'UPDATE'), false, 'o down revoga o UPDATE do estado');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.equal(await privilegio('solicitacao_cancelamento', 'efetivada_em', 'UPDATE'), true);
  assert.equal(await privilegio('solicitacao_cancelamento', 'motivo', 'UPDATE'), false);
});

// ---------------------------------------------------------------------------
// CIT-291 CA11: expiração do pedido (estado `expirado`, colunas de controle, ação da auditoria)
// ---------------------------------------------------------------------------

const TAG_291 = { tag: '@CIT-291' };
const COLUNAS_PEDIDO_291 = [
  'expiracao_tentada_em', 'expiracao_falhas', 'expiracao_falha', 'expiracao_alertada_em', 'expiracao_parcial_alertada_em',
  'expiracao_vencimento', 'expiracao_cobrancas_removidas',
];

async function semearPedidoEAssinatura(url, documento) {
  const [{ id: clienteId }] = await consultar(
    url,
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', $1, 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000') RETURNING id`,
    [documento],
  );
  const [{ id: pedidoId }] = await consultar(
    url,
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, ciclo, itens, total_centavos, versao_tabela_precos,
                         contato_nome, contato_email, contato_telefone, aceite_em, versao_termos, versao_privacidade, ip_aceite)
     VALUES ($1, gen_random_uuid(), repeat('a', 64), 'aguardando_pagamento', 'mensal', '{}'::jsonb, 4000, 'v', 'Titular Ficticio',
             'titular@exemplo.com.br', '11999990000', now(), '0.1', 'p1', '127.0.0.1') RETURNING id`,
    [clienteId],
  );
  const [{ id: assinaturaId }] = await consultar(
    url,
    `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, asaas_assinatura_id)
     VALUES ($1, $2, 'contas', 'mensal', 4000, 'sub_ficticio_contas') RETURNING id`,
    [pedidoId, clienteId],
  );
  return { pedidoId, assinaturaId };
}

const definicaoDe = async (url, nome) => (await consultar(
  url, 'SELECT pg_get_constraintdef(oid) AS definicao FROM pg_constraint WHERE conname = $1', [nome],
))[0].definicao;

test('CIT-291 CA11: o CHECK do estado do pedido aceita expirado e os 9 estados anteriores', TAG_291, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);

  const definicao = await definicaoDe(url, 'pedido_estado_check');

  for (const estado of [
    'criando', 'aguardando_pagamento', 'falhou_na_criacao', 'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio',
    'pago', 'ativo', 'falha_no_provisionamento', 'cancelado', 'expirado',
  ]) assert.ok(definicao.includes(`'${estado}'`), estado);
});

test('CIT-291 CA11: o CHECK da auditoria aceita pedido_expirado e mantém as ações anteriores', TAG_291, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);

  const definicao = await definicaoDe(url, 'auditoria_acao_check');

  for (const acao of ['pedido_expirado', 'cancelamento_data_calculada', 'assinatura_alterada', 'cancelamento_solicitado', 'login']) {
    assert.ok(definicao.includes(`'${acao}'`), acao);
  }
});

test('CIT-291 CA11: o papel da aplicação atualiza as colunas da expiração, não apaga e as colunas nascem com os padrões', TAG_291, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const papel = `${nomeBanco}_aplicacao`;
  const privilegio = async (tabela, coluna, tipo) => (await consultar(
    url, 'SELECT has_column_privilege($1, $2, $3, $4) AS tem', [papel, tabela, coluna, tipo],
  ))[0].tem;

  for (const coluna of COLUNAS_PEDIDO_291) assert.equal(await privilegio('pedido', coluna, 'UPDATE'), true, `UPDATE pedido.${coluna}`);
  assert.equal(await privilegio('assinatura', 'expiracao_cobrancas', 'UPDATE'), true, 'UPDATE assinatura.expiracao_cobrancas');
  assert.equal(await privilegio('assinatura', 'expiracao_cobrancas_confirmadas', 'UPDATE'), true, 'UPDATE assinatura.expiracao_cobrancas_confirmadas');
  for (const coluna of COLUNAS_PEDIDO_291.filter((c) => c !== 'expiracao_falhas')) {
    assert.equal(await privilegio('pedido', coluna, 'INSERT'), false, `INSERT pedido.${coluna}`);
  }
  const [{ apaga }] = await consultar(url, 'SELECT has_table_privilege($1, $2, $3) AS apaga', [papel, 'pedido', 'DELETE']);
  assert.equal(apaga, false);

  const { pedidoId, assinaturaId } = await semearPedidoEAssinatura(url, '30000000991');
  const [pedido] = await consultar(url, `SELECT expiracao_falhas, expiracao_cobrancas_removidas, expiracao_falha, expiracao_vencimento,
                                                expiracao_tentada_em FROM pedido WHERE id = $1`, [pedidoId]);
  assert.deepEqual(pedido, {
    expiracao_falhas: 0, expiracao_cobrancas_removidas: 0, expiracao_falha: null, expiracao_vencimento: null, expiracao_tentada_em: null,
  });
  const [assinatura] = await consultar(url, 'SELECT expiracao_cobrancas FROM assinatura WHERE id = $1', [assinaturaId]);
  assert.deepEqual(assinatura.expiracao_cobrancas, []);
});

for (const [rotulo, marcar, limpar] of [
  ['pedido expirado', "UPDATE pedido SET estado = 'expirado' WHERE id = $1", "UPDATE pedido SET estado = 'aguardando_pagamento' WHERE id = $1"],
  [
    'corte gravado (expiracao_vencimento)',
    "UPDATE pedido SET expiracao_vencimento = '2026-11-06' WHERE id = $1",
    'UPDATE pedido SET expiracao_vencimento = NULL WHERE id = $1',
  ],
]) {
  test(`CIT-291 CA11: o down é recusado (P0001) com ${rotulo} e as colunas continuam`, TAG_291, async (t) => {
    const { nomeBanco, url } = await criarBancoTemporario();
    t.after(() => removerBancoTemporario(nomeBanco));
    await aplicarMigracoes(url, 'up', Infinity);
    const { pedidoId } = await semearPedidoEAssinatura(url, '30000000992');
    await consultar(url, marcar, [pedidoId]);

    await aplicarMigracoes(url, 'down', 12); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101), inadimplencia (CIT-79), dns_verificacao (CIT-74), dns (CIT-333), provisionamento (CIT-68) e skymail_chamada (CIT-67), vazias, saem antes da migração testada
    await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));

    assert.equal((await consultar(url, "SELECT 1 FROM information_schema.columns WHERE table_name = 'pedido' AND column_name = 'expiracao_vencimento'")).length, 1);
    await consultar(url, limpar, [pedidoId]);
    await assert.doesNotReject(aplicarMigracoes(url, 'down', 1), 'limpo, o down passa');
  });
}

test('CIT-291 CA11: o down é recusado (P0001) com cobranças guardadas numa assinatura e passa depois de esvaziá-las', TAG_291, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);
  const { assinaturaId } = await semearPedidoEAssinatura(url, '30000000993');
  await consultar(url, "UPDATE assinatura SET expiracao_cobrancas = ARRAY['pay_ficticio_1'] WHERE id = $1", [assinaturaId]);

  await aplicarMigracoes(url, 'down', 12); // pedido_retido (CIT-481), caixa_adicional (CIT-84), cupom (CIT-100), exclusao-aprovacao (CIT-382), pedido_addon (CIT-76), cobranca_aviso (CIT-102), solicitacao_exclusao (CIT-101), inadimplencia (CIT-79), dns_verificacao (CIT-74), dns (CIT-333), provisionamento (CIT-68) e skymail_chamada (CIT-67), vazias, saem antes da migração testada
  await assert.rejects(aplicarMigracoes(url, 'down', 1), (erro) => erro.code === 'P0001' || /down recusado/.test(erro.message));

  assert.equal((await consultar(url, "SELECT 1 FROM information_schema.columns WHERE table_name = 'assinatura' AND column_name = 'expiracao_cobrancas'")).length, 1);
  await consultar(url, "UPDATE assinatura SET expiracao_cobrancas = '{}' WHERE id = $1", [assinaturaId]);
  await assert.doesNotReject(aplicarMigracoes(url, 'down', 1));
});

test('CIT-291 CA11: o down limpo remove as colunas, devolve os CHECKs anteriores e o up reaplica', TAG_291, async (t) => {
  const { nomeBanco, url } = await criarBancoTemporario();
  t.after(() => removerBancoTemporario(nomeBanco));
  await aplicarMigracoes(url, 'up', Infinity);

  await aplicarMigracoes(url, 'down', 13);

  const colunas = (await consultar(
    url, "SELECT column_name FROM information_schema.columns WHERE table_name IN ('pedido', 'assinatura')",
  )).map((c) => c.column_name);
  for (const coluna of [...COLUNAS_PEDIDO_291, 'expiracao_cobrancas', 'expiracao_cobrancas_confirmadas']) assert.ok(!colunas.includes(coluna), `${coluna} removida`);
  assert.ok(!(await definicaoDe(url, 'pedido_estado_check')).includes("'expirado'"));
  const acoes = await definicaoDe(url, 'auditoria_acao_check');
  assert.ok(!acoes.includes("'pedido_expirado'"));
  assert.ok(acoes.includes("'cancelamento_data_calculada'"), 'as ações anteriores continuam aceitas');

  await aplicarMigracoes(url, 'up', Infinity);
  assert.ok((await definicaoDe(url, 'pedido_estado_check')).includes("'expirado'"));
  assert.ok((await definicaoDe(url, 'auditoria_acao_check')).includes("'pedido_expirado'"));
});
