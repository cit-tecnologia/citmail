// Auxiliares da suíte da API: banco de teste temporário (criado e removido
// por teste), migrações programáticas e fábrica do app de teste via
// `construirApp(config, { pool, logStream })`.
//
// Contrato conferido em `api/src/config.js` e `api/src/app.js` (código já
// escrito pelo executor em paralelo a este arquivo): `carregarConfig(env =
// process.env)` devolve `{ databaseUrl, host, port, corsOrigens (array),
// logLevel, nodeEnv }`; `construirApp(config, { pool, logStream })` cria seu
// próprio `pg.Pool` a partir de `config.databaseUrl` (via `criarPool` de
// `banco.js`) quando `pool` não é passado, e só fecha (`onClose`) o pool que
// ele mesmo criou — por isso `fechar()` abaixo só chama `pool.end()` quando
// foi este arquivo que criou o pool (`comBanco: true` sem override).

import { createHash, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import { construirApp } from '../src/app.js';
import { criarLogger } from '../src/log.js';
import { criarConexaoProdutor, criarConexaoWorker } from '../src/fila/conexao.js';
import { gerarHashSenha } from '../src/painel/senha.js';
import { criarSessoes } from '../src/painel/sessoes.js';
import { criarLimitador } from '../src/limite/limitador.js';
import { criarTrava } from '../src/painel/trava.js';
import { criarFilas } from '../src/fila/filas.js';
import { criarWorkers } from '../src/fila/worker.js';
import { criarEnvioTelegram } from '../src/alertas/telegram.js';

export const URL_ADMIN_TESTE_PADRAO = 'postgres://postgres@127.0.0.1:55433/postgres';

let contadorBancos = 0;

export function urlAdminTeste() {
  return process.env.DATABASE_URL_TESTE ?? URL_ADMIN_TESTE_PADRAO;
}

function urlComBanco(urlBase, nomeBanco) {
  const url = new URL(urlBase);
  url.pathname = `/${nomeBanco}`;
  return url.toString();
}

/**
 * Cria um banco de dados novo e vazio no Postgres de teste, com nome único
 * por processo e por chamada (`citmail_teste_<pid>_<n>`).
 */
export async function criarBancoTemporario() {
  const urlBase = urlAdminTeste();
  const nomeBanco = `citmail_teste_${process.pid}_${contadorBancos++}`;

  const cliente = new Client({ connectionString: urlBase });
  await cliente.connect();
  try {
    await cliente.query(`CREATE DATABASE "${nomeBanco}"`);
  } finally {
    await cliente.end();
  }

  return { nomeBanco, url: urlComBanco(urlBase, nomeBanco) };
}

/**
 * Encerra conexões pendentes e apaga o banco temporário e os papéis
 * `<banco>_aplicacao` e `<banco>_retencao`. Idempotente.
 */
export async function removerBancoTemporario(nomeBanco) {
  if (!nomeBanco) return;

  const cliente = new Client({ connectionString: urlAdminTeste() });
  await cliente.connect();
  try {
    await cliente.query(
      `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [nomeBanco],
    );
    await cliente.query(`DROP DATABASE IF EXISTS "${nomeBanco}"`);
    // Papéis por banco da auditoria (CIT-58) são do cluster: saem junto com o banco.
    for (const sufixo of ['_aplicacao', '_retencao']) {
      const papel = await cliente.query('SELECT quote_ident($1) AS nome', [nomeBanco + sufixo]);
      await cliente.query(`DROP ROLE IF EXISTS ${papel.rows[0].nome}`);
    }
  } finally {
    await cliente.end();
  }
}

/**
 * Roda as migrações do `node-pg-migrate` programaticamente contra `url`.
 * Assinatura conferida em `node_modules/node-pg-migrate/dist/bundle/index.js`
 * (v9.0.0, `export { ..., runner }`, named export): `databaseUrl`, `dir`,
 * `direction`, `count`, `migrationsTable`, `checkOrder`, `log` (função) são
 * opções válidas.
 */
export async function aplicarMigracoes(url, direcao = 'up', quantidade = Infinity) {
  // `fileURLToPath` (não `new URL(...).pathname`) para funcionar também no
  // Windows, onde `pathname` de uma `file:` URL traz uma barra inicial
  // espúria antes da letra da unidade (ex.: "/C:/...").
  const diretorioMigracoes = fileURLToPath(new URL('../migrations', import.meta.url));

  return runner({
    databaseUrl: url,
    dir: diretorioMigracoes,
    direction: direcao,
    count: quantidade,
    migrationsTable: 'pgmigrations',
    checkOrder: false,
    log: () => {},
  });
}

/**
 * Stream de destino para o logger `pino` do app de teste. Acumula as linhas
 * (NDJSON) e expõe `linhas()` já convertidas em objetos, para asserções sobre
 * `reqId`, nível e máscara de campos sensíveis (CA8), e `texto()` com o
 * NDJSON bruto, para asserções de ausência de valores sensíveis e para
 * conferir duplicidade de chave numa linha específica (CIT-55, CA1/CA2/CA3).
 */
export function criarCapturaDeLog() {
  const pedacosBrutos = [];

  const stream = new Writable({
    write(pedaco, _codificacao, callback) {
      pedacosBrutos.push(pedaco.toString('utf8'));
      callback();
    },
  });

  return {
    stream,
    linhas() {
      return pedacosBrutos
        .join('')
        .split('\n')
        .map((linha) => linha.trim())
        .filter(Boolean)
        .map((linha) => JSON.parse(linha));
    },
    texto() {
      return pedacosBrutos.join('');
    },
  };
}

export function criarConfigTeste(sobrescritas = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    databaseUrl: urlAdminTeste(),
    corsOrigens: ['http://127.0.0.1:4200'],
    logLevel: 'info',
    nodeEnv: 'test',
    ...sobrescritas,
  };
}

// Limitador que nunca limita (CIT-233): padrão de `pedidos.limitador` em `construirAppTeste`.
export const limitadorPermissivo = {
  pronto: () => true,
  consumir: async () => ({ excedida: null, contagens: [] }),
};

/**
 * Monta um app de teste completo.
 *
 * Opções:
 * - `comBanco` (padrão `true`): cria um banco temporário, aplica as
 *   migrações e cria um `pg.Pool` real apontando para ele.
 * - `pool`: substitui o pool acima (ou o que `construirApp` criaria a partir
 *   de `config.databaseUrl`) por um objeto fornecido pelo teste (mock).
 * - `sobrescritasConfig`: mescladas por cima da config padrão de teste
 *   (ex.: `databaseUrl` apontando para uma porta inacessível, no CA2).
 * - `asaas` e `pedidos` (CIT-61): adaptador do Asaas injetado e opções do serviço
 *   de pedidos (`agora`, `versaoTabela`, `prazoPedidoMs`, `prazoCriandoMs`),
 *   repassados a `construirApp`.
 *   `pedidos.limitador` (CIT-233) ausente, `null` ou `undefined` vira o
 *   `limitadorPermissivo`; para testar a rota sem limitador (503), usar
 *   `construirApp` direto.
 * - `painel` (CIT-70): `{ sessoes, limitador, trava, agora, hash, auditoria }`, repassado a `construirApp`.
 * - `dominios` (CIT-90): `{ limitador, rdap, cache }`, repassado a `construirApp`.
 *
 * Devolve `{ app, pool, captura, fechar }`; `fechar()` encerra o app, o pool
 * (quando criado aqui) e remove o banco temporário (quando criado aqui).
 */
export async function construirAppTeste(opcoes = {}) {
  const { comBanco = true, sobrescritasConfig = {}, pool: poolFornecido, filas, asaas, pedidos, painel, dominios } = opcoes;

  let nomeBanco;
  let url;
  let pool = poolFornecido;

  if (comBanco) {
    ({ nomeBanco, url } = await criarBancoTemporario());
    await aplicarMigracoes(url);
    pool = poolFornecido ?? new Pool({ connectionString: url, max: 5 });
  }

  const captura = criarCapturaDeLog();
  const config = criarConfigTeste({
    ...(url ? { databaseUrl: url } : {}),
    ...sobrescritasConfig,
  });

  // CIT-233: limitador permissivo só em `pedidos.limitador` (painel e domínios inalterados) quando
  // o chamador não passa um; as specs de limite usam o real.
  const pedidosComLimitador = { ...pedidos, limitador: pedidos?.limitador ?? limitadorPermissivo };
  const app = construirApp(config, {
    pool, logStream: captura.stream, filas, asaas, pedidos: pedidosComLimitador, painel, dominios,
  });

  return {
    app,
    pool,
    captura,
    async fechar() {
      await app.close();
      if (pool && !poolFornecido && typeof pool.end === 'function') {
        await pool.end();
      }
      if (nomeBanco) {
        await removerBancoTemporario(nomeBanco);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Fila (CIT-56): Redis de teste no loopback, prefixo único por chamada.
// ---------------------------------------------------------------------------

export const URL_REDIS_TESTE_PADRAO = 'redis://127.0.0.1:56379';

let contadorFilas = 0;

export function urlRedisTeste() {
  return process.env.REDIS_URL_TESTE ?? URL_REDIS_TESTE_PADRAO;
}

/**
 * Cria as filas `jobs` e `alertas` com prefixo único (`teste-<pid>-<n>`) sobre
 * uma conexão de worker com o Redis de teste, e um logger `pino` (mesma máscara
 * do app, `criarLogger`) que escreve numa `criarCapturaDeLog()`.
 *
 * Opções (padrões de teste do plano): `tentativas` 3, `backoffMs` 300,
 * `alertaTentativas` 3, `alertaBackoffMs` 20, `logLevel` 'info'.
 *
 * Devolve `{ prefixo, conexao, filas, captura, log, criarWorkers, acompanhar, fechar }`:
 * - `criarWorkers(opcoes)`: chama `criarWorkers` de `src/fila/worker.js` com
 *   `conexao`, `filas`, `prefixo` e `log` já preenchidos (sobrescrevíveis);
 *   `enviarAlerta` padrão = Telegram sem token (só loga `alerta sem telegram`).
 *   Os workers criados são fechados pelo `fechar()`.
 * - `acompanhar(objeto)`: registra outro objeto com `close()` (ex.: `Worker`
 *   criado à mão) para ser fechado antes do `obliterate`.
 * - `fechar()`: fecha workers → `obliterate({ force: true })` das filas → fecha
 *   as filas → confere por `SCAN` as chaves `<prefixo>:*` que sobraram → fecha a
 *   conexão. Chaves com `PTTL > 0` (expiram sozinhas) são aceitas e apagadas;
 *   chave sem TTL (`PTTL -1`) é apagada e faz o `fechar()` lançar (CA7).
 *   Conferido no BullMQ 6.3.11: após o `obliterate` não sobra chave no prefixo.
 *
 * Filas sobre conexão inacessível (CA8, porta 1) não usam este auxiliar.
 */
export function criarFilasTeste(opcoes = {}) {
  const {
    tentativas = 3,
    backoffMs = 300,
    alertaTentativas = 3,
    alertaBackoffMs = 20,
    logLevel = 'info',
  } = opcoes;

  const prefixo = `teste-${process.pid}-${contadorFilas++}`;
  const conexao = criarConexaoWorker(urlRedisTeste());
  const captura = criarCapturaDeLog();
  const log = criarLogger({ level: logLevel, stream: captura.stream });
  const filas = criarFilas({ conexao, prefixo, tentativas, backoffMs, alertaTentativas, alertaBackoffMs, log });
  const acompanhados = [];

  return {
    prefixo,
    conexao,
    filas,
    captura,
    log,
    criarWorkers(opcoesWorkers = {}) {
      const workers = criarWorkers({
        conexao,
        filas,
        prefixo,
        log,
        enviarAlerta: criarEnvioTelegram({ log }),
        ...opcoesWorkers,
      });
      acompanhados.push(workers);
      return workers;
    },
    acompanhar(objeto) {
      acompanhados.push(objeto);
      return objeto;
    },
    async fechar() {
      try {
        for (const objeto of acompanhados.reverse()) {
          await objeto.close();
        }
        await filas.jobs.obliterate({ force: true });
        await filas.alertas.obliterate({ force: true });
        await filas.close();

        const permanentes = [];
        let cursor = '0';
        do {
          const [proximo, chaves] = await conexao.scan(cursor, 'MATCH', `${prefixo}:*`, 'COUNT', 1000);
          cursor = proximo;
          for (const chave of chaves) {
            if ((await conexao.pttl(chave)) === -1) permanentes.push(chave);
            await conexao.del(chave);
          }
        } while (cursor !== '0');

        if (permanentes.length > 0) {
          throw new Error(`chaves sem TTL no prefixo ${prefixo}: ${permanentes.join(', ')}`);
        }
      } finally {
        await conexao.quit().catch(() => conexao.disconnect());
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Painel (CIT-70): conta com senha semeada e sessões no Redis de teste.
// ---------------------------------------------------------------------------

let contadorContas = 0;
let contadorSessoes = 0;

/**
 * Semeia `cliente` + `conta_titular` (superusuário) com o hash Argon2id da `senha`
 * (sem senha → `senha_hash` nulo). Devolve `{ clienteId, contaId, senhaHash }`.
 */
export async function semearContaPainel(pool, { email, senha, estado = 'ativa' }) {
  const n = contadorContas++;
  const senhaHash = senha === undefined ? null : await gerarHashSenha(senha);
  const cliente = await pool.query(
    `INSERT INTO cliente (tipo_pessoa, documento, nome, email, telefone)
     VALUES ('fisica', $1, 'Titular Ficticio', $2, '11999990000') RETURNING id`,
    [String(30000000000 + n), email],
  );
  const conta = await pool.query(
    `INSERT INTO conta_titular (cliente_id, email, estado, senha_hash, senha_definida_em)
     VALUES ($1, lower(btrim($2)), $3, $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END) RETURNING id`,
    [cliente.rows[0].id, email, estado, senhaHash],
  );
  return { clienteId: cliente.rows[0].id, contaId: conta.rows[0].id, senhaHash };
}

/**
 * Resumo do painel (CIT-73): semeia um `pedido` do cliente (superusuário), com `itens`
 * (jsonb, gravado como veio: aceita item fora do formato), `dominios` (`[{ nome, tipo =
 * 'novo', papel = 'extra', registroExpiraEm }]`) e `assinaturas` (`[{ tipo, asaasId,
 * estado = 'ativa', url, clienteId, ciclo }]`; `clienteId` padrão o do pedido; `ciclo`
 * padrão `anual` em `dominios` e `mensal` em `contas`; CIT-86). `criadoEm` fixa a
 * ordem entre pedidos. Assinatura em `cancelamento_solicitado` (CIT-88) aponta para a
 * solicitação aberta da conta do seu cliente (criada com protocolo de teste se não houver) e
 * grava `encerra_em` (`encerraEm`, padrão hoje + 30); cliente sem conta → erro. CIT-83: `ciclo` do pedido
 * (padrão `mensal`; também o padrão da assinatura `contas`) e `valorCentavos` por assinatura (padrão 3200).
 * Devolve `{ pedidoId, assinaturaIds }` (`assinaturaIds` por tipo).
 */
export async function semearPedidoPainel(admin, {
  clienteId, estado = 'ativo', itens = { itens: [], avulsos: [] }, dominios = [], assinaturas = [], faturaRetida = false,
  criadoEm = null, ciclo: cicloPedido = 'mensal',
}) {
  const { rows: [pedido] } = await admin.query(
    `INSERT INTO pedido (cliente_id, chave_idempotencia, corpo_hash, estado, criando_desde, ciclo, itens, total_centavos,
                         versao_tabela_precos, contato_nome, contato_email, contato_telefone, aceite_em, versao_termos,
                         versao_privacidade, ip_aceite, fatura_retida, criado_em)
     VALUES ($1, gen_random_uuid(), repeat('a', 64), $2, CASE WHEN $2 = 'criando' THEN now() END, $6, $3::jsonb, 4990,
             '2026-01-01.1', 'Titular Ficticio', 'titular@exemplo.com.br', '11999990000', now(), '0.1', 'p1', '127.0.0.1',
             $4, COALESCE($5::timestamptz, now()))
     RETURNING id`,
    [clienteId, estado, JSON.stringify(itens), faturaRetida, criadoEm, cicloPedido],
  );
  for (const { nome, tipo = 'novo', papel = 'extra', registroExpiraEm = null } of dominios) {
    await admin.query(
      'INSERT INTO pedido_dominio (pedido_id, nome, tipo, papel, registro_expira_em) VALUES ($1, $2, $3, $4, $5::date)',
      [pedido.id, nome, tipo, papel, registroExpiraEm],
    );
  }
  const assinaturaIds = {};
  for (const {
    tipo, asaasId, estado: estadoAssinatura = 'ativa', url = null, clienteId: dono = clienteId,
    ciclo = tipo === 'dominios' ? 'anual' : cicloPedido, encerraEm = null, valorCentavos = 3200,
  } of assinaturas) {
    const solicitacaoId = estadoAssinatura === 'cancelamento_solicitado' ? await solicitacaoAbertaDe(admin, dono) : null;
    const { rows: [assinatura] } = await admin.query(
      `INSERT INTO assinatura (pedido_id, cliente_id, tipo, ciclo, valor_centavos, estado, asaas_assinatura_id, url_primeira_fatura,
                               solicitacao_cancelamento_id, encerra_em)
       VALUES ($1, $2, $3, $4, $10, $5, $6, $7, $8,
               CASE WHEN $8::uuid IS NULL THEN NULL ELSE COALESCE($9::date, current_date + 30) END)
       RETURNING id`,
      [pedido.id, dono, tipo, ciclo, estadoAssinatura, asaasId, url, solicitacaoId, encerraEm, valorCentavos],
    );
    assinaturaIds[tipo] = assinatura.id;
  }
  return { pedidoId: pedido.id, assinaturaIds };
}

let contadorProtocolos = 0;

// Solicitação de cancelamento aberta da conta do cliente (CIT-88): reaproveitada ou criada
// com protocolo de teste (`CAN-20260101-TESTE<nnn>`, só dígitos e letras do Crockford).
async function solicitacaoAbertaDe(admin, clienteId) {
  const { rows: [conta] } = await admin.query('SELECT id FROM conta_titular WHERE cliente_id = $1', [clienteId]);
  if (!conta) throw new Error('semearPedidoPainel: cancelamento_solicitado exige conta_titular do cliente');
  const { rows: [aberta] } = await admin.query(
    "SELECT id FROM solicitacao_cancelamento WHERE conta_titular_id = $1 AND estado = 'aberta'", [conta.id],
  );
  if (aberta) return aberta.id;
  const sufixo = `TESTE${String(contadorProtocolos++ % 1000).padStart(3, '0')}`;
  const { rows: [nova] } = await admin.query(
    `INSERT INTO solicitacao_cancelamento (conta_titular_id, cliente_id, protocolo, motivo, encerra_em)
     VALUES ($1, $2, $3, 'preco', current_date + 30) RETURNING id`,
    [conta.id, clienteId, `CAN-20260101-${sufixo}`],
  );
  return nova.id;
}

// Segredo fixo do HMAC do limitador nos testes (CIT-78; fictício).
export const SEGREDO_LIMITE_TESTE = Buffer.alloc(32, 7);

async function apagarPorPadrao(redis, padrao) {
  let cursor = '0';
  do {
    const [proximo, chaves] = await redis.scan(cursor, 'MATCH', padrao, 'COUNT', 1000);
    cursor = proximo;
    if (chaves.length > 0) await redis.del(...chaves);
  } while (cursor !== '0');
}

/**
 * Sessões, limitador de tentativas (CIT-78, segredo `SEGREDO_LIMITE_TESTE`) e trava dos dados
 * cadastrais (CIT-87) sobre o Redis de teste com prefixo único (`teste-sessao-<pid>-<n>`),
 * relógio e gancho opcionais. `limparLimites()` apaga as chaves `<prefixo>:limite:*` (todo
 * `inject` sai de 127.0.0.1: os contadores por IP acumulam entre os casos) e `limparTravas()`,
 * as `<prefixo>:trava:*`. `fechar()` apaga as chaves do prefixo e fecha a conexão.
 */
export function criarSessoesTeste({ agora, antesDeRenovar, url = urlRedisTeste() } = {}) {
  const prefixo = `teste-sessao-${process.pid}-${contadorSessoes++}`;
  const redis = criarConexaoProdutor(url);
  redis.on('error', () => {});
  const sessoes = criarSessoes({ redis, prefixo, agora, antesDeRenovar });
  const limitador = criarLimitador({ redis, prefixo, segredo: SEGREDO_LIMITE_TESTE });
  const trava = criarTrava({ redis, prefixo });
  return {
    prefixo,
    redis,
    sessoes,
    limitador,
    trava,
    async pronta() {
      if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
    },
    async limparLimites() {
      await apagarPorPadrao(redis, `${prefixo}:limite:*`);
    },
    async limparTravas() {
      await apagarPorPadrao(redis, `${prefixo}:trava:*`);
    },
    async fechar() {
      try {
        if (redis.status === 'ready') await apagarPorPadrao(redis, `${prefixo}:*`);
      } finally {
        redis.disconnect();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Senha por link (CIT-71): solicitações e eventos semeados direto (superusuário).
// ---------------------------------------------------------------------------

/**
 * Semeia uma solicitação de senha com `criada_em` recuado `recuoMs` e `expira_em =
 * criada_em + prazoMs` (recuados juntos, pelo CHECK `expira_em > criada_em`). `token`
 * (cru) grava o SHA-256 dele; `usada` grava `usada_em`; `enviadaRecuoMs` (CIT-72) grava
 * `enviada_em = now() - enviadaRecuoMs`. Devolve o id.
 */
export async function semearSolicitacao(admin, {
  contaId, tipo = 'redefinicao', recuoMs = 0, prazoMs = 3600000, token = null, usada = false, enviadaRecuoMs = null,
}) {
  const tokenHash = token === null ? null : createHash('sha256').update(token, 'utf8').digest('hex');
  const resultado = await admin.query(
    `INSERT INTO solicitacao_senha (conta_titular_id, tipo, token_hash, criada_em, expira_em, usada_em, enviada_em)
     VALUES ($1, $2, $3, now() - make_interval(secs => $4::double precision / 1000),
             now() - make_interval(secs => $4::double precision / 1000) + make_interval(secs => $5::double precision / 1000),
             CASE WHEN $6::boolean THEN now() END,
             now() - make_interval(secs => $7::double precision / 1000))
     RETURNING id`,
    [contaId, tipo, tokenHash, recuoMs, prazoMs, usada, enviadaRecuoMs],
  );
  return resultado.rows[0].id;
}

/**
 * Semeia uma linha de `email_envio` de link de senha (CIT-72) para a solicitação, com
 * `criado_em` (e `enviado_em`, se `enviado`) recuados `recuoMs`; `alertado` grava
 * `alertado_parado_em`. Devolve o id.
 */
export async function semearEnvio(admin, {
  solicitacaoId, modelo = 'senha_redefinicao', estado = 'enviado', recuoMs = 0, alertado = false,
}) {
  const resultado = await admin.query(
    `INSERT INTO email_envio (chave_idempotencia, modelo, versao_modelo, refs, estado, criado_em, enviado_em,
                              alertado_parado_em)
     VALUES ($1, $2, 1, $3::jsonb, $4, now() - make_interval(secs => $5::double precision / 1000),
             CASE WHEN $4 = 'enviado' THEN now() - make_interval(secs => $5::double precision / 1000) END,
             CASE WHEN $6::boolean THEN now() END)
     RETURNING id`,
    [`semeado-${randomUUID()}`, modelo, JSON.stringify({ solicitacaoId }), estado, recuoMs, alertado],
  );
  return resultado.rows[0].id;
}

// RFC 2047 (`=?UTF-8?Q?...?=` e `=?UTF-8?B?...?=`), com as palavras vizinhas unidas.
function decodificarCabecalho(valor) {
  return valor
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_, _charset, codificacao, texto) => (
      codificacao.toUpperCase() === 'B'
        ? Buffer.from(texto, 'base64').toString('utf8')
        : Buffer.from(texto.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (__, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8')
    ));
}

function decodificarCorpo(corpo, codificacao) {
  if (/base64/i.test(codificacao)) return Buffer.from(corpo.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (!/quoted-printable/i.test(codificacao)) return corpo;
  const semQuebraMole = corpo.replace(/=\r?\n/g, '');
  return Buffer.from(
    semQuebraMole.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1',
  ).toString('utf8');
}

/**
 * DATA bruto do stub SMTP (CIT-72) decodificado: cabeçalhos desdobrados, `assunto` com RFC
 * 2047 decodificado e as partes `texto` e `html` (quoted-printable ou base64) em UTF-8.
 */
export function decodificarQp(data) {
  const [cabecalhoBruto, ...resto] = data.split(/\r?\n\r?\n/);
  const cabecalhos = cabecalhoBruto.replace(/\r?\n[ \t]+/g, ' ');
  const corpo = resto.join('\r\n\r\n');
  const assunto = decodificarCabecalho(/^Subject: (.*)$/mi.exec(cabecalhos)?.[1] ?? '');
  const fronteira = /boundary="?([^";\r\n]+)"?/i.exec(cabecalhos)?.[1];
  const partes = fronteira
    ? corpo.split(`--${fronteira}`).slice(1, -1).map((parte) => parte.replace(/^\r?\n/, ''))
    : [`${cabecalhoBruto}\r\n\r\n${corpo}`];
  const lidas = partes.map((parte) => {
    const [cabecalho, ...corpoDaParte] = parte.split(/\r?\n\r?\n/);
    const desdobrado = cabecalho.replace(/\r?\n[ \t]+/g, ' ');
    return {
      tipo: /^Content-Type: ([^;\r\n]+)/mi.exec(desdobrado)?.[1]?.trim().toLowerCase(),
      conteudo: decodificarCorpo(corpoDaParte.join('\r\n\r\n'), /^Content-Transfer-Encoding: (.*)$/mi.exec(desdobrado)?.[1] ?? ''),
    };
  });
  return {
    cabecalhos,
    assunto,
    texto: lidas.find((p) => p.tipo === 'text/plain')?.conteudo ?? '',
    html: lidas.find((p) => p.tipo === 'text/html')?.conteudo ?? '',
  };
}

/** Evento `conta_titular_criada` como o webhook o grava. Devolve o id. */
export async function gravarContaTitularCriada(admin, contaId, { payload = { contaId, clienteId: null } } = {}) {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO evento (id, nome, versao, agregado_tipo, agregado_id, chave_idempotencia, payload, request_id)
     VALUES ($1, 'conta_titular_criada', 1, 'conta_titular', $2, $3, $4::jsonb, 'req-ficticio-cit71')`,
    [id, contaId, `conta_titular_criada-${contaId}-${id}`, JSON.stringify(payload)],
  );
  return id;
}
