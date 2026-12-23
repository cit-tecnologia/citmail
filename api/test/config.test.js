import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redis } from 'ioredis';
import {
  carregarConfig, carregarConfigBanco, carregarConfigFila, carregarConfigWorker, lerPainelLimiteSegredo, lerPainelUrlBase, lerWebmailUrl,
} from '../src/config.js';
import { construirApp } from '../src/app.js';
import { PRIVACIDADE_PROVISORIA, TERMOS_MINUTA } from '../src/pedidos/aceite.js';
import { criarCapturaDeLog, criarConfigTeste, urlRedisTeste } from './auxiliares.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { ambienteSkymail } from './skymail-fixtures.js';

// `carregarConfig(env = process.env)`: aceita um objeto de ambiente
// explícito (conferido em `api/src/config.js`), então os testes abaixo não
// precisam mutar `process.env` global.

const AMBIENTE_BASE = {
  DATABASE_URL: 'postgres://postgres@127.0.0.1:55433/postgres',
  CORS_ORIGENS: 'http://127.0.0.1:4200',
  NODE_ENV: 'test',
};

const VALORES_CORS_INVALIDOS = ['*', '', 'http://127.0.0.1:4200,*'];

for (const corsOrigens of VALORES_CORS_INVALIDOS) {
  test(`CA5: carregarConfig lança erro com CORS_ORIGENS = ${JSON.stringify(corsOrigens)}`, () => {
    assert.throws(() => carregarConfig({ ...AMBIENTE_BASE, CORS_ORIGENS: corsOrigens }));
  });
}

test('CA5: carregarConfig lança erro sem DATABASE_URL', () => {
  const { DATABASE_URL: _descartado, ...ambienteSemBanco } = AMBIENTE_BASE;
  assert.throws(() => carregarConfig(ambienteSemBanco));
});

test('CA5: a mensagem de erro cita o nome da variável, não o valor do segredo', () => {
  const { DATABASE_URL: _descartado, ...ambienteSemBanco } = AMBIENTE_BASE;

  assert.throws(
    () => carregarConfig(ambienteSemBanco),
    (erro) => {
      assert.match(erro.message, /DATABASE_URL/);
      return true;
    },
  );
});

// Revisão: origem precisa ser exata (esquema://host[:porta], sem caminho nem
// barra final); `origemExata` usa `new URL(origem).origin === origem`.
const VALORES_CORS_SEM_ORIGEM_EXATA = [
  'null',
  '127.0.0.1:4200',
  'http://127.0.0.1:4200/painel',
  'http://127.0.0.1:4200/',
];

for (const origemInvalida of VALORES_CORS_SEM_ORIGEM_EXATA) {
  test(`Revisão: carregarConfig lança erro com CORS_ORIGENS não exata (${JSON.stringify(origemInvalida)})`, () => {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, CORS_ORIGENS: origemInvalida }),
      (erro) => {
        assert.equal(
          erro.message,
          'CORS_ORIGENS inválida: cada item deve ser uma origem exata (esquema://host[:porta], sem caminho nem barra final)',
        );
        return true;
      },
    );
  });
}

test('Revisão: NODE_ENV inválido lança erro com a lista de valores aceitos', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'homologacao' }),
    (erro) => {
      assert.equal(erro.message, 'NODE_ENV inválida: use production, development ou test');
      return true;
    },
  );
});

test('Revisão: NODE_ENV ausente vira "production" (falha fechada) e desativa POST /api/exemplos', async (t) => {
  const { NODE_ENV: _descartado, ...ambienteSemNodeEnv } = AMBIENTE_BASE;

  const config = carregarConfig(ambienteSemNodeEnv);
  assert.equal(config.nodeEnv, 'production');

  // Pool falso: o teste não usa /api/health, só confirma o efeito de
  // nodeEnv sobre o registro (ou não) da rota de exemplo.
  const poolFalso = { async query() { return { rows: [] }; }, on() {}, async end() {} };
  const captura = criarCapturaDeLog();
  const app = construirApp(config, { pool: poolFalso, logStream: captura.stream });
  t.after(() => app.close());

  const resposta = await app.inject({
    method: 'POST',
    url: '/api/exemplos',
    payload: { titulo: 'Teste', quantidade: 2 },
  });

  assert.equal(resposta.statusCode, 404);
});

// CIT-56 (CA5): configuração por processo. `carregarConfig` ganha `redisUrl`
// (opcional) e os parâmetros da fila; `carregarConfigFila` (CLI) exige
// REDIS_URL em qualquer ambiente e não exige banco/CORS; `carregarConfigWorker`
// (worker) soma o Telegram, obrigatório só em produção.

const VALORES_FILA_TENTATIVAS_INVALIDOS = ['0', '21', '2.5', 'abc', '1e1', '0x10', ' 5'];
for (const valor of VALORES_FILA_TENTATIVAS_INVALIDOS) {
  test(`CA5: carregarConfig lança erro com FILA_TENTATIVAS = ${JSON.stringify(valor)}`, () => {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, FILA_TENTATIVAS: valor }),
      (erro) => { assert.match(erro.message, /FILA_TENTATIVAS/); return true; },
    );
  });
}

const VALORES_FILA_BACKOFF_MS_INVALIDOS = ['0', '-1', 'abc', '3600001', '1e3', '0x10'];
for (const valor of VALORES_FILA_BACKOFF_MS_INVALIDOS) {
  test(`CA5: carregarConfig lança erro com FILA_BACKOFF_MS = ${JSON.stringify(valor)}`, () => {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, FILA_BACKOFF_MS: valor }),
      (erro) => { assert.match(erro.message, /FILA_BACKOFF_MS/); return true; },
    );
  });
}

test('CA5: FILA_TENTATIVAS e FILA_BACKOFF_MS ausentes ou vazias usam os padrões (8 e 60000)', () => {
  const configAusente = carregarConfig(AMBIENTE_BASE);
  assert.equal(configAusente.filaTentativas, 8);
  assert.equal(configAusente.filaBackoffMs, 60000);

  const configVazia = carregarConfig({ ...AMBIENTE_BASE, FILA_TENTATIVAS: '', FILA_BACKOFF_MS: '' });
  assert.equal(configVazia.filaTentativas, 8);
  assert.equal(configVazia.filaBackoffMs, 60000);
});

test('CA5: FILA_PREFIXO com ":" lança erro citando a variável', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, FILA_PREFIXO: 'citmail:x' }),
    (erro) => { assert.match(erro.message, /FILA_PREFIXO/); return true; },
  );
});

test('CA5(a): carregarConfig aceita ambiente de produção sem REDIS_URL e sem Telegram (API não exige fila)', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'production' });
  assert.equal(config.redisUrl, undefined);
});

test('CA5(b): carregarConfigFila exige REDIS_URL mesmo sem DATABASE_URL/CORS_ORIGENS', () => {
  assert.throws(
    () => carregarConfigFila({ NODE_ENV: 'development' }),
    (erro) => { assert.match(erro.message, /REDIS_URL/); return true; },
  );
});

test('CA5(b): carregarConfigFila é válida com só REDIS_URL (sem banco nem CORS)', () => {
  const config = carregarConfigFila({ REDIS_URL: 'redis://127.0.0.1:56379' });
  assert.equal(config.redisUrl, 'redis://127.0.0.1:56379');
});

// CIT-166 (CA6): o worker passa a ler o banco (outbox); DATABASE_URL é conferida
// depois de REDIS_URL e OUTBOX_INTERVALO_MS tem faixa 100-60000.
const AMBIENTE_WORKER = {
  REDIS_URL: 'redis://127.0.0.1:56379',
  DATABASE_URL: 'postgres://postgres:SENHA-FICTICIA@127.0.0.1:55433/postgres',
};

test('CA6: carregarConfigWorker sem DATABASE_URL lança erro citando o nome, sem o valor do segredo', () => {
  const { DATABASE_URL: _descartado, ...semBanco } = AMBIENTE_WORKER;
  assert.throws(
    () => carregarConfigWorker({ ...semBanco, NODE_ENV: 'development' }),
    (erro) => {
      assert.match(erro.message, /DATABASE_URL não definida/);
      assert.ok(!erro.message.includes('SENHA-FICTICIA'));
      return true;
    },
  );
});

test('CA6: carregarConfigWorker confere REDIS_URL antes de DATABASE_URL', () => {
  assert.throws(
    () => carregarConfigWorker({ NODE_ENV: 'development' }),
    (erro) => { assert.match(erro.message, /REDIS_URL/); return true; },
  );
});

test('CA6: carregarConfigWorker lê DATABASE_URL e usa 2000 em OUTBOX_INTERVALO_MS ausente ou vazia', () => {
  const ausente = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(ausente.databaseUrl, AMBIENTE_WORKER.DATABASE_URL);
  assert.equal(ausente.outboxIntervaloMs, 2000);
  const vazia = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', OUTBOX_INTERVALO_MS: '' });
  assert.equal(vazia.outboxIntervaloMs, 2000);
});

test('CA6: carregarConfigWorker aceita OUTBOX_INTERVALO_MS nos limites 100 e 60000', () => {
  for (const valor of ['100', '60000']) {
    const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', OUTBOX_INTERVALO_MS: valor });
    assert.equal(config.outboxIntervaloMs, Number(valor));
  }
});

for (const valor of ['99', '60001', '1e3', 'abc']) {
  test(`CA6: carregarConfigWorker lança erro citando OUTBOX_INTERVALO_MS com ${JSON.stringify(valor)}`, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', OUTBOX_INTERVALO_MS: valor }),
      (erro) => { assert.match(erro.message, /OUTBOX_INTERVALO_MS/); return true; },
    );
  });
}

test('CA5(c): carregarConfigWorker em produção exige TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID', () => {
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'production', TELEGRAM_CHAT_ID: 'CHAT-FICTICIO' }),
    (erro) => { assert.match(erro.message, /TELEGRAM_BOT_TOKEN/); return true; },
  );
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'production', TELEGRAM_BOT_TOKEN: 'TOKEN-FICTICIO' }),
    (erro) => { assert.match(erro.message, /TELEGRAM_CHAT_ID/); return true; },
  );
});

test('CA5(c): carregarConfigWorker fora de produção é válida sem Telegram', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(config.telegramBotToken, undefined);
  assert.equal(config.telegramChatId, undefined);
});

// CIT-61 (CA16): pedido no Asaas. `PEDIDOS_HABILITADO` nasce desligada em produção;
// ligada, exige chave e URL https; `ASAAS_TIMEOUT_MS` tem faixa 1000-30000.
const AMBIENTE_PRODUCAO = { ...AMBIENTE_BASE, NODE_ENV: 'production' };
const AMBIENTE_ASAAS = {
  PEDIDOS_HABILITADO: 'true',
  ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS',
  ASAAS_BASE_URL: 'https://api.asaas.com/v3',
  // CIT-233: com pedidos ligados, produção exige Redis e o segredo do limitador.
  REDIS_URL: 'redis://127.0.0.1:6379',
  PAINEL_LIMITE_SEGREDO: Buffer.alloc(32, 9).toString('base64url'),
};

test('CA16: PEDIDOS_HABILITADO ausente é false em produção e true fora dela', () => {
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO).pedidosHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development' }).pedidosHabilitado, true);
  assert.equal(carregarConfig(AMBIENTE_BASE).pedidosHabilitado, true);
});

test('CA16: PEDIDOS_HABILITADO vazia usa o padrão do ambiente', () => {
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, PEDIDOS_HABILITADO: '' }).pedidosHabilitado, false);
});

test('CA16: PEDIDOS_HABILITADO=sim lança erro citando a variável', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, PEDIDOS_HABILITADO: 'sim' }),
    (erro) => { assert.match(erro.message, /PEDIDOS_HABILITADO/); return true; },
  );
});

test('CA16: PEDIDOS_HABILITADO=false desliga a rota também fora de produção', () => {
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, PEDIDOS_HABILITADO: 'false' }).pedidosHabilitado, false);
});

test('CA16: produção sem PEDIDOS_HABILITADO carrega sem chave nem URL do Asaas', () => {
  const config = carregarConfig(AMBIENTE_PRODUCAO);
  assert.equal(config.asaasApiKey, undefined);
  assert.equal(config.asaasBaseUrl, undefined);
});

test('CA16: produção com PEDIDOS_HABILITADO=true, chave e URL https carrega e expõe a configuração', () => {
  const config = carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, { termosMinuta: false, privacidadeProvisoria: false });
  assert.equal(config.pedidosHabilitado, true);
  assert.equal(config.asaasApiKey, 'CHAVE-FICTICIA-ASAAS');
  assert.equal(config.asaasBaseUrl, 'https://api.asaas.com/v3');
  assert.equal(config.asaasTimeoutMs, 10000);
});

