// Fixtures comuns dos testes do adaptador da Skymail (CIT-67): marcadores fictícios de
// segredo, relógio falso, pool falso e fábricas do adaptador e do transporte contra o stub.
import { carregarConfigWorker } from '../src/config.js';
import { criarAdaptadorSkymail } from '../src/skymail/index.js';
import { criarClienteSkymail } from '../src/skymail/cliente.js';
import { criarLogger } from '../src/log.js';

export const USUARIO = 'USUARIO-MARCADOR';
export const SENHA = 'SENHA-MARCADOR';
export const CHAVE_TEXTO = 'CHAVE-MARCADOR-32-bytes-de-teste!';
export const CHAVE_BASE64 = Buffer.from(CHAVE_TEXTO).toString('base64');
export const SEGREDO_LOG_BYTES = Buffer.from('SEGREDO-DO-LOG-MARCADOR-32bytes!!');
export const SEGREDO_LOG = SEGREDO_LOG_BYTES.toString('base64url');
export const JTI_1 = 'JTI-MARCADOR-0001';
export const DOMINIO = 'exemplo.com.br';
export const ENDERECO = `caixa-marcador@${DOMINIO}`;
export const SENHA_CAIXA = 'SENHA-CAIXA-MARCADOR';
export const CLIENT_ID = 'cliente-1';
export const ACCOUNTTYPE = '55';
// Provisionamento (CIT-68): `clientId` da revenda e `accounttype` (id do produto) de cada cota.
export const CLIENT_ID_REVENDA = '9001';
export const ACCOUNTTYPES = Object.freeze({ '5gb': '101', '25gb': '102', '50gb': '103' });

export const AMBIENTE_BASE_WORKER = {
  REDIS_URL: 'redis://127.0.0.1:56379',
  DATABASE_URL: 'postgres://postgres:SENHA-FICTICIA@127.0.0.1:55433/postgres',
  NODE_ENV: 'development',
};

export function ambienteSkymail(baseUrl, extras = {}) {
  return {
    ...AMBIENTE_BASE_WORKER,
    CITMAIL_SERVICO_EMAIL_HABILITADO: 'true',
    CITMAIL_SERVICO_EMAIL_BASE_URL: baseUrl,
    CITMAIL_ADMIN_USERNAME: USUARIO,
    CITMAIL_ADMIN_PASSWORD: SENHA,
    CITMAIL_PRIVATE_KEY: CHAVE_BASE64,
    CITMAIL_SERVICO_EMAIL_LOG_SEGREDO: SEGREDO_LOG,
    // Provisionamento (CIT-68): obrigatórias com a flag ligada.
    CITMAIL_SERVICO_EMAIL_CLIENT_ID: CLIENT_ID_REVENDA,
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_5GB: ACCOUNTTYPES['5gb'],
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_25GB: ACCOUNTTYPES['25gb'],
    CITMAIL_SERVICO_EMAIL_ACCOUNTTYPE_50GB: ACCOUNTTYPES['50gb'],
    ...extras,
  };
}

// Relógio e `dormir` falsos: `dormir` só adianta o relógio e anota a espera (ms).
export function criarRelogioFalso(inicio = 1_800_000_000_000) {
  let agora = inicio;
  const dormidos = [];
  return {
    relogio: () => agora,
    dormir: async (ms) => {
      dormidos.push(ms);
      agora += ms;
    },
    dormidos,
  };
}

// Pool que só anota as consultas (o teste de log no banco usa o PostgreSQL de verdade).
export function criarPoolFalso({ falhar = false } = {}) {
  const consultas = [];
  return {
    consultas,
    async query(texto, parametros) {
      consultas.push({ texto, parametros });
      if (falhar) throw new Error('banco indisponível (teste)');
      return { rows: [], rowCount: 1 };
    },
    on() {},
  };
}

// Folga para o CI: com 200 ms, a primeira conexão de uma máquina carregada estourava o prazo (CIT-457).
const TIMEOUT_TESTE_MS = 1000;

export function criarAdaptadorDeTeste(stub, { pool = criarPoolFalso(), relogioFalso = criarRelogioFalso(), config = {}, extras = {} } = {}) {
  const base = carregarConfigWorker(ambienteSkymail(stub.baseUrl));
  const adaptador = criarAdaptadorSkymail(
    { ...base, skymailTimeoutMs: TIMEOUT_TESTE_MS, skymailIntervaloMs: 0, ...config },
    { pool, relogio: relogioFalso.relogio, dormir: relogioFalso.dormir, ...extras },
  );
  return { adaptador, pool, relogioFalso };
}

export function criarTransporteDeTeste(stub, { relogioFalso = criarRelogioFalso(), baseUrl, intervaloMs = 0, registrar, timeoutMs = TIMEOUT_TESTE_MS } = {}) {
  const registros = [];
  const cliente = criarClienteSkymail({
    baseUrl: baseUrl ?? stub.baseUrl,
    usuario: USUARIO,
    senha: SENHA,
    chavePrivada: CHAVE_BASE64,
    timeoutMs,
    intervaloMs,
    relogio: relogioFalso.relogio,
    dormir: relogioFalso.dormir,
    registrar: registrar ?? (async (registro) => { registros.push(registro); }),
  });
  return { cliente, registros, relogioFalso };
}

export function contexto(correlacaoId = 'req-teste', log = criarLogger({ level: 'silent' })) {
  return { correlacaoId, log };
}

export async function erroDe(promessa) {
  try {
    await promessa;
  } catch (erro) {
    return erro;
  }
  throw new Error('a chamada deveria rejeitar');
}