test('CA16: produção com PEDIDOS_HABILITADO=true sem ASAAS_API_KEY lança erro citando o nome', () => {
  const { ASAAS_API_KEY: _descartada, ...semChave } = AMBIENTE_ASAAS;
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...semChave }),
    (erro) => { assert.match(erro.message, /ASAAS_API_KEY/); return true; },
  );
});

test('CA16: produção com PEDIDOS_HABILITADO=true sem ASAAS_BASE_URL lança erro citando o nome', () => {
  const { ASAAS_BASE_URL: _descartada, ...semUrl } = AMBIENTE_ASAAS;
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...semUrl }),
    (erro) => { assert.match(erro.message, /ASAAS_BASE_URL/); return true; },
  );
});

test('CA16: produção com ASAAS_BASE_URL http:// lança erro citando o nome, sem o valor', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, ASAAS_BASE_URL: 'http://asaas-ficticio.exemplo.test/v3' }),
    (erro) => {
      assert.match(erro.message, /ASAAS_BASE_URL/);
      assert.ok(!erro.message.includes('asaas-ficticio'));
      return true;
    },
  );
});

test('CA16: produção aceita os hosts api.asaas.com e api-sandbox.asaas.com', () => {
  for (const url of ['https://api.asaas.com', 'https://api.asaas.com/v3', 'https://api-sandbox.asaas.com/v3']) {
    const config = carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, ASAAS_BASE_URL: url }, { termosMinuta: false, privacidadeProvisoria: false });
    assert.equal(config.asaasBaseUrl, url);
  }
});

const URLS_DE_PRODUCAO_RECUSADAS = [
  ['outro host https', 'https://asaas.exemplo.test/v3'],
  ['host parecido (sufixo)', 'https://api.asaas.com.exemplo.test/v3'],
  ['host parecido (prefixo)', 'https://exemplo-api.asaas.com/v3'],
  ['subdomínio do host', 'https://x.api.asaas.com/v3'],
  ['porta explícita', 'https://api.asaas.com:8443/v3'],
  ['credencial na URL', 'https://usuario:senha@api.asaas.com/v3'],
  ['host no lugar da credencial', 'https://api.asaas.com@exemplo.test/v3'],
];
for (const [rotulo, url] of URLS_DE_PRODUCAO_RECUSADAS) {
  test(`CA16: produção recusa ASAAS_BASE_URL com ${rotulo}, citando o nome e sem o valor`, () => {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, ASAAS_BASE_URL: url }),
      (erro) => {
        assert.match(erro.message, /ASAAS_BASE_URL/);
        assert.ok(!erro.message.includes('exemplo.test'));
        assert.ok(!erro.message.includes('senha'));
        return true;
      },
    );
  });
}

test('CA16: fora de produção ASAAS_BASE_URL aceita qualquer host https', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS', ASAAS_BASE_URL: 'https://asaas.exemplo.test/v3' });
  assert.equal(config.asaasBaseUrl, 'https://asaas.exemplo.test/v3');
});

test('CA16: produção com a rota desligada também recusa ASAAS_BASE_URL http:// (valor nunca usado fora do https)', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, PEDIDOS_HABILITADO: 'false', ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS', ASAAS_BASE_URL: 'http://asaas.exemplo.test' }),
    (erro) => { assert.match(erro.message, /ASAAS_BASE_URL/); return true; },
  );
});

test('CA16: ASAAS_BASE_URL que não é URL lança erro citando o nome', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, ASAAS_BASE_URL: 'isto não é url' }),
    (erro) => { assert.match(erro.message, /ASAAS_BASE_URL/); return true; },
  );
});

test('CA16: fora de produção, ASAAS_API_KEY sem ASAAS_BASE_URL lança erro na partida sem o valor da chave', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS' }),
    (erro) => {
      assert.match(erro.message, /ASAAS_BASE_URL/);
      assert.ok(!erro.message.includes('CHAVE-FICTICIA-ASAAS'));
      return true;
    },
  );
});

test('CA16: fora de produção, chave com URL http:// local é aceita', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS', ASAAS_BASE_URL: 'http://127.0.0.1:4010' });
  assert.equal(config.asaasBaseUrl, 'http://127.0.0.1:4010');
});

test('CA16: fora de produção, sem chave nem URL, a configuração carrega (a rota responde 503)', () => {
  const config = carregarConfig(AMBIENTE_BASE);
  assert.equal(config.asaasApiKey, undefined);
  assert.equal(config.asaasBaseUrl, undefined);
});

for (const valor of ['999', '30001', '1e4', 'abc', '-1', '0x10', ' 5000']) {
  test(`CA16: carregarConfig lança erro citando ASAAS_TIMEOUT_MS com ${JSON.stringify(valor)}`, () => {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, ASAAS_TIMEOUT_MS: valor }),
      (erro) => { assert.match(erro.message, /ASAAS_TIMEOUT_MS/); return true; },
    );
  });
}

test('CA16: ASAAS_TIMEOUT_MS ausente ou vazia usa 10000 e aceita os limites 1000 e 30000', () => {
  assert.equal(carregarConfig(AMBIENTE_BASE).asaasTimeoutMs, 10000);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, ASAAS_TIMEOUT_MS: '' }).asaasTimeoutMs, 10000);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, ASAAS_TIMEOUT_MS: '1000' }).asaasTimeoutMs, 1000);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, ASAAS_TIMEOUT_MS: '30000' }).asaasTimeoutMs, 30000);
});

// CIT-62 (CA7 do plano): com os termos em minuta, a produção não sobe com pedidos ligados,
// salvo a liberação explícita `TERMOS_MINUTA_ACEITA=true` (só homologação).
test('CA7: produção com pedidos ligados e termos em minuta lança erro citando PEDIDOS_HABILITADO, minuta e TERMOS_MINUTA_ACEITA', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, { termosMinuta: true, privacidadeProvisoria: false }),
    (erro) => {
      assert.match(erro.message, /PEDIDOS_HABILITADO/);
      assert.match(erro.message, /minuta/);
      assert.match(erro.message, /TERMOS_MINUTA_ACEITA/);
      return true;
    },
  );
});

test('CA7: TERMOS_MINUTA_ACEITA=true libera a partida em produção com os termos em minuta', () => {
  const config = carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, TERMOS_MINUTA_ACEITA: 'true' }, { termosMinuta: true, privacidadeProvisoria: false });
  assert.equal(config.pedidosHabilitado, true);
});

test('CA7: TERMOS_MINUTA_ACEITA=sim lança erro citando a variável', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, TERMOS_MINUTA_ACEITA: 'sim' }, { termosMinuta: true, privacidadeProvisoria: false }),
    (erro) => { assert.match(erro.message, /TERMOS_MINUTA_ACEITA/); return true; },
  );
});

test('CA7: produção com pedidos ligados e termos finais (sem minuta) sobe sem liberação', () => {
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, { termosMinuta: false, privacidadeProvisoria: false }).pedidosHabilitado, true);
});

test('CA7: produção com a rota desligada sobe com os termos em minuta', () => {
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO, { termosMinuta: true, privacidadeProvisoria: false }).pedidosHabilitado, false);
});

test('CA7: fora de produção, pedidos ligados sobem com os termos em minuta', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development', ...AMBIENTE_ASAAS }, { termosMinuta: true, privacidadeProvisoria: false });
  assert.equal(config.pedidosHabilitado, true);
});

test('CA7: produção com pedidos ligados, termos finais e Política provisória lança erro citando política e TERMOS_MINUTA_ACEITA', () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, { termosMinuta: false, privacidadeProvisoria: true }),
    (erro) => {
      assert.match(erro.message, /política/);
      assert.match(erro.message, /TERMOS_MINUTA_ACEITA/);
      return true;
    },
  );
});

test('CA7: TERMOS_MINUTA_ACEITA=true libera a Política provisória e devolve aceiteLiberado', () => {
  const config = carregarConfig(
    { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, TERMOS_MINUTA_ACEITA: 'true' },
    { termosMinuta: false, privacidadeProvisoria: true },
  );
  assert.equal(config.aceiteLiberado, true);
});

test('CA7: aceiteLiberado é false sem a trava em uso (termos e Política finais, ou liberação sem necessidade)', () => {
  const final = { termosMinuta: false, privacidadeProvisoria: false };
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, final).aceiteLiberado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, TERMOS_MINUTA_ACEITA: 'true' }, final).aceiteLiberado, false);
});

test('CA7: TERMOS_MINUTA_ACEITA=sim impede a partida mesmo fora da trava (desenvolvimento, rota desligada, termos finais)', () => {
  const final = { termosMinuta: false, privacidadeProvisoria: false };
  for (const ambiente of [
    { ...AMBIENTE_BASE, NODE_ENV: 'development' },
    AMBIENTE_PRODUCAO,
    { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS },
  ]) {
    assert.throws(
      () => carregarConfig({ ...ambiente, TERMOS_MINUTA_ACEITA: 'sim' }, final),
      (erro) => { assert.match(erro.message, /TERMOS_MINUTA_ACEITA/); return true; },
    );
  }
});

// CIT-488: a liberação da minuta vale só no teste fechado; com o endereço público de produção no CORS, a API nunca sobe.
const STAGING = 'https://staging.citmail.com.br';
const FINAIS = { termosMinuta: false, privacidadeProvisoria: false };

test('CIT-488: com a minuta liberada, staging sobe com a venda ligada', { tag: '@CIT-488' }, () => {
  const config = carregarConfig(
    { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, CORS_ORIGENS: STAGING, TERMOS_MINUTA_ACEITA: 'true' },
    { termosMinuta: true, privacidadeProvisoria: true },
  );
  assert.equal(config.pedidosHabilitado, true);
  assert.equal(config.aceiteLiberado, true);
});

for (const origem of [
  'https://citmail.com.br', 'https://www.citmail.com.br',
  // variantes do mesmo host: esquema, porta e ponto final
  'http://citmail.com.br', 'https://citmail.com.br:8443', 'https://citmail.com.br.', 'http://www.citmail.com.br.:8080',
]) {
  for (const corsOrigens of [origem, `${STAGING},${origem}`]) {
    for (const [descricao, ambiente, aceite] of [
      ['venda ligada e minuta', { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, { termosMinuta: true, privacidadeProvisoria: true }],
      ['venda ligada e termos finais', { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS }, FINAIS],
      ['venda desligada', AMBIENTE_PRODUCAO, { termosMinuta: true, privacidadeProvisoria: true }],
      ['venda desligada e termos finais', AMBIENTE_PRODUCAO, FINAIS],
      ['fora de produção', AMBIENTE_BASE, FINAIS],
    ]) {
      test(`CIT-488: TERMOS_MINUTA_ACEITA=true com CORS_ORIGENS ${corsOrigens} não sobe (${descricao})`, { tag: '@CIT-488' }, () => {
        assert.throws(
          () => carregarConfig({ ...ambiente, CORS_ORIGENS: corsOrigens, TERMOS_MINUTA_ACEITA: 'true' }, aceite),
          (erro) => {
            assert.match(erro.message, /TERMOS_MINUTA_ACEITA/);
            assert.match(erro.message, /CORS_ORIGENS/);
            return true;
          },
        );
      });
    }
  }

  test(`CIT-488: sem a liberação e com termos finais, ${origem} sobe com a venda ligada`, { tag: '@CIT-488' }, () => {
    for (const liberacao of [{}, { TERMOS_MINUTA_ACEITA: 'false' }]) {
      const config = carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS, CORS_ORIGENS: origem, ...liberacao }, FINAIS);
      assert.equal(config.pedidosHabilitado, true);
    }
  });
}

test('CA7: o padrão de termosMinuta e privacidadeProvisoria são as constantes de pedidos/aceite.js', () => {
  const ambiente = { ...AMBIENTE_PRODUCAO, ...AMBIENTE_ASAAS };
  if (TERMOS_MINUTA || PRIVACIDADE_PROVISORIA) assert.throws(() => carregarConfig(ambiente), /TERMOS_MINUTA_ACEITA/);
  else assert.equal(carregarConfig(ambiente).pedidosHabilitado, true);
});

test('CA7: com aceiteLiberado o app loga warn na partida, e sem ele não loga', async (t) => {
  const poolFalso = () => ({ async query() { return { rows: [] }; }, on() {}, async end() {} });
  const comAviso = criarCapturaDeLog();
  const appCom = construirApp({ ...criarConfigTeste(), aceiteLiberado: true }, { pool: poolFalso(), logStream: comAviso.stream });
  t.after(() => appCom.close());
  const avisos = comAviso.linhas().filter((l) => l.msg === 'aceite liberado com termos em minuta ou política provisória');
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].level, 40);

  const semAviso = criarCapturaDeLog();
  const appSem = construirApp({ ...criarConfigTeste(), aceiteLiberado: false }, { pool: poolFalso(), logStream: semAviso.stream });
  t.after(() => appSem.close());
  assert.equal(semAviso.linhas().some((l) => /aceite liberado/.test(l.msg ?? '')), false);
});

// CIT-64 (CA13): webhook do Asaas. A rota nasce desligada em produção e ligada fora dela;
// ligada em produção, `ASAAS_WEBHOOK_TOKEN` é obrigatório e tem ao menos 32 caracteres. O
// worker lê chave e URL do Asaas (obrigatórias em produção) e nunca o token do webhook.
const TOKEN_WEBHOOK_FICTICIO = 'cfg-'.repeat(10) // fictício, 40 caracteres;
const AMBIENTE_WEBHOOK = { ...AMBIENTE_PRODUCAO, WEBHOOK_ASAAS_HABILITADO: 'true', ASAAS_WEBHOOK_TOKEN: TOKEN_WEBHOOK_FICTICIO };
const AMBIENTE_WORKER_PRODUCAO = {
  ...AMBIENTE_WORKER,
  NODE_ENV: 'production',
  TELEGRAM_BOT_TOKEN: 'TOKEN-FICTICIO',
  TELEGRAM_CHAT_ID: 'CHAT-FICTICIO',
};

test('CA13(a): WEBHOOK_ASAAS_HABILITADO ausente ou vazia é false em produção e true fora dela', () => {
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO).webhookAsaasHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, WEBHOOK_ASAAS_HABILITADO: '' }).webhookAsaasHabilitado, false);
  assert.equal(carregarConfig(AMBIENTE_BASE).webhookAsaasHabilitado, true);
});

test('CA13(a): com a flag desligada em produção a API não exige o token do webhook', () => {
  assert.doesNotThrow(() => carregarConfig(AMBIENTE_PRODUCAO));
});

test('CA13(a): carregarConfigWorker em produção sem a flag não liga o webhook nem exige a chave do Asaas', () => {
  const config = carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO);
  assert.equal(config.webhookAsaasHabilitado, false);
  assert.equal(config.asaasApiKey, undefined);
});

test('CA13(b): em produção, flag ligada e token válido de 32 ou mais caracteres é aceito', () => {
  const config = carregarConfig(AMBIENTE_WEBHOOK);
  assert.equal(config.webhookAsaasHabilitado, true);
  assert.equal(config.asaasWebhookToken, TOKEN_WEBHOOK_FICTICIO);
  assert.doesNotThrow(() => carregarConfig({ ...AMBIENTE_WEBHOOK, ASAAS_WEBHOOK_TOKEN: 'a'.repeat(32) }));
});

for (const [rotulo, token] of [['ausente', undefined], ['vazio', ''], ['só espaços', '   '], ['com 31 caracteres', 'a'.repeat(31)]]) {
  test(`CA13(b): em produção, flag ligada e ASAAS_WEBHOOK_TOKEN ${rotulo} lança citando a variável, sem o valor`, () => {
    const ambiente = { ...AMBIENTE_WEBHOOK, ASAAS_WEBHOOK_TOKEN: token };
    assert.throws(
      () => carregarConfig(ambiente),
      (erro) => {
        assert.match(erro.message, /ASAAS_WEBHOOK_TOKEN/);
        if (token?.trim()) assert.ok(!erro.message.includes(token));
        return true;
      },
    );
  });
}

test('CA13(b): o mínimo de 32 caracteres vale só em produção; fora dela um token curto é aceito', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, ASAAS_WEBHOOK_TOKEN: 'curto' });
  assert.equal(config.asaasWebhookToken, 'curto');
});

test('CA13(b): fora de produção, sem token, a config carrega e o token fica indefinido (a rota responde 503)', () => {
  assert.equal(carregarConfig(AMBIENTE_BASE).asaasWebhookToken, undefined);
});

test('CA13(c): carregarConfigWorker em produção com a flag ligada e sem ASAAS_API_KEY lança citando a variável', () => {
  assert.throws(
    () => carregarConfigWorker({
      ...AMBIENTE_WORKER_PRODUCAO, WEBHOOK_ASAAS_HABILITADO: 'true', ASAAS_BASE_URL: 'https://api.asaas.com/v3'
    }),
    (erro) => { assert.match(erro.message, /ASAAS_API_KEY/); return true; },
  );
});

test('CA13(c): carregarConfigWorker em produção com a flag ligada e sem ASAAS_BASE_URL lança citando a variável', () => {
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, WEBHOOK_ASAAS_HABILITADO: 'true', ASAAS_API_KEY: 'CHAVE-FICTICIA' }),
    (erro) => { assert.match(erro.message, /ASAAS_BASE_URL/); return true; },
  );
});

test('CA13(c): carregarConfigWorker com a flag e as credenciais lê chave, URL e timeout e nunca o token do webhook', () => {
  const config = carregarConfigWorker({
    ...AMBIENTE_WORKER_PRODUCAO,
    WEBHOOK_ASAAS_HABILITADO: 'true',
    ASAAS_API_KEY: 'CHAVE-FICTICIA',
    ASAAS_BASE_URL: 'https://api.asaas.com/v3',
    ASAAS_TIMEOUT_MS: '5000',
    ASAAS_WEBHOOK_TOKEN: TOKEN_WEBHOOK_FICTICIO,
  });
  assert.equal(config.webhookAsaasHabilitado, true);
  assert.equal(config.asaasApiKey, 'CHAVE-FICTICIA');
  assert.equal(config.asaasBaseUrl, 'https://api.asaas.com/v3');
  assert.equal(config.asaasTimeoutMs, 5000);
  assert.ok(!JSON.stringify(config).includes(TOKEN_WEBHOOK_FICTICIO));
});

test('CA13(c): carregarConfigWorker em produção valida o host do Asaas como a API (host fora da lista lança)', () => {
  assert.throws(
    () => carregarConfigWorker({
      ...AMBIENTE_WORKER_PRODUCAO, WEBHOOK_ASAAS_HABILITADO: 'true', ASAAS_API_KEY: 'CHAVE-FICTICIA', ASAAS_BASE_URL: 'https://outro.exemplo.test/v3'
    }),
    (erro) => { assert.match(erro.message, /ASAAS_BASE_URL/); return true; },
  );
});

test('CA13(c): fora de produção, a flag ligada no worker não exige a chave (o handler lança até configurar)', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(config.webhookAsaasHabilitado, true);
  assert.equal(config.asaasApiKey, undefined);
  assert.equal(config.asaasTimeoutMs, 10000);
});

test('CA13(e): WEBHOOK_ASAAS_HABILITADO=talvez lança citando a variável, na API e no worker', () => {
  for (const carregar of [
    () => carregarConfig({ ...AMBIENTE_BASE, WEBHOOK_ASAAS_HABILITADO: 'talvez' }),
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', WEBHOOK_ASAAS_HABILITADO: 'talvez' }),
  ]) {
    assert.throws(carregar, (erro) => { assert.match(erro.message, /WEBHOOK_ASAAS_HABILITADO/); return true; });
  }
});

// CIT-65, CA8: e-mail transacional no worker (`EMAIL_*`, `SMTP_*`).
const AMBIENTE_EMAIL_SMTP = {
  ...AMBIENTE_WORKER,
  NODE_ENV: 'development',
  EMAIL_TRANSPORTE: 'smtp',
  SMTP_HOST: '127.0.0.1',
  SMTP_USUARIO: 'usuario-ficticio',
  SMTP_SENHA: 'SENHA-SMTP-FICTICIA',
};

for (const variavel of ['SMTP_HOST', 'SMTP_USUARIO', 'SMTP_SENHA']) {
  test(`CA8(a): EMAIL_TRANSPORTE=smtp sem ${variavel} lança citando a variável e sem o valor das outras`, () => {
    const ambiente = { ...AMBIENTE_EMAIL_SMTP, [variavel]: '' };
    assert.throws(
      () => carregarConfigWorker(ambiente),
      (erro) => {
        assert.equal(erro.message, `${variavel} não definida`);
        for (const outra of ['usuario-ficticio', 'SENHA-SMTP-FICTICIA']) assert.ok(!erro.message.includes(outra));
        return true;
      },
    );
  });
}

test('CA8(b): EMAIL_TRANSPORTE fora de desligado|smtp lança citando a variável', () => {
  for (const valor of ['sendmail', 'SMTP', 'ligado']) {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', EMAIL_TRANSPORTE: valor }),
      (erro) => {
        assert.equal(erro.message, 'EMAIL_TRANSPORTE inválida: use desligado ou smtp');
        assert.ok(!erro.message.includes('sendmail'));
        return true;
      },
    );
  }
});

test('CA8(c): em produção, smtp com SMTP_HOST de loopback lança citando a variável', () => {
  for (const host of ['127.0.0.1', 'localhost', '127.1.2.3', '127.1', '0', '0.0.0.0', '::', '[::]', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '[::ffff:127.0.0.1]', 'smtp.localhost', 'a.b.localhost', 'LOCALHOST']) {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...AMBIENTE_EMAIL_SMTP, NODE_ENV: 'production', SMTP_HOST: host }),
      (erro) => {
        assert.match(erro.message, /SMTP_HOST inválida: em produção, use um host fora do loopback/);
        assert.ok(!erro.message.includes('SENHA-SMTP-FICTICIA'));
        return true;
      },
      host,
    );
  }
});

test('CA8(c): em produção, smtp com host externo exige TLS (smtpRequireTls) e usa as portas e o timeout padrão', () => {
  const config = carregarConfigWorker({
    ...AMBIENTE_WORKER_PRODUCAO, ...AMBIENTE_EMAIL_SMTP, NODE_ENV: 'production', SMTP_HOST: 'smtp.exemplo.test',
  });
  assert.equal(config.emailTransporte, 'smtp');
  assert.equal(config.smtpHost, 'smtp.exemplo.test');
  assert.equal(config.smtpPorta, 587);
  assert.equal(config.smtpTimeoutMs, 10000);
  assert.equal(config.smtpRequireTls, true);
});

test('CA8: fora de produção, smtp aceita o loopback e não exige TLS', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_EMAIL_SMTP, SMTP_PORTA: '2525' });
  assert.equal(config.smtpHost, '127.0.0.1');
  assert.equal(config.smtpPorta, 2525);
  assert.equal(config.smtpRequireTls, false);
});

for (const [variavel, valor] of [['SMTP_PORTA', '0'], ['SMTP_PORTA', '65536'], ['SMTP_TIMEOUT_MS', '999'], ['EMAIL_PARADO_HORAS', '0'], ['EMAIL_PARADO_HORAS', '73'], ['EMAIL_PARADO_HORAS', '1e1']]) {
  test(`CA8: ${variavel}=${valor} lança citando a variável`, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_EMAIL_SMTP, [variavel]: valor }),
      (erro) => { assert.match(erro.message, new RegExp(`^${variavel} inválida`)); return true; },
    );
  });
}

test('CA8(d): EMAIL_REMETENTE e EMAIL_RESPONDER_PARA com CR/LF ou caractere de controle lançam, sem o valor', () => {
  for (const variavel of ['EMAIL_REMETENTE', 'EMAIL_RESPONDER_PARA']) {
    for (const valor of ['a@exemplo.test\r\nBcc: x@exemplo.test', 'a@exemplo.test\nBcc: x', 'a@exemplo.test\u0000']) {
      assert.throws(
        () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', [variavel]: valor }),
        (erro) => {
          assert.match(erro.message, new RegExp(`^${variavel} inválida`));
          assert.ok(!erro.message.includes('Bcc'));
          return true;
        },
      );
    }
  }
});

test('CA8(d): remetente sem @ lança citando a variável', () => {
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', EMAIL_REMETENTE: 'CITMail' }),
    (erro) => { assert.match(erro.message, /^EMAIL_REMETENTE inválida/); return true; },
  );
});

test('CA8(e): sem EMAIL_TRANSPORTE o transporte é desligado, com remetente padrão e alerta de parado em 6 horas', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(config.emailTransporte, 'desligado');
  assert.equal(config.emailRemetente, 'CITMail <naoresponda@citmail.com.br>');
  assert.equal(config.emailResponderPara, undefined);
  assert.equal(config.emailParadoHoras, 6);
  assert.equal(config.smtpHost, undefined);
});

test('CA8(e): EMAIL_TRANSPORTE vazio em produção também é desligado', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, EMAIL_TRANSPORTE: '' });
  assert.equal(config.emailTransporte, 'desligado');
});

test('CA8: com o transporte desligado, SMTP_* incompleto não lança e a configuração não carrega a senha', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', SMTP_SENHA: 'SENHA-SMTP-FICTICIA' });
  assert.ok(!JSON.stringify(config).includes('SENHA-SMTP-FICTICIA'));
});

test('CA8: remetente e responder-para válidos são lidos sem as pontas em branco', () => {
  const config = carregarConfigWorker({
    ...AMBIENTE_WORKER, NODE_ENV: 'development', EMAIL_REMETENTE: '  Equipe <equipe@exemplo.test> ', EMAIL_RESPONDER_PARA: 'suporte@exemplo.test',
  });
  assert.equal(config.emailRemetente, 'Equipe <equipe@exemplo.test>');
  assert.equal(config.emailResponderPara, 'suporte@exemplo.test');
});

test('CA8: a configuração da API (carregarConfig) não lê o e-mail', () => {
  const config = carregarConfig({ ...AMBIENTE_BASE, EMAIL_TRANSPORTE: 'smtp' });
  assert.equal(config.emailTransporte, undefined);
});

test('CA8: smtpRequireTls é true em qualquer host fora do loopback, em produção ou não, e false no loopback', () => {
  const externo = carregarConfigWorker({ ...AMBIENTE_EMAIL_SMTP, SMTP_HOST: 'smtp.exemplo.test' });
  assert.equal(externo.smtpRequireTls, true);
  const loopback = carregarConfigWorker({ ...AMBIENTE_EMAIL_SMTP, SMTP_HOST: '127.0.0.1' });
  assert.equal(loopback.smtpRequireTls, false);
});

test('CA8: EMAIL_TRANSPORTE com espaços nas pontas é aceito e só com espaços vale desligado', () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_EMAIL_SMTP, EMAIL_TRANSPORTE: ' smtp ' }).emailTransporte, 'smtp');
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', EMAIL_TRANSPORTE: '   ' }).emailTransporte, 'desligado');
});

// CIT-77: intervalo do laço das tarefas de domínio (60000 a 3600000, padrão 300000) e a
// configuração da CLI `npm run dominio` (só o banco).
test('CIT-77 CA2: carregarConfigWorker usa 300000 em DOMINIO_TAREFAS_INTERVALO_MS ausente', () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(config.dominioTarefasIntervaloMs, 300000);
});

test('CIT-77 CA2: carregarConfigWorker aceita DOMINIO_TAREFAS_INTERVALO_MS nos limites 60000 e 3600000', () => {
  for (const valor of ['60000', '3600000']) {
    const config = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', DOMINIO_TAREFAS_INTERVALO_MS: valor });
    assert.equal(config.dominioTarefasIntervaloMs, Number(valor));
  }
});

for (const valor of ['59999', '3600001', '1e5', 'abc']) {
  test(`CIT-77 CA2: carregarConfigWorker lança erro citando DOMINIO_TAREFAS_INTERVALO_MS com ${JSON.stringify(valor)}`, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', DOMINIO_TAREFAS_INTERVALO_MS: valor }),
      (erro) => { assert.match(erro.message, /DOMINIO_TAREFAS_INTERVALO_MS/); return true; },
    );
  });
}

test('CIT-77 CA4: carregarConfigBanco é válida só com DATABASE_URL, sem CORS, Redis nem Telegram', () => {
  const config = carregarConfigBanco({ DATABASE_URL: AMBIENTE_WORKER.DATABASE_URL, NODE_ENV: 'development' });
  assert.equal(config.databaseUrl, AMBIENTE_WORKER.DATABASE_URL);
  assert.equal(config.logLevel, 'info');
});

test('CIT-77 CA4: carregarConfigBanco sem DATABASE_URL lança erro citando o nome', () => {
  assert.throws(() => carregarConfigBanco({ NODE_ENV: 'development' }), /DATABASE_URL não definida/);
});

test('CIT-77 CA4: carregarConfigBanco com DATABASE_URL só de espaços lança erro', () => {
  assert.throws(() => carregarConfigBanco({ DATABASE_URL: '   ', NODE_ENV: 'development' }), /DATABASE_URL não definida/);
});

// CIT-70 (CA9): login do painel. Desligado em produção por padrão; ligado lá, exige
// REDIS_URL e PAINEL_ORIGENS; PAINEL_ORIGENS é subconjunto exato de CORS_ORIGENS.
// CIT-405: em produção, o painel ligado exige Redis, smtp e a liberação explícita; a mensagem lista os que faltam.
const trava = (...itens) => `PAINEL_HABILITADO recusada em produção: falta ${itens.join(', ')}`;

const AMBIENTE_PAINEL = {
  CORS_ORIGENS: 'http://127.0.0.1:4200,https://painel.exemplo.test',
  PAINEL_ORIGENS: 'https://painel.exemplo.test',
  REDIS_URL: 'redis://127.0.0.1:56379',
};

test('CA9 (CIT-70): PAINEL_HABILITADO desligada por padrão em produção e ligada fora dela', { tag: '@CIT-70' }, () => {
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO).painelHabilitado, false);
  assert.equal(carregarConfig(AMBIENTE_BASE).painelHabilitado, true);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, PAINEL_HABILITADO: 'false' }).painelHabilitado, false);
  assert.deepEqual(carregarConfig(AMBIENTE_BASE).painelOrigens, []);
  assert.throws(() => carregarConfig({ ...AMBIENTE_BASE, PAINEL_HABILITADO: 'sim' }), /PAINEL_HABILITADO inválida/);
});

test('CIT-405 CA1: API em produção com o painel ligado, tabela das 8 combinações de REDIS_URL, EMAIL_TRANSPORTE=smtp e PAINEL_PRODUCAO_LIBERADO', { tag: '@CIT-405' }, () => {
  const base = {
    ...AMBIENTE_PRODUCAO, ...AMBIENTE_PAINEL, PAINEL_HABILITADO: 'true', PAINEL_LIMITE_SEGREDO: SEGREDO_32,
  };
  const itens = [
    ['REDIS_URL', { REDIS_URL: 'redis://:SENHA-FICTICIA@127.0.0.1:56379' }],
    ['EMAIL_TRANSPORTE=smtp', { EMAIL_TRANSPORTE: 'smtp' }],
    ['PAINEL_PRODUCAO_LIBERADO=true', { PAINEL_PRODUCAO_LIBERADO: 'true' }],
  ];
  const { REDIS_URL: _r, ...semRedis } = base;
  for (let mascara = 0; mascara < 8; mascara += 1) {
    const presentes = itens.filter((_, i) => mascara & (1 << i));
    const faltam = itens.filter((_, i) => !(mascara & (1 << i))).map(([nome]) => nome);
    const ambiente = Object.assign({}, semRedis, ...presentes.map(([, valor]) => valor));
    const rotulo = `presentes: ${presentes.map(([nome]) => nome).join(', ') || 'nenhum'}`;
    if (faltam.length === 0) {
      const config = carregarConfig(ambiente);
      assert.equal(config.painelHabilitado, true, rotulo);
      continue;
    }
    assert.throws(
      () => carregarConfig(ambiente),
      (erro) => {
        assert.equal(erro.message, trava(...faltam), rotulo);
        assert.ok(!erro.message.includes('SENHA-FICTICIA') && !erro.message.includes(SEGREDO_32), rotulo);
        return true;
      },
    );
  }
  // O transporte só precisa ser smtp na API: sem SMTP_* ela sobe (quem envia é o worker).
  assert.equal(carregarConfig({
    ...base, EMAIL_TRANSPORTE: 'smtp', PAINEL_PRODUCAO_LIBERADO: 'true',
  }).painelHabilitado, true);
  assert.throws(
    () => carregarConfig({ ...base, EMAIL_TRANSPORTE: 'desligado', PAINEL_PRODUCAO_LIBERADO: 'true' }),
    { message: trava('EMAIL_TRANSPORTE=smtp') },
  );
});

test('CIT-405: em produção com o painel ligado, PAINEL_ORIGENS vazia ou sem https:// é recusada; desligado ou fora de produção, não', { tag: '@CIT-405' }, () => {
  const completo = {
    ...AMBIENTE_PRODUCAO, ...AMBIENTE_PAINEL, PAINEL_HABILITADO: 'true', PAINEL_LIMITE_SEGREDO: SEGREDO_32,
    EMAIL_TRANSPORTE: 'smtp', PAINEL_PRODUCAO_LIBERADO: 'true',
  };
  const mensagem = 'PAINEL_ORIGENS inválida: em produção com o painel ligado, informe ao menos uma origem e só https://';
  assert.equal(carregarConfig(completo).painelHabilitado, true);
  assert.throws(() => carregarConfig({ ...completo, PAINEL_ORIGENS: '' }), { message: mensagem });
  assert.throws(
    () => carregarConfig({ ...completo, CORS_ORIGENS: 'http://painel.exemplo.test', PAINEL_ORIGENS: 'http://painel.exemplo.test' }),
    { message: mensagem },
  );
  // Desligado em produção ou ligado fora dela: sem a exigência.
  const { PAINEL_ORIGENS: _o, ...semOrigens } = completo;
  assert.equal(carregarConfig({ ...semOrigens, PAINEL_HABILITADO: 'false' }).painelHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, PAINEL_ORIGENS: '' }).painelHabilitado, true);
});

test('CIT-405 CA3: PAINEL_PRODUCAO_LIBERADO é booleana em qualquer ambiente, padrão false, e não é exigida fora de produção', { tag: '@CIT-405' }, () => {
  for (const ambiente of [AMBIENTE_BASE, AMBIENTE_PRODUCAO]) {
    assert.throws(
      () => carregarConfig({ ...ambiente, PAINEL_PRODUCAO_LIBERADO: 'sim' }),
      { message: 'PAINEL_PRODUCAO_LIBERADO inválida: use true ou false' },
    );
  }
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_PRODUCAO_LIBERADO: 'sim' }),
    { message: 'PAINEL_PRODUCAO_LIBERADO inválida: use true ou false' },
  );
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, PAINEL_PRODUCAO_LIBERADO: 'false' }).painelHabilitado, true);
});

test('CIT-405 CA4: sem o painel em produção (padrão ou false), e com ele ligado fora de produção, sobe sem as variáveis novas', { tag: '@CIT-405' }, () => {
  const { REDIS_URL: _r, PAINEL_ORIGENS: _p, ...semRedisNemOrigens } = AMBIENTE_PAINEL;
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, ...semRedisNemOrigens }).painelHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_PAINEL, PAINEL_HABILITADO: 'false' }).painelHabilitado, false);
  assert.equal(carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO).painelHabilitado, false);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, PAINEL_HABILITADO: 'false' }).painelHabilitado, false);
  // Fora de produção, ligado e com tudo definido, sobe.
  assert.deepEqual(carregarConfig({ ...AMBIENTE_BASE, ...AMBIENTE_PAINEL }).painelOrigens, ['https://painel.exemplo.test']);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' }).painelHabilitado, true);
});

test('CA9 (CIT-70): PAINEL_ORIGENS fora de CORS_ORIGENS, com curinga ou não exata lança', { tag: '@CIT-70' }, () => {
  for (const PAINEL_ORIGENS of ['https://outra.exemplo.test', '*', 'https://painel.exemplo.test/']) {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, ...AMBIENTE_PAINEL, PAINEL_ORIGENS }),
      /PAINEL_ORIGENS/,
      PAINEL_ORIGENS,
    );
  }
});

test('CIT-71: carregarConfigWorker lê PAINEL_HABILITADO: ligada fora de produção, desligada por padrão em produção', { tag: '@CIT-71' }, () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' }).painelHabilitado, true);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_HABILITADO: 'false' }).painelHabilitado, false);
  assert.equal(carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO).painelHabilitado, false);
  assert.throws(() => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_HABILITADO: 'sim' }), /PAINEL_HABILITADO inválida/);
});

const AMBIENTE_WORKER_PAINEL = {
  ...AMBIENTE_WORKER_PRODUCAO,
  PAINEL_HABILITADO: 'true',
  PAINEL_URL_BASE: 'https://novo.citmail.com.br/',
  EMAIL_TRANSPORTE: 'smtp',
  SMTP_HOST: 'smtp.exemplo.test',
  SMTP_USUARIO: 'usuario-ficticio',
  SMTP_SENHA: 'SENHA-FICTICIA-SMTP',
  PAINEL_PRODUCAO_LIBERADO: 'true',
};

test('CIT-405 CA2: worker em produção com o painel ligado: tabela das combinações, mesma mensagem da API', { tag: '@CIT-405' }, () => {
  const completo = carregarConfigWorker(AMBIENTE_WORKER_PAINEL);
  assert.equal(completo.painelHabilitado, true);
  assert.equal(completo.painelUrlBase, 'https://novo.citmail.com.br/');
  const { EMAIL_TRANSPORTE: _e, ...semEmail } = AMBIENTE_WORKER_PAINEL;
  const { PAINEL_PRODUCAO_LIBERADO: _l, ...semLiberacao } = AMBIENTE_WORKER_PAINEL;
  const { PAINEL_PRODUCAO_LIBERADO: _l2, EMAIL_TRANSPORTE: _e2, ...semAmbos } = AMBIENTE_WORKER_PAINEL;
  assert.throws(() => carregarConfigWorker(semEmail), { message: trava('EMAIL_TRANSPORTE=smtp') });
  assert.throws(() => carregarConfigWorker({ ...semEmail, EMAIL_TRANSPORTE: 'desligado' }), { message: trava('EMAIL_TRANSPORTE=smtp') });
  assert.throws(() => carregarConfigWorker(semLiberacao), { message: trava('PAINEL_PRODUCAO_LIBERADO=true') });
  assert.throws(() => carregarConfigWorker({ ...semLiberacao, PAINEL_PRODUCAO_LIBERADO: 'false' }), {
    message: trava('PAINEL_PRODUCAO_LIBERADO=true'),
  });
  assert.throws(() => carregarConfigWorker(semAmbos), { message: trava('EMAIL_TRANSPORTE=smtp', 'PAINEL_PRODUCAO_LIBERADO=true') });
  // O Redis já é exigido pela fila, antes de tudo.
  const { REDIS_URL: _r, ...semRedis } = AMBIENTE_WORKER_PAINEL;
  assert.throws(() => carregarConfigWorker(semRedis), { message: 'REDIS_URL não definida' });
  // O smtp segue as regras de `lerEmail`.
  const { SMTP_SENHA: _s, ...semSenha } = AMBIENTE_WORKER_PAINEL;
  assert.throws(() => carregarConfigWorker(semSenha), { message: 'SMTP_SENHA não definida' });
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PAINEL, SMTP_HOST: '127.0.0.1' }),
    { message: 'SMTP_HOST inválida: em produção, use um host fora do loopback' },
  );
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PAINEL, PAINEL_URL_BASE: 'http://novo.citmail.com.br/' }),
    /PAINEL_URL_BASE inválida/,
  );
});

test('CIT-72 CA5: lerPainelUrlBase usa o padrão do Vite em development e test e exige a variável fora deles', { tag: '@CIT-72' }, () => {
  for (const nodeEnv of ['development', 'test']) {
    assert.equal(lerPainelUrlBase({}, nodeEnv), 'http://127.0.0.1:4200/citmail/');
    assert.equal(lerPainelUrlBase({ PAINEL_URL_BASE: '  ' }, nodeEnv), 'http://127.0.0.1:4200/citmail/');
    assert.equal(lerPainelUrlBase({ PAINEL_URL_BASE: 'http://localhost:4200/citmail/' }, nodeEnv), 'http://localhost:4200/citmail/');
  }
  assert.throws(() => lerPainelUrlBase({}, 'production'), { message: 'PAINEL_URL_BASE não definida' });
  assert.equal(lerPainelUrlBase({ PAINEL_URL_BASE: 'https://novo.citmail.com.br/' }, 'production'), 'https://novo.citmail.com.br/');
});

test('CIT-72 CA5: lerPainelUrlBase recusa http fora de dev/test, caminho sem / final, query, fragmento e credenciais', { tag: '@CIT-72' }, () => {
  const invalidas = [
    ['production', 'http://novo.citmail.com.br/'],
    ['production', 'https://novo.citmail.com.br/citmail'],
    ['production', 'https://novo.citmail.com.br/?a=1'],
    ['production', 'https://novo.citmail.com.br/?'],
    ['production', 'https://novo.citmail.com.br/#x'],
    ['production', 'https://user:pw@novo.citmail.com.br/'],
    ['production', 'novo.citmail.com.br/'],
    ['production', 'ftp://novo.citmail.com.br/'],
    ['test', 'http://127.0.0.1:4200/citmail'],
    ['test', 'javascript:alert(1)/'],
  ];
  for (const [nodeEnv, PAINEL_URL_BASE] of invalidas) {
    assert.throws(() => lerPainelUrlBase({ PAINEL_URL_BASE }, nodeEnv), /^Error: PAINEL_URL_BASE inválida/, PAINEL_URL_BASE);
  }
});

test('CIT-72 CA5: carregarConfigWorker lê PAINEL_URL_BASE só com a flag; produção com a flag continua recusada', { tag: '@CIT-72' }, () => {
  const ligada = carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' });
  assert.equal(ligada.painelUrlBase, 'http://127.0.0.1:4200/citmail/');
  const desligada = carregarConfigWorker({
    ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_HABILITADO: 'false', PAINEL_URL_BASE: 'invalida',
  });
  assert.ok(!Object.hasOwn(desligada, 'painelUrlBase'));
  assert.ok(!Object.hasOwn(carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO), 'painelUrlBase'));
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_URL_BASE: 'http://x/sem-barra' }),
    /PAINEL_URL_BASE inválida/,
  );
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PAINEL, PAINEL_URL_BASE: undefined }),
    { message: 'PAINEL_URL_BASE não definida' },
  );
});

// ---------------------------------------------------------------------------
// CIT-78 CA9: segredo do HMAC do limitador e trava de produção.
// ---------------------------------------------------------------------------

const SEGREDO_32 = Buffer.alloc(32, 9).toString('base64url');
const SEGREDO_INVALIDO = 'PAINEL_LIMITE_SEGREDO inválida: use ao menos 32 bytes em base64url';

test('CIT-78 CA9: lerPainelLimiteSegredo exige a variável em produção e a valida (base64url, ≥ 32 bytes)', { tag: '@CIT-78' }, () => {
  assert.throws(() => lerPainelLimiteSegredo({}, 'production'), { message: 'PAINEL_LIMITE_SEGREDO não definida' });
  assert.throws(() => lerPainelLimiteSegredo({ PAINEL_LIMITE_SEGREDO: '  ' }, 'production'), { message: 'PAINEL_LIMITE_SEGREDO não definida' });
  const invalidas = [
    Buffer.alloc(31, 9).toString('base64url'),
    `${SEGREDO_32.slice(0, -1)}+`,
    `${SEGREDO_32}=`,
    Buffer.alloc(33, 0xff).toString('base64'),
  ];
  for (const nodeEnv of ['production', 'development', 'test']) {
    for (const PAINEL_LIMITE_SEGREDO of invalidas) {
      assert.throws(() => lerPainelLimiteSegredo({ PAINEL_LIMITE_SEGREDO }, nodeEnv), { message: SEGREDO_INVALIDO }, PAINEL_LIMITE_SEGREDO);
    }
    const lido = lerPainelLimiteSegredo({ PAINEL_LIMITE_SEGREDO: SEGREDO_32 }, nodeEnv);
    assert.ok(Buffer.isBuffer(lido.painelLimiteSegredo));
    assert.equal(lido.painelLimiteSegredo.length, 32);
    assert.ok(lido.painelLimiteSegredo.equals(Buffer.alloc(32, 9)));
    assert.equal(lido.painelLimiteSegredoAleatorio, false);
  }
  // A mensagem nunca traz o valor.
  assert.throws(
    () => lerPainelLimiteSegredo({ PAINEL_LIMITE_SEGREDO: 'curto-demais' }, 'production'),
    (erro) => erro.message === SEGREDO_INVALIDO && !erro.message.includes('curto-demais'),
  );
});

test('CIT-78 CA9: lerPainelLimiteSegredo sem a variável fora de produção → 32 bytes aleatórios por chamada, marcados', { tag: '@CIT-78' }, () => {
  for (const nodeEnv of ['development', 'test']) {
    const a = lerPainelLimiteSegredo({}, nodeEnv);
    const b = lerPainelLimiteSegredo({}, nodeEnv);
    assert.equal(a.painelLimiteSegredo.length, 32);
    assert.equal(b.painelLimiteSegredo.length, 32);
    assert.ok(!a.painelLimiteSegredo.equals(b.painelLimiteSegredo));
    assert.equal(a.painelLimiteSegredoAleatorio, true);
  }
});

test('CIT-78 CA9: carregarConfig só lê PAINEL_LIMITE_SEGREDO com o painel (ou, CIT-90, os domínios; CIT-233, os pedidos) ligado', { tag: '@CIT-78' }, () => {
  const desligado = carregarConfig({
    ...AMBIENTE_BASE, PAINEL_HABILITADO: 'false', DOMINIOS_HABILITADO: 'false', PEDIDOS_HABILITADO: 'false', PAINEL_LIMITE_SEGREDO: 'invalida',
  });
  assert.ok(!Object.hasOwn(desligado, 'painelLimiteSegredo'));
  assert.ok(!Object.hasOwn(carregarConfig(AMBIENTE_PRODUCAO), 'painelLimiteSegredo'));
  assert.throws(() => carregarConfig({ ...AMBIENTE_BASE, PAINEL_LIMITE_SEGREDO: 'invalida' }), { message: SEGREDO_INVALIDO });
  const ligado = carregarConfig({ ...AMBIENTE_BASE, PAINEL_LIMITE_SEGREDO: SEGREDO_32 });
  assert.ok(ligado.painelLimiteSegredo.equals(Buffer.alloc(32, 9)));
  assert.equal(ligado.painelLimiteSegredoAleatorio, false);
  assert.equal(carregarConfig(AMBIENTE_BASE).painelLimiteSegredoAleatorio, true);
  // O worker não lê.
  assert.ok(!Object.hasOwn(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_LIMITE_SEGREDO: SEGREDO_32 }), 'painelLimiteSegredo'));
});

test('CIT-78 CA9 (CIT-405): produção com a flag e sem as exigências → a mensagem da trava na API e no worker, mesmo com o segredo', { tag: '@CIT-78' }, () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...AMBIENTE_PAINEL, PAINEL_HABILITADO: 'true', PAINEL_LIMITE_SEGREDO: SEGREDO_32 }),
    { message: trava('EMAIL_TRANSPORTE=smtp', 'PAINEL_PRODUCAO_LIBERADO=true') },
  );
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, PAINEL_HABILITADO: 'true', PAINEL_URL_BASE: 'https://novo.citmail.com.br/' }),
    { message: trava('EMAIL_TRANSPORTE=smtp', 'PAINEL_PRODUCAO_LIBERADO=true') },
  );
});

test('CIT-405 CA3: construirApp em produção com o painel ligado loga warn sem valores; desligado ou fora de produção, não', { tag: '@CIT-405' }, async () => {
  const avisosDe = (captura) => captura.linhas().filter((linha) => linha.msg === 'painel liberado em produção pelo responsável');
  const pool = { query: async () => ({ rows: [] }) };
  const REDIS_URL = urlRedisTeste();
  const casos = [
    [{ nodeEnv: 'production', painelHabilitado: true, redisUrl: REDIS_URL, painelLimiteSegredo: Buffer.alloc(32, 9), painelLimiteSegredoAleatorio: false }, 1],
    [{ nodeEnv: 'production', painelHabilitado: false }, 0],
    [{ nodeEnv: 'development', painelHabilitado: true, redisUrl: REDIS_URL }, 0],
  ];
  for (const [parcial, esperados] of casos) {
    const captura = criarCapturaDeLog();
    const app = construirApp(criarConfigTeste(parcial), { pool, logStream: captura.stream });
    await app.ready();
    await app.close();
    const avisos = avisosDe(captura);
    assert.equal(avisos.length, esperados, JSON.stringify(parcial.nodeEnv));
    if (esperados) {
      assert.equal(avisos[0].level, 40);
      assert.ok(!captura.texto().includes(REDIS_URL));
    }
  }
});

test('CIT-78 CA9: construirApp com segredo aleatório loga warn sem o valor em development (só quando cria o limitador), não em test; em produção sem segredo lança', { tag: '@CIT-78' }, async () => {
  const REDIS_URL = urlRedisTeste();
  const avisosDe = (captura) => captura.linhas().filter((linha) => linha.msg === 'segredo do limitador aleatório');
  for (const [nodeEnv, esperaWarn] of [['development', true], ['test', false]]) {
    const config = carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: nodeEnv, REDIS_URL });
    const captura = criarCapturaDeLog();
    const app = construirApp(config, { pool: { query: async () => ({ rows: [] }) }, logStream: captura.stream });
    await app.ready();
    await app.close();
    const avisos = avisosDe(captura);
    assert.equal(avisos.length, esperaWarn ? 1 : 0, nodeEnv);
    if (esperaWarn) assert.equal(avisos[0].level, 40);
    const texto = captura.texto();
    assert.ok(!texto.includes(config.painelLimiteSegredo.toString('base64url')));
    assert.ok(!texto.includes(config.painelLimiteSegredo.toString('hex')));
    assert.ok(!texto.includes(config.painelLimiteSegredo.toString('base64')));
  }
  // Sem REDIS_URL o limitador não é criado (rotas em 503): sem warn.
  const semRedis = criarCapturaDeLog();
  const app0 = construirApp(carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development' }), { pool: { query: async () => ({ rows: [] }) }, logStream: semRedis.stream });
  await app0.ready();
  await app0.close();
  assert.equal(avisosDe(semRedis).length, 0);
  // Config montada à mão sem segredo: aleatório fora de produção, com o mesmo warn fora de test.
  const captura = criarCapturaDeLog();
  const app = construirApp(criarConfigTeste({ nodeEnv: 'development', redisUrl: REDIS_URL }), { pool: { query: async () => ({ rows: [] }) }, logStream: captura.stream });
  await app.ready();
  await app.close();
  assert.equal(avisosDe(captura).length, 1);
  assert.throws(
    () => construirApp(criarConfigTeste({ nodeEnv: 'production', painelHabilitado: true }), { pool: { query: async () => ({ rows: [] }) } }),
    { message: 'PAINEL_LIMITE_SEGREDO não definida' },
  );
  // Com o segredo da config, sem warn.
  const comSegredo = criarCapturaDeLog();
  const app2 = construirApp(
    criarConfigTeste({ nodeEnv: 'development', redisUrl: REDIS_URL, painelLimiteSegredo: Buffer.alloc(32, 9), painelLimiteSegredoAleatorio: false }),
    { pool: { query: async () => ({ rows: [] }) }, logStream: comSegredo.stream },
  );
  await app2.ready();
  await app2.close();
  assert.equal(avisosDe(comSegredo).length, 0);
});

test('CIT-78 CA9: construirApp com painel.sessoes injetado sem painel.limitador lança erro de configuração', { tag: '@CIT-78' }, () => {
  const sessoes = { pronto: () => true };
  assert.throws(
    () => construirApp(criarConfigTeste({ nodeEnv: 'test' }), { pool: { query: async () => ({ rows: [] }) }, painel: { sessoes } }),
    { message: 'painel.limitador obrigatório com painel.sessoes injetado (CIT-78)' },
  );
  // Painel desligado: nada é exigido.
  assert.doesNotThrow(() => construirApp(
    criarConfigTeste({ nodeEnv: 'test', painelHabilitado: false }), { pool: { query: async () => ({ rows: [] }) }, painel: { sessoes } },
  ));
});

test('CIT-87: construirApp com painel.sessoes e painel.limitador injetados sem painel.trava lança erro de configuração', { tag: '@CIT-87' }, () => {
  const painel = { sessoes: { pronto: () => true }, limitador: { pronto: () => true } };
  assert.throws(
    () => construirApp(criarConfigTeste({ nodeEnv: 'test' }), { pool: { query: async () => ({ rows: [] }) }, painel }),
    { message: 'painel.trava obrigatória com painel.sessoes injetado (CIT-87)' },
  );
  assert.doesNotThrow(() => construirApp(
    criarConfigTeste({ nodeEnv: 'test', painelHabilitado: false }), { pool: { query: async () => ({ rows: [] }) }, painel },
  ));
});

// CIT-90 (CA-A6): flag da consulta de disponibilidade de domínio e conexão Redis comum ao
// painel e aos domínios (um único `onClose` fecha a conexão que o app criou).

test('CIT-90 CA-A6: DOMINIOS_HABILITADO ausente é true fora de produção e false em produção; true aceito em produção com REDIS_URL', { tag: '@CIT-90' }, () => {
  assert.equal(carregarConfig(AMBIENTE_BASE).dominiosHabilitado, true);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development', DOMINIOS_HABILITADO: '' }).dominiosHabilitado, true);
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO).dominiosHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, DOMINIOS_HABILITADO: 'false' }).dominiosHabilitado, false);
  const producao = carregarConfig({
    ...AMBIENTE_PRODUCAO, DOMINIOS_HABILITADO: 'true', REDIS_URL: 'redis://127.0.0.1:6379', PAINEL_LIMITE_SEGREDO: SEGREDO_32,
  });
  assert.equal(producao.dominiosHabilitado, true);
  assert.equal(producao.painelHabilitado, false);
  assert.ok(producao.painelLimiteSegredo.equals(Buffer.alloc(32, 9)));
});

test('CIT-90 CA-A6: DOMINIOS_HABILITADO inválida impede a subida citando a variável', { tag: '@CIT-90' }, () => {
  for (const valor of ['sim', 'TRUE', '1', ' true']) {
    assert.throws(
      () => carregarConfig({ ...AMBIENTE_BASE, DOMINIOS_HABILITADO: valor }),
      { message: 'DOMINIOS_HABILITADO inválida: use true ou false' },
      valor,
    );
  }
});

test('CIT-90 CA-A6: produção com DOMINIOS_HABILITADO=true exige REDIS_URL e PAINEL_LIMITE_SEGREDO (painel desligado)', { tag: '@CIT-90' }, () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, DOMINIOS_HABILITADO: 'true', PAINEL_LIMITE_SEGREDO: SEGREDO_32 }),
    { message: 'REDIS_URL não definida' },
  );
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, DOMINIOS_HABILITADO: 'true', REDIS_URL: 'redis://127.0.0.1:6379' }),
    { message: 'PAINEL_LIMITE_SEGREDO não definida' },
  );
  // Fora de produção, sem REDIS_URL, a config sobe (a rota responde 503).
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, DOMINIOS_HABILITADO: 'true' }).redisUrl, undefined);
});

// Conexões abertas no Redis de teste, contadas por `CLIENT LIST` (a sonda conta uma). O caso com
// domínios ligados e painel desligado, que abre a conexão, fica em dominios-disponibilidade.test.js.
async function contarClientes(sonda) {
  const lista = await sonda.call('CLIENT', 'LIST');
  return lista.split('\n').filter((linha) => linha.trim()).length;
}

test('CIT-90 CA-A6: com dominios.limitador injetado (painel desligado ou com sessões injetadas), nenhuma conexão é criada', { tag: '@CIT-90' }, async (t) => {
  const sonda = new Redis(urlRedisTeste());
  t.after(() => sonda.disconnect());
  const antes = await contarClientes(sonda);
  const limitador = { pronto: () => true };
  const casos = [
    [{ painelHabilitado: false }, { dominios: { limitador } }],
    [{}, { dominios: { limitador }, painel: { sessoes: { pronto: () => true }, limitador, trava: {} } }],
  ];
  for (const [sobrescritas, injecao] of casos) {
    const config = criarConfigTeste({ dominiosHabilitado: true, redisUrl: urlRedisTeste(), ...sobrescritas });
    const app = construirApp(config, { pool: { query: async () => ({ rows: [] }) }, filas: {}, ...injecao });
    await app.ready();
    await new Promise((resolver) => setTimeout(resolver, 200));
    assert.equal(await contarClientes(sonda), antes);
    await app.close();
  }
});

// CIT-233 CA8: a rota de pedidos usa o limitador do painel, então produção com pedidos ligados exige Redis e o segredo.
test('CIT-233 CA8: produção com PEDIDOS_HABILITADO=true e sem REDIS_URL lança "REDIS_URL não definida"', { tag: '@CIT-233' }, () => {
  const { REDIS_URL: _descartada, ...semRedis } = AMBIENTE_ASAAS;
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...semRedis }, { termosMinuta: false, privacidadeProvisoria: false }),
    { message: 'REDIS_URL não definida' },
  );
});

test('CIT-233 CA8: produção com PEDIDOS_HABILITADO=true, REDIS_URL e sem PAINEL_LIMITE_SEGREDO lança "PAINEL_LIMITE_SEGREDO não definida"', { tag: '@CIT-233' }, () => {
  const { PAINEL_LIMITE_SEGREDO: _descartado, ...semSegredo } = AMBIENTE_ASAAS;
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, ...semSegredo }, { termosMinuta: false, privacidadeProvisoria: false }),
    { message: 'PAINEL_LIMITE_SEGREDO não definida' },
  );
});

test('CIT-233 CA8: com painel e domínios desligados e pedidos ligado fora de produção, o segredo do limitador é lido (aleatório se ausente)', { tag: '@CIT-233' }, () => {
  const config = carregarConfig({
    ...AMBIENTE_BASE, NODE_ENV: 'development', PAINEL_HABILITADO: 'false', DOMINIOS_HABILITADO: 'false', PEDIDOS_HABILITADO: 'true',
  });
  assert.equal(config.painelLimiteSegredo.length, 32);
  assert.equal(config.painelLimiteSegredoAleatorio, true);
});

// CIT-291 CA8: EXPIRACAO_HABILITADA (expiração do pedido não pago) nasce desligada em todos os ambientes.
const TAG_291 = { tag: '@CIT-291' };

test('CIT-291 CA8: EXPIRACAO_HABILITADA ausente ou vazia é false fora e dentro de produção', TAG_291, () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' }).expiracaoHabilitada, false);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', EXPIRACAO_HABILITADA: '' }).expiracaoHabilitada, false);
  assert.equal(carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO).expiracaoHabilitada, false);
});

test('CIT-291 CA8: EXPIRACAO_HABILITADA true liga e false desliga, sem depender de PAINEL_HABILITADO', TAG_291, () => {
  const base = { ...AMBIENTE_WORKER, NODE_ENV: 'development', PAINEL_HABILITADO: 'false' };
  const ligada = carregarConfigWorker({ ...base, EXPIRACAO_HABILITADA: 'true' });
  assert.equal(ligada.expiracaoHabilitada, true);
  assert.equal(ligada.painelHabilitado, false);
  assert.equal(carregarConfigWorker({ ...base, EXPIRACAO_HABILITADA: 'false' }).expiracaoHabilitada, false);
});

test('CIT-291 CA8: EXPIRACAO_HABILITADA em produção pode ser ligada', TAG_291, () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, EXPIRACAO_HABILITADA: 'true' }).expiracaoHabilitada, true);
});

for (const valor of ['talvez', 'sim', '1', 'TRUE']) {
  test(`CIT-291 CA8: EXPIRACAO_HABILITADA com ${JSON.stringify(valor)} lança erro citando a variável`, TAG_291, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', EXPIRACAO_HABILITADA: valor }),
      (erro) => { assert.match(erro.message, /EXPIRACAO_HABILITADA inválida/); return true; },
    );
  });
}

// CIT-67 (CA10): a Skymail no worker, atrás de CITMAIL_SERVICO_EMAIL_HABILITADO (desligada por padrão em todos os
// ambientes até a #68). Só com a flag ligada as variáveis são lidas e validadas.
const TAG_67 = { tag: '@CIT-67' };
const SKYMAIL_BASE_PRODUCAO = 'https://api.skymail.net.br';
const SKYMAIL_COMPLETO = {
  CITMAIL_SERVICO_EMAIL_HABILITADO: 'true',
  CITMAIL_SERVICO_EMAIL_BASE_URL: SKYMAIL_BASE_PRODUCAO,
  CITMAIL_ADMIN_USERNAME: 'USUARIO-FICTICIO',
  CITMAIL_ADMIN_PASSWORD: 'SENHA-FICTICIA',
  CITMAIL_PRIVATE_KEY: Buffer.from('CHAVE-FICTICIA-32-bytes-de-teste!').toString('base64'),
  CITMAIL_SERVICO_EMAIL_LOG_SEGREDO: Buffer.alloc(32, 7).toString('base64url'),
  // CIT-68: obrigatórias com a flag ligada.
  CITMAIL_SERVICO_EMAIL_CLIENT_ID: '9001',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: '101',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: '102',
  CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: '103',
  // CIT-227: obrigatória com a flag fora de development e test.
  CITMAIL_WEBMAIL_URL: 'https://webmail.exemplo.test/',
};
const AMBIENTE_WORKER_DEV = { ...AMBIENTE_WORKER, NODE_ENV: 'development' };
const poolFalsoSkymail = { async query() { return { rows: [] }; }, on() {} };

test('CA10: sem variável da Skymail o worker de produção sobe com a flag desligada e sem adaptador', TAG_67, () => {
  const config = carregarConfigWorker(AMBIENTE_WORKER_PRODUCAO);
  assert.equal(config.skymailHabilitado, false);
  assert.equal(criarAdaptadorSkymail(config, { pool: poolFalsoSkymail }), undefined);
});

test('CA10: sem variável da Skymail o worker fora de produção também tem a flag desligada', TAG_67, () => {
  assert.equal(carregarConfigWorker(AMBIENTE_WORKER_DEV).skymailHabilitado, false);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, CITMAIL_SERVICO_EMAIL_HABILITADO: '' }).skymailHabilitado, false);
});

test('CA10: com a flag desligada nenhuma variável da Skymail é lida, mesmo inválida', TAG_67, () => {
  const config = carregarConfigWorker({
    ...AMBIENTE_WORKER_PRODUCAO,
    CITMAIL_SERVICO_EMAIL_HABILITADO: 'false',
    CITMAIL_SERVICO_EMAIL_BASE_URL: 'http://x',
    CITMAIL_PRIVATE_KEY: '@@@',
    CITMAIL_SERVICO_EMAIL_TIMEOUT_MS: 'abc',
    CITMAIL_SERVICO_EMAIL_LOG_SEGREDO: 'curto',
  });
  assert.equal(config.skymailHabilitado, false);
  assert.equal(criarAdaptadorSkymail(config, { pool: poolFalsoSkymail }), undefined);
});

for (const valor of ['sim', 'TRUE', '1', 'talvez']) {
  test(`CA10: CITMAIL_SERVICO_EMAIL_HABILITADO com ${JSON.stringify(valor)} lança erro citando a variável`, TAG_67, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, CITMAIL_SERVICO_EMAIL_HABILITADO: valor }),
      (erro) => { assert.match(erro.message, /CITMAIL_SERVICO_EMAIL_HABILITADO/); return true; },
    );
  });
}

for (const [rotulo, base] of [['produção', AMBIENTE_WORKER_PRODUCAO], ['desenvolvimento', AMBIENTE_WORKER_DEV]]) {
  test(`CA10: flag ligada sem nenhuma variável da Skymail lança erro em ${rotulo}`, TAG_67, () => {
    assert.throws(() => carregarConfigWorker({ ...base, CITMAIL_SERVICO_EMAIL_HABILITADO: 'true' }));
  });

  test(`CA10: flag ligada só com o usuário lança erro em ${rotulo}`, TAG_67, () => {
    assert.throws(() => carregarConfigWorker({ ...base, CITMAIL_SERVICO_EMAIL_HABILITADO: 'true', CITMAIL_ADMIN_USERNAME: 'USUARIO-FICTICIO' }));
  });
}

for (const nome of ['CITMAIL_SERVICO_EMAIL_BASE_URL', 'CITMAIL_ADMIN_USERNAME', 'CITMAIL_ADMIN_PASSWORD', 'CITMAIL_PRIVATE_KEY', 'CITMAIL_SERVICO_EMAIL_LOG_SEGREDO']) {
  test(`CA10: flag ligada sem ${nome} lança erro citando a variável`, TAG_67, () => {
    const { [nome]: _descartado, ...incompleto } = SKYMAIL_COMPLETO;
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...incompleto }),
      (erro) => { assert.match(erro.message, new RegExp(nome)); return true; },
    );
  });
}

test('CA10: em produção a flag ligada com o conjunto completo é aceita, com timeout 10000 e intervalo 1100 por padrão', TAG_67, () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO });
  assert.equal(config.skymailHabilitado, true);
  assert.equal(config.skymailTimeoutMs, 10000);
  assert.equal(config.skymailIntervaloMs, 1100);
  assert.ok(criarAdaptadorSkymail(config, { pool: poolFalsoSkymail }));
});

const INVALIDOS_EM_PRODUCAO = [
  ['base com http://', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'http://api.skymail.net.br' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com outro host', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://outro.host' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com porta', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br:8443' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com credencial na URL', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://u:p@api.skymail.net.br' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com caminho diferente de /v1', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br/v2' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com caminho abaixo de /v1', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br/v1/client' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com /V1 em maiúsculas', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br/V1' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com /v1// no fim', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br/v1//' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['base com query depois de /v1', { CITMAIL_SERVICO_EMAIL_BASE_URL: 'https://api.skymail.net.br/v1?x=1' }, /CITMAIL_SERVICO_EMAIL_BASE_URL/],
  ['chave fora do regex de base64', { CITMAIL_PRIVATE_KEY: '@@@' }, /CITMAIL_PRIVATE_KEY/],
  ['segredo do log de 20 bytes', { CITMAIL_SERVICO_EMAIL_LOG_SEGREDO: Buffer.alloc(20, 7).toString('base64url') }, /CITMAIL_SERVICO_EMAIL_LOG_SEGREDO/],
  ['segredo do log de 31 bytes', { CITMAIL_SERVICO_EMAIL_LOG_SEGREDO: Buffer.alloc(31, 7).toString('base64url') }, /CITMAIL_SERVICO_EMAIL_LOG_SEGREDO/],
  ['timeout acima de 30000', { CITMAIL_SERVICO_EMAIL_TIMEOUT_MS: '31000' }, /CITMAIL_SERVICO_EMAIL_TIMEOUT_MS/],
  ['timeout abaixo de 1000', { CITMAIL_SERVICO_EMAIL_TIMEOUT_MS: '999' }, /CITMAIL_SERVICO_EMAIL_TIMEOUT_MS/],
  ['intervalo abaixo de 1100', { CITMAIL_SERVICO_EMAIL_INTERVALO_MS: '1099' }, /CITMAIL_SERVICO_EMAIL_INTERVALO_MS/],
  ['intervalo acima de 10000', { CITMAIL_SERVICO_EMAIL_INTERVALO_MS: '10001' }, /CITMAIL_SERVICO_EMAIL_INTERVALO_MS/],
];

for (const [rotulo, sobrescrita, citacao] of INVALIDOS_EM_PRODUCAO) {
  test(`CA10: em produção, flag ligada com ${rotulo} lança erro citando a variável`, TAG_67, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO, ...sobrescrita }),
      (erro) => {
        assert.match(erro.message, citacao);
        for (const valor of Object.values(sobrescrita)) assert.ok(!erro.message.includes(valor) || /^https?:/.test(valor));
        assert.ok(!erro.message.includes(SKYMAIL_COMPLETO.CITMAIL_ADMIN_PASSWORD));
        return true;
      },
    );
  });
}

test('CA10: os limites de timeout (1000 e 30000) e de intervalo (1100 e 10000) são aceitos', TAG_67, () => {
  for (const [nome, valor] of [['CITMAIL_SERVICO_EMAIL_TIMEOUT_MS', '1000'], ['CITMAIL_SERVICO_EMAIL_TIMEOUT_MS', '30000'], ['CITMAIL_SERVICO_EMAIL_INTERVALO_MS', '1100'], ['CITMAIL_SERVICO_EMAIL_INTERVALO_MS', '10000']]) {
    assert.doesNotThrow(() => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO, [nome]: valor }), `${nome}=${valor}`);
  }
});

test('CA10: fora de produção a flag ligada aceita base http://127.0.0.1 com porta (stub)', TAG_67, () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, ...SKYMAIL_COMPLETO, CITMAIL_SERVICO_EMAIL_BASE_URL: 'http://127.0.0.1:4321' });
  assert.equal(config.skymailHabilitado, true);
});

// CIT-82 (ADR 0017, item 11): a API lê as variáveis só com o painel e a flag ligados (casos em painel-senha-caixa.test.js).
test('CIT-82: fora de produção, http:// só no loopback', { tag: '@CIT-82' }, () => {
  const comBase = (base) => () => carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, ...SKYMAIL_COMPLETO, CITMAIL_SERVICO_EMAIL_BASE_URL: base });
  for (const base of ['http://api.skymail.net.br', 'http://10.0.0.5:8080', 'ftp://127.0.0.1']) {
    assert.throws(comBase(base), /CITMAIL_SERVICO_EMAIL_BASE_URL inválida/, base);
  }
  for (const base of ['http://localhost:4321', 'http://[::1]:4321', 'https://api.skymail.net.br']) assert.doesNotThrow(comBase(base), base);
});

test('CA10: carregarConfig da API não lê as variáveis da Skymail com o painel desligado', TAG_67, () => {
  const semPainel = { ...AMBIENTE_BASE, PAINEL_HABILITADO: 'false' };
  assert.doesNotThrow(() => carregarConfig({ ...semPainel, CITMAIL_SERVICO_EMAIL_HABILITADO: 'sim' }));
  assert.doesNotThrow(() => carregarConfig({ ...semPainel, CITMAIL_SERVICO_EMAIL_HABILITADO: 'true' }));
  assert.equal(carregarConfig({ ...semPainel, ...SKYMAIL_COMPLETO }).skymailHabilitado, false);
});

// CIT-493: a API da Skymail só atende sob `/v1` (sem ele, 404 em toda rota). Em produção a base vira sempre a origem
// mais `/v1`, com ou sem o `/v1` na variável.
const SKYMAIL_BASE_V1 = `${SKYMAIL_BASE_PRODUCAO}/v1`;
for (const sufixo of ['?', '#']) {
  test(`CA10: em produção a base com ${JSON.stringify(sufixo)} sozinho no fim vira a origem com /v1`, TAG_67, () => {
    const config = carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO, CITMAIL_SERVICO_EMAIL_BASE_URL: `${SKYMAIL_BASE_PRODUCAO}${sufixo}` });
    assert.equal(config.skymailBaseUrl, SKYMAIL_BASE_V1);
  });
}

for (const base of [SKYMAIL_BASE_PRODUCAO, `${SKYMAIL_BASE_PRODUCAO}/`, SKYMAIL_BASE_V1, `${SKYMAIL_BASE_V1}/`]) {
  test(`CIT-493: em produção a base ${base} vira ${SKYMAIL_BASE_V1}`, { tag: '@CIT-493' }, () => {
    const config = carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO, CITMAIL_SERVICO_EMAIL_BASE_URL: base });
    assert.equal(config.skymailBaseUrl, SKYMAIL_BASE_V1);
  });
}

test('CA10: criarAdaptadorSkymail com a flag ligada e sem pool lança erro na montagem', TAG_67, () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, ...SKYMAIL_COMPLETO, CITMAIL_SERVICO_EMAIL_BASE_URL: 'http://127.0.0.1:4321' });
  assert.throws(() => criarAdaptadorSkymail(config, {}), /pool/);
});

// CIT-85: criar e excluir caixa juntas, em produção, exigem a regra de cobrança confirmada pelo responsável.
const CRIAR = { CITMAIL_CAIXA_CRIAR_HABILITADO: 'true' };
const EXCLUIR = { CITMAIL_CAIXA_EXCLUIR_HABILITADO: 'true' };
const CONFIRMADA = { CITMAIL_CAIXA_COBRANCA_CONFIRMADA: 'true' };
const ambienteCaixas = (nodeEnv, ...flags) => Object.assign(
  ambienteSkymail('https://api.skymail.net.br'), AMBIENTE_BASE, AMBIENTE_PAINEL,
  {
    NODE_ENV: nodeEnv, PAINEL_HABILITADO: 'true', PAINEL_PRODUCAO_LIBERADO: 'true', EMAIL_TRANSPORTE: 'smtp', PAINEL_LIMITE_SEGREDO: SEGREDO_32,
    ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS', ASAAS_BASE_URL: 'https://api.asaas.com/v3',
  }, ...flags,
);

test('CIT-85: em produção, criar e excluir juntas sem CITMAIL_CAIXA_COBRANCA_CONFIRMADA=true são recusadas na partida', { tag: '@CIT-85' }, () => {
  const mensagem = /^CITMAIL_CAIXA_CRIAR_HABILITADO e CITMAIL_CAIXA_EXCLUIR_HABILITADO juntas recusadas em produção: .*CITMAIL_CAIXA_COBRANCA_CONFIRMADA=true \(CIT-85\)$/;
  for (const extra of [{}, { CITMAIL_CAIXA_COBRANCA_CONFIRMADA: 'false' }]) {
    assert.throws(() => carregarConfig(ambienteCaixas('production', CRIAR, EXCLUIR, extra)), (erro) => { assert.match(erro.message, mensagem); return true; });
  }
});

test('CIT-85: com a confirmação, com só uma das flags ou fora de produção, a API sobe', { tag: '@CIT-85' }, () => {
  const ligadas = (...args) => { const c = carregarConfig(ambienteCaixas(...args)); return [c.caixaCriarHabilitado, c.caixaExcluirHabilitado]; };
  assert.deepEqual(ligadas('production', CRIAR, EXCLUIR, CONFIRMADA), [true, true]);
  assert.deepEqual(ligadas('production', CRIAR), [true, false]);
  assert.deepEqual(ligadas('production', EXCLUIR), [false, true]);
  assert.deepEqual(ligadas('production', CONFIRMADA), [false, false]);
  assert.deepEqual(ligadas('development', CRIAR, EXCLUIR), [true, true]);
  assert.throws(() => carregarConfig(ambienteCaixas('development', { CITMAIL_CAIXA_COBRANCA_CONFIRMADA: 'sim' })), /CITMAIL_CAIXA_COBRANCA_CONFIRMADA/);
});

// CIT-100 (CA0): `CUPOM_HABILITADO` nasce desligada em todo ambiente; em produção, ligada exige
// `CUPOM_P13_CONFIRMADA=true` (premissa P13 do Asaas, confirmada no sandbox pelo responsável).
const TAG_100 = { tag: '@CIT-100' };
const MENSAGEM_P13 = 'CUPOM_HABILITADO recusada em produção: premissa P13 não confirmada no sandbox (CIT-100)';

test('CIT-100 CA0: CUPOM_HABILITADO ausente é false em desenvolvimento, em teste e em produção', TAG_100, () => {
  assert.equal(carregarConfig(AMBIENTE_BASE).cupomHabilitado, false);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development' }).cupomHabilitado, false);
  assert.equal(carregarConfig(AMBIENTE_PRODUCAO).cupomHabilitado, false);
});

test('CIT-100 CA0: CUPOM_HABILITADO vazia usa o padrão false', TAG_100, () => {
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, CUPOM_HABILITADO: '' }).cupomHabilitado, false);
});

test('CIT-100 CA0: CUPOM_HABILITADO=sim lança erro citando a variável', TAG_100, () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_BASE, CUPOM_HABILITADO: 'sim' }),
    (erro) => { assert.match(erro.message, /CUPOM_HABILITADO/); return true; },
  );
});

test('CIT-100 CA0: CUPOM_HABILITADO=true fora de produção liga o cupom sem exigir a P13', TAG_100, () => {
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, CUPOM_HABILITADO: 'true' }).cupomHabilitado, true);
  assert.equal(carregarConfig({ ...AMBIENTE_BASE, NODE_ENV: 'development', CUPOM_HABILITADO: 'true' }).cupomHabilitado, true);
});

test('CIT-100 CA0: produção com CUPOM_HABILITADO=true e sem CUPOM_P13_CONFIRMADA lança a recusa da P13', TAG_100, () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, CUPOM_HABILITADO: 'true' }),
    { message: MENSAGEM_P13 },
  );
});

test('CIT-100 CA0: produção com CUPOM_HABILITADO=true e CUPOM_P13_CONFIRMADA=false lança a recusa da P13', TAG_100, () => {
  assert.throws(
    () => carregarConfig({ ...AMBIENTE_PRODUCAO, CUPOM_HABILITADO: 'true', CUPOM_P13_CONFIRMADA: 'false' }),
    { message: MENSAGEM_P13 },
  );
});

test('CIT-100 CA0: produção com as duas variáveis em true carrega com o cupom ligado', TAG_100, () => {
  // ligado, o cupom usa o limitador do orçamento: a produção exige o segredo dele (e o Redis)
  const { REDIS_URL, PAINEL_LIMITE_SEGREDO } = AMBIENTE_ASAAS;
  const config = carregarConfig({ ...AMBIENTE_PRODUCAO, REDIS_URL, PAINEL_LIMITE_SEGREDO, CUPOM_HABILITADO: 'true', CUPOM_P13_CONFIRMADA: 'true' });
  assert.equal(config.cupomHabilitado, true);
});

test('CIT-100 CA0: produção só com CUPOM_P13_CONFIRMADA=true carrega com o cupom desligado', TAG_100, () => {
  assert.equal(carregarConfig({ ...AMBIENTE_PRODUCAO, CUPOM_P13_CONFIRMADA: 'true' }).cupomHabilitado, false);
});

test('CIT-100 CA7: o worker lê a flag: false por padrão, true ligada e a mesma recusa em produção', TAG_100, () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development' }).cupomHabilitado, false);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER, NODE_ENV: 'development', CUPOM_HABILITADO: 'true' }).cupomHabilitado, true);
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, CUPOM_HABILITADO: 'true' }),
    (erro) => { assert.match(erro.message, /CUPOM_HABILITADO recusada em produção/); return true; },
  );
});

// CIT-76 CA6: CITMAIL_ADDONS_HABILITADO exige CITMAIL_SERVICO_EMAIL_HABILITADO.
const TAG_76 = { tag: '@CIT-76' };

test('CIT-76 CA6: CITMAIL_ADDONS_HABILITADO sem a flag do serviço de e-mail falha na carga, citando a variável', TAG_76, () => {
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, CITMAIL_ADDONS_HABILITADO: 'true' }),
    (erro) => erro.message.includes('CITMAIL_ADDONS_HABILITADO') && erro.message.includes('CITMAIL_SERVICO_EMAIL_HABILITADO'),
  );
});

test('CIT-76 CA6: CITMAIL_ADDONS_HABILITADO desligada carrega normalmente e vale false', TAG_76, () => {
  assert.equal(carregarConfigWorker(AMBIENTE_WORKER_DEV).addonsHabilitado, false);
  assert.equal(carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, CITMAIL_ADDONS_HABILITADO: 'false' }).addonsHabilitado, false);
});

// CIT-102 (CA5): a varredura de faturas novas, atrás de CITMAIL_AVISO_FATURA_HABILITADO (padrão false, também em
// produção). Ligada, exige o e-mail (CITMAIL_SERVICO_EMAIL_HABILITADO) e ASAAS_API_KEY; não exige o webhook.
const TAG_102 = { tag: '@CIT-102' };
const AMBIENTE_AVISO_FATURA = {
  ...AMBIENTE_WORKER_DEV,
  ...SKYMAIL_COMPLETO,
  FILA_BACKOFF_MS: '30000',
  ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS',
  ASAAS_BASE_URL: 'https://sandbox.asaas.com/api/v3',
  CITMAIL_AVISO_FATURA_HABILITADO: 'true',
};

for (const [rotulo, base] of [['produção', AMBIENTE_WORKER_PRODUCAO], ['desenvolvimento', AMBIENTE_WORKER_DEV]]) {
  test(`CIT-102 CA5: sem CITMAIL_AVISO_FATURA_HABILITADO a flag é false em ${rotulo}`, TAG_102, () => {
    assert.equal(carregarConfigWorker(base).avisoFaturaHabilitado, false);
  });
}

test('CIT-102 CA5: com a flag desligada nenhuma outra variável é exigida, mesmo sem e-mail nem ASAAS_API_KEY', TAG_102, () => {
  const config = carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, CITMAIL_AVISO_FATURA_HABILITADO: 'false' });
  assert.equal(config.avisoFaturaHabilitado, false);
});

test('CIT-102 CA5: a flag ligada com o conjunto completo é aceita', TAG_102, () => {
  assert.equal(carregarConfigWorker(AMBIENTE_AVISO_FATURA).avisoFaturaHabilitado, true);
});

test('CIT-102 CA5: a flag ligada em desenvolvimento aceita EMAIL_TRANSPORTE desligado', TAG_102, () => {
  assert.equal(carregarConfigWorker({ ...AMBIENTE_AVISO_FATURA, EMAIL_TRANSPORTE: 'desligado' }).avisoFaturaHabilitado, true);
});

test('CIT-102 CA5: a flag ligada não exige CITMAIL_SERVICO_EMAIL_HABILITADO (a varredura não usa a Skymail)', TAG_102, () => {
  const { CITMAIL_SERVICO_EMAIL_HABILITADO: _descartado, ...semSkymail } = AMBIENTE_AVISO_FATURA;
  assert.equal(carregarConfigWorker(semSkymail).avisoFaturaHabilitado, true);
});

const AMBIENTE_AVISO_FATURA_PRODUCAO = {
  ...AMBIENTE_WORKER_PRODUCAO,
  ASAAS_API_KEY: 'CHAVE-FICTICIA-ASAAS',
  ASAAS_BASE_URL: 'https://api.asaas.com/v3',
  CITMAIL_AVISO_FATURA_HABILITADO: 'true',
};

test('CIT-102 CA5: em produção, a flag ligada sem EMAIL_TRANSPORTE=smtp lança erro citando as duas variáveis', TAG_102, () => {
  assert.throws(
    () => carregarConfigWorker(AMBIENTE_AVISO_FATURA_PRODUCAO),
    (erro) => {
      assert.match(erro.message, /CITMAIL_AVISO_FATURA_HABILITADO/);
      assert.match(erro.message, /EMAIL_TRANSPORTE=smtp/);
      return true;
    },
  );
});

test('CIT-102 CA5: em produção, a flag ligada com EMAIL_TRANSPORTE=smtp é aceita', TAG_102, () => {
  const config = carregarConfigWorker({
    ...AMBIENTE_AVISO_FATURA_PRODUCAO, ...AMBIENTE_EMAIL_SMTP, SMTP_HOST: 'smtp.exemplo.test',
  });
  assert.equal(config.avisoFaturaHabilitado, true);
});

test('CIT-102 CA5: a flag ligada sem ASAAS_API_KEY lança erro citando a variável, sem outros valores', TAG_102, () => {
  const { ASAAS_API_KEY: _descartado, ...semChave } = AMBIENTE_AVISO_FATURA;
  assert.throws(
    () => carregarConfigWorker(semChave),
    (erro) => {
      assert.match(erro.message, /CITMAIL_AVISO_FATURA_HABILITADO/);
      assert.match(erro.message, /ASAAS_API_KEY/);
      assert.ok(!erro.message.includes('SENHA-FICTICIA'));
      return true;
    },
  );
});

test('CIT-102 CA5: a flag ligada sem WEBHOOK_ASAAS_HABILITADO é aceita (a varredura não depende do webhook)', TAG_102, () => {
  const config = carregarConfigWorker({ ...AMBIENTE_AVISO_FATURA, WEBHOOK_ASAAS_HABILITADO: 'false' });
  assert.equal(config.avisoFaturaHabilitado, true);
  assert.equal(config.webhookAsaasHabilitado, false);
});

for (const valor of ['sim', 'TRUE', '1']) {
  test(`CIT-102 CA5: CITMAIL_AVISO_FATURA_HABILITADO com ${JSON.stringify(valor)} lança erro citando a variável`, TAG_102, () => {
    assert.throws(
      () => carregarConfigWorker({ ...AMBIENTE_AVISO_FATURA, CITMAIL_AVISO_FATURA_HABILITADO: valor }),
      (erro) => { assert.match(erro.message, /CITMAIL_AVISO_FATURA_HABILITADO/); return true; },
    );
  });
}
// CIT-227 (CA6): URL do webmail do e-mail de conta ativada, só no worker e só com CITMAIL_SERVICO_EMAIL_HABILITADO.
const TAG_227 = { tag: '@CIT-227' };
const WEBMAIL_PRODUCAO = 'https://webmail.exemplo.invalid/';

test('CIT-227 CA6: lerWebmailUrl aceita https com / no fim, usa o padrão em development e test e exige a variável fora deles', TAG_227, () => {
  assert.equal(lerWebmailUrl({ CITMAIL_WEBMAIL_URL: 'https://webmail.exemplo.test/app/' }, 'production'), 'https://webmail.exemplo.test/app/');
  for (const nodeEnv of ['development', 'test']) {
    assert.equal(lerWebmailUrl({}, nodeEnv), WEBMAIL_PRODUCAO);
    assert.equal(lerWebmailUrl({ CITMAIL_WEBMAIL_URL: '  ' }, nodeEnv), WEBMAIL_PRODUCAO);
  }
  assert.throws(() => lerWebmailUrl({}, 'production'), { message: 'CITMAIL_WEBMAIL_URL não definida' });
});

test('CIT-227 CA6: lerWebmailUrl recusa http, sem / no fim, query, fragmento, credenciais e texto que não é URL', TAG_227, () => {
  for (const valor of [
    'http://webmail.exemplo.test/', 'https://webmail.exemplo.test/sem-barra', 'https://webmail.exemplo.test/?a=1',
    'https://webmail.exemplo.test/?', 'https://webmail.exemplo.test/#x', 'https://u:s@webmail.exemplo.test/', 'webmail', 'javascript:alert(1)/',
  ]) {
    for (const nodeEnv of ['development', 'production']) {
      assert.throws(() => lerWebmailUrl({ CITMAIL_WEBMAIL_URL: valor }, nodeEnv), /^Error: CITMAIL_WEBMAIL_URL inválida/, valor);
    }
  }
});

test('CIT-227 CA6: lerWebmailUrl recusa loopback e .invalid fora de development e test, e os aceita lá', TAG_227, () => {
  for (const valor of [
    'https://localhost/', 'https://127.0.0.1/', 'https://127.1.2.3/webmail/', 'https://[::1]/', 'https://0.0.0.0/',
    'https://webmail.localhost/', 'https://webmail.exemplo.invalid/', 'https://WEBMAIL.EXEMPLO.INVALID/',
  ]) {
    assert.throws(() => lerWebmailUrl({ CITMAIL_WEBMAIL_URL: valor }, 'production'), /^Error: CITMAIL_WEBMAIL_URL inválida/, valor);
    assert.doesNotThrow(() => lerWebmailUrl({ CITMAIL_WEBMAIL_URL: valor }, 'development'), valor);
  }
});

test('CIT-227 CA6: carregarConfigWorker lê CITMAIL_WEBMAIL_URL só com a flag; ligada em produção sem ela, não sobe', TAG_227, () => {
  const ligada = carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, ...SKYMAIL_COMPLETO });
  assert.equal(ligada.webmailUrl, 'https://webmail.exemplo.test/');
  const desligada = carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, CITMAIL_WEBMAIL_URL: 'invalida' });
  assert.ok(!Object.hasOwn(desligada, 'webmailUrl'));
  const { CITMAIL_WEBMAIL_URL: _descartada, ...semWebmail } = SKYMAIL_COMPLETO;
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_PRODUCAO, ...semWebmail, FILA_BACKOFF_MS: '30000' }),
    { message: 'CITMAIL_WEBMAIL_URL não definida' },
  );
  const producao = carregarConfigWorker({
    ...AMBIENTE_WORKER_PRODUCAO, ...SKYMAIL_COMPLETO, FILA_BACKOFF_MS: '30000', CITMAIL_WEBMAIL_URL: 'https://webmail.exemplo.test/',
  });
  assert.equal(producao.webmailUrl, 'https://webmail.exemplo.test/');
  assert.throws(
    () => carregarConfigWorker({ ...AMBIENTE_WORKER_DEV, ...SKYMAIL_COMPLETO, CITMAIL_WEBMAIL_URL: 'http://x/' }),
    /CITMAIL_WEBMAIL_URL inválida/,
  );
});
