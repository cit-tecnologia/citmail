// CIT-78: limite de tentativas no login e nas rotas de senha (CA1-CA7), com o limitador no
// Redis de teste (prefixo único) e o papel da aplicação no banco. Todo `inject` usa um
// `remoteAddress` de documentação (203.0.113.0/24, 198.51.100.0/24, 2001:db8::/32). O
// `verificar` espião só roda o Argon2 nas senhas certas (as erradas não conferem nunca):
// conta as chamadas sem custar 19 MiB por tentativa. Só dados fictícios.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { registrarAuditoria } from '../src/auditoria/servico.js'
import {
  criarLimitador, JANELA_MS, LIMITES, normalizarEmail, normalizarIp, segundosDeEspera
} from '../src/limite/limitador.js'
import { gerarHashSenha, verificarSenha } from '../src/painel/senha.js'
import { emitirToken } from '../src/senhas/servico.js'
import {
  construirAppTeste, criarFilasTeste, criarSessoesTeste, SEGREDO_LIMITE_TESTE, semearContaPainel, semearSolicitacao
} from './auxiliares.js'
import { criarBancoWebhook } from './webhook-fixtures.js'

const ORIGEM_PAINEL = 'http://localhost:4200'
const configPainel = { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL] }
const EMAIL = 'titular@exemplo.com.br'
const NINGUEM = 'ninguem@exemplo.com.br'
const SENHA = 'Senha-de-teste-123'
const SENHA_NOVA = 'Senha-nova-de-teste-456'
const COOKIE = /^__Host-citmail_sessao=([A-Za-z0-9_-]{43}); /
const TRUNCAR = 'TRUNCATE solicitacao_senha, conta_titular, evento_processado, evento, cliente CASCADE'
const CORPO_401 = '{"erro":"credenciais_invalidas"}'
const CORPO_503 = '{"erro":"sessao_indisponivel"}'

const estado = {
  verificacoes: 0, consultas: 0, falharConsulta: false, falharAuditoria: false, falharLimpar: false,
  falharSessao: false, segurarBloqueio: null
}
// Gravações da auditoria em curso: o `conta_bloqueada` sai sem `await` na rota (o 401 não espera).
const auditoriasPendentes = new Set()
async function assentarAuditoria() {
  while (auditoriasPendentes.size > 0) await Promise.allSettled([...auditoriasPendentes])
}
let banco
let sessoesTeste
let filasTeste
let teste

// Pool espião: conta `query` e `connect`, e lança com `falharConsulta`.
function poolEspiao(alvo) {
  return new Proxy(alvo, {
    get(original, nome) {
      if (nome === 'query') {
        return async (...args) => {
          estado.consultas++
          if (estado.falharConsulta) throw Object.assign(new Error('banco fora'), { code: 'FALHA_INJETADA' })
          return original.query(...args)
        }
      }
      if (nome === 'connect') {
        return (...args) => {
          estado.consultas++
          return original.connect(...args)
        }
      }
      const valor = Reflect.get(original, nome)
      return typeof valor === 'function' ? valor.bind(original) : valor
    }
  })
}

const hashEspiao = {
  async verificar(hash, senha) {
    estado.verificacoes++
    return senha === SENHA || senha === SENHA_NOVA ? verificarSenha(hash, senha) : false
  },
  gerar: gerarHashSenha
}

before(async () => {
  banco = await criarBancoWebhook()
  sessoesTeste = criarSessoesTeste()
  await sessoesTeste.pronta()
  filasTeste = criarFilasTeste()
  const limitador = {
    ...sessoesTeste.limitador,
    async limpar(...args) {
      if (estado.falharLimpar) throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' })
      return sessoesTeste.limitador.limpar(...args)
    }
  }
  const sessoes = {
    ...sessoesTeste.sessoes,
    async criar(dados) {
      if (estado.falharSessao) throw Object.assign(new Error('falha injetada'), { code: 'FALHA_INJETADA' })
      return sessoesTeste.sessoes.criar(dados)
    }
  }
  teste = await construirAppTeste({
    comBanco: false,
    pool: poolEspiao(banco.app),
    sobrescritasConfig: configPainel,
    painel: {
      sessoes,
      limitador,
      trava: sessoesTeste.trava,
      filas: filasTeste.filas,
      hash: hashEspiao,
      auditoria(dados) {
        const gravar = (async () => {
          if (dados.acao === 'conta_bloqueada' && estado.segurarBloqueio) await estado.segurarBloqueio
          if (estado.falharAuditoria) throw new Error('auditoria fora')
          return registrarAuditoria(banco.app, dados)
        })()
        auditoriasPendentes.add(gravar)
        gravar.finally(() => auditoriasPendentes.delete(gravar)).catch(() => {})
        return gravar
      }
    }
  })
})

after(async () => {
  await teste?.fechar()
  await filasTeste?.fechar()
  await sessoesTeste?.fechar()
  await banco?.fechar()
})

beforeEach(async () => {
  await banco.admin.query(TRUNCAR)
  await sessoesTeste.limparLimites()
  Object.assign(estado, {
    verificacoes: 0, consultas: 0, falharConsulta: false, falharAuditoria: false, falharLimpar: false,
    falharSessao: false, segurarBloqueio: null
  })
})

// --------------------------------------------------------------------------- auxiliares

function post(url, payload, ip, headers = {}) {
  return teste.app.inject({
    method: 'POST', url, remoteAddress: ip, headers: { origin: ORIGEM_PAINEL, ...headers }, payload
  })
}
const login = (email, senha, ip, headers) => post('/api/painel/login', { email, senha }, ip, headers)
const esqueci = (email, ip) => post('/api/painel/senha/esqueci', { email }, ip)
const validar = (token, ip) => post('/api/painel/senha/validar', { token }, ip)
const definir = (token, senha, ip) => post('/api/painel/senha/definir', { token, senha }, ip)
const tokenAleatorio = () => randomBytes(32).toString('base64url')

const hmac = (tipo, valor) => createHmac('sha256', SEGREDO_LIMITE_TESTE).update(`${tipo}:${valor}`, 'utf8').digest('hex')
const chaveEmail = (rota, email) => `${sessoesTeste.prefixo}:limite:${rota}:email:${hmac('email', email)}`
const chaveIp = (rota, ip) => `${sessoesTeste.prefixo}:limite:${rota}:ip:${hmac('ip', ip)}`

async function chavesDeLimite() {
  const chaves = []
  let cursor = '0'
  do {
    const [proximo, lote] = await sessoesTeste.redis.scan(cursor, 'MATCH', `${sessoesTeste.prefixo}:limite:*`, 'COUNT', 1000)
    cursor = proximo
    chaves.push(...lote)
  } while (cursor !== '0')
  return chaves
}

function conferir429(resposta, contexto) {
  assert.equal(resposta.statusCode, 429, contexto)
  const espera = Number(resposta.headers['retry-after'])
  assert.ok(Number.isInteger(espera) && espera >= 1 && espera <= 900, `Retry-After ${resposta.headers['retry-after']}`)
  assert.equal(resposta.body, `{"erro":"muitas_tentativas","esperaSegundos":${espera}}`, contexto)
  assert.equal(resposta.headers['cache-control'], 'no-store')
  return espera
}

const contarAcao = async (acao, alvoId) => (await assentarAuditoria(), Number((await banco.admin.query(
  `SELECT count(*) FROM auditoria WHERE acao = $1 ${alvoId ? 'AND alvo_id = $2' : ''}`,
  alvoId ? [acao, alvoId] : [acao]
)).rows[0].count))

async function jobsDoEsqueci() {
  const jobs = await filasTeste.filas.jobs.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed'])
  return jobs.filter((job) => job.name === 'senha_esqueci').length
}

async function novoLink(contaId) {
  return emitirToken(banco.app, await semearSolicitacao(banco.admin, { contaId }))
}

// 5 erradas → 401; 6ª e 7ª → 429. Devolve a sequência `[status, erro]`.
async function travar(email, ip) {
  const sequencia = []
  for (let i = 1; i <= 7; i++) {
    const resposta = await login(email, `errada-${i}`, ip)
    sequencia.push([resposta.statusCode, resposta.json().erro])
    if (i <= 5) assert.equal(resposta.body, CORPO_401, `${email} tentativa ${i}`)
    else conferir429(resposta, `${email} tentativa ${i}`)
  }
  return sequencia
}

// --------------------------------------------------------------------------- CA1

test('CA1: 5 erradas → 401; a 6ª e a 7ª → 429 com Retry-After igual a esperaSegundos, sem Argon2 nem banco; o PTTL não sobe', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const ip = '203.0.113.10'
  for (let i = 1; i <= 5; i++) {
    const resposta = await login(EMAIL, `errada-${i}`, ip)
    assert.equal(resposta.statusCode, 401)
    assert.equal(resposta.body, CORPO_401)
  }
  assert.equal(estado.verificacoes, 5)

  estado.consultas = 0
  conferir429(await login(EMAIL, 'errada-6', ip), '6ª')
  const pttlAntes = await sessoesTeste.redis.pttl(chaveEmail('login', EMAIL))
  await new Promise((resolve) => setTimeout(resolve, 20))
  conferir429(await login(EMAIL, SENHA, ip), '7ª, mesmo com a senha certa')
  const pttlDepois = await sessoesTeste.redis.pttl(chaveEmail('login', EMAIL))
  assert.ok(pttlAntes > 0 && pttlAntes <= JANELA_MS)
  assert.ok(pttlDepois < pttlAntes, `PTTL ${pttlAntes} → ${pttlDepois}: o 429 não prolonga`)
  assert.equal(estado.verificacoes, 5, 'nenhuma verificação no 429')
  assert.equal(estado.consultas, 0, 'nenhuma consulta no 429')
})

test('CA1: inexistente, sem_senha, suspensa e cancelada → a mesma sequência da conta ativa', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  await semearContaPainel(banco.admin, { email: 'semsenha@exemplo.com.br', estado: 'sem_senha' })
  await semearContaPainel(banco.admin, { email: 'suspensa@exemplo.com.br', senha: SENHA, estado: 'suspensa' })
  await semearContaPainel(banco.admin, { email: 'cancelada@exemplo.com.br', senha: SENHA, estado: 'cancelada' })
  const referencia = await travar(EMAIL, '203.0.113.20')
  const emails = [NINGUEM, 'semsenha@exemplo.com.br', 'suspensa@exemplo.com.br', 'cancelada@exemplo.com.br']
  for (const [indice, email] of emails.entries()) {
    assert.deepEqual(await travar(email, `203.0.113.${21 + indice}`), referencia, email)
  }
})

test('CA1: espaços nas pontas e maiúsculas caem na mesma chave; e-mail fora do ASCII → 400 no login e no esqueci, sem chave', { tag: '@CIT-78' }, async () => {
  const ip = '203.0.113.30'
  for (let i = 1; i <= 5; i++) assert.equal((await login(EMAIL, `errada-${i}`, ip)).statusCode, 401)
  conferir429(await login('  Titular@Exemplo.com.br  ', 'errada-6', ip), 'variante do e-mail')
  assert.equal(normalizarEmail('  Titular@Exemplo.com.br  '), EMAIL)

  await sessoesTeste.limparLimites()
  estado.verificacoes = 0
  for (const email of ['titulär@exemplo.com.br', 'a b@exemplo.com.br', '\ttitular@exemplo.com.br']) {
    const noLogin = await login(email, 'errada', ip)
    assert.equal(noLogin.statusCode, 400, email)
    assert.equal(noLogin.json().erro, 'validacao')
    assert.equal((await esqueci(email, ip)).statusCode, 400, email)
  }
  assert.deepEqual(await chavesDeLimite(), [])
  assert.equal(estado.verificacoes, 0)
})

// --------------------------------------------------------------------------- CA2

test('CA2: com o prazo vencido, a senha certa entra (204 com cookie) e a chave do e-mail some', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const ip = '203.0.113.40'
  for (let i = 1; i <= 5; i++) await login(EMAIL, `errada-${i}`, ip)
  conferir429(await login(EMAIL, SENHA, ip), '6ª')
  assert.equal(await sessoesTeste.redis.pexpire(chaveEmail('login', EMAIL), 1), 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const resposta = await login(EMAIL, SENHA, ip)
  assert.equal(resposta.statusCode, 204)
  assert.match(resposta.headers['set-cookie'], COOKIE)
  assert.equal(await sessoesTeste.redis.exists(chaveEmail('login', EMAIL)), 0)
})

test('CA2: o sucesso zera o contador: 4 erradas, 1 certa, 5 erradas (401) e só a 6ª seguinte → 429', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  for (let i = 1; i <= 4; i++) assert.equal((await login(EMAIL, `errada-${i}`, '203.0.113.41')).statusCode, 401)
  assert.equal((await login(EMAIL, SENHA, '203.0.113.41')).statusCode, 204)
  assert.equal(await sessoesTeste.redis.exists(chaveEmail('login', EMAIL)), 0)
  for (let i = 1; i <= 5; i++) assert.equal((await login(EMAIL, `errada-${i}`, '203.0.113.42')).statusCode, 401, `${i}`)
  conferir429(await login(EMAIL, 'errada-6', '203.0.113.42'), '6ª depois do sucesso')
})

// --------------------------------------------------------------------------- CA3

test('CA3: limite por IP com e-mails diferentes: login 20/21, esqueci 10/11, validar 30/31, definir 10/11; outro IP livre', { tag: '@CIT-78' }, async () => {
  const ip = '198.51.100.7'
  const linhasAntes = teste.captura.linhas().length
  const casos = [
    ['login', (n) => login(`ip-${n}@exemplo.com.br`, 'errada', ip), 401],
    ['esqueci', (n) => esqueci(`ip-${n}@exemplo.com.br`, ip), 202],
    ['validar', () => validar(tokenAleatorio(), ip), 410],
    ['definir', () => definir(tokenAleatorio(), SENHA_NOVA, ip), 410]
  ]
  for (const [rota, chamar, statusAte] of casos) {
    const limite = LIMITES[rota].ip
    for (let n = 1; n <= limite; n++) assert.equal((await chamar(n)).statusCode, statusAte, `${rota} ${n}`)
    conferir429(await chamar(limite + 1), `${rota} ${limite + 1}`)
  }
  // O e-mail da 21ª tentativa de login não tem chave: o IP estourou antes.
  assert.equal(await sessoesTeste.redis.exists(chaveEmail('login', 'ip-21@exemplo.com.br')), 0)
  assert.equal(await sessoesTeste.redis.exists(chaveEmail('login', 'ip-20@exemplo.com.br')), 1)
  assert.equal((await login('outro@exemplo.com.br', 'errada', '198.51.100.8')).statusCode, 401)
  assert.equal((await esqueci('outro@exemplo.com.br', '198.51.100.8')).statusCode, 202)
  // Log do 429 por IP: `warn`, sem o IP nem o hash.
  const avisos = teste.captura.linhas().slice(linhasAntes)
    .filter((l) => l.msg === 'limite de tentativas excedido' && l.tipo === 'ip')
  assert.deepEqual(avisos.map((l) => [l.level, l.rota]), [[40, 'login'], [40, 'esqueci'], [40, 'validar'], [40, 'definir']])
})

test('CA3: esqueci por e-mail de IPs diferentes: 5 → 202 com job; o 6º → 202 sem corpo e sem job novo', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const antes = await jobsDoEsqueci()
  for (let i = 1; i <= 5; i++) {
    const resposta = await esqueci(EMAIL, `198.51.100.${10 + i}`)
    assert.equal(resposta.statusCode, 202)
    assert.equal(resposta.body, '')
  }
  assert.equal(await jobsDoEsqueci(), antes + 5)
  const sexto = await esqueci(' TITULAR@exemplo.com.br', '198.51.100.20')
  assert.equal(sexto.statusCode, 202)
  assert.equal(sexto.body, '')
  assert.equal(sexto.headers['retry-after'], undefined)
  assert.equal(await jobsDoEsqueci(), antes + 5, 'zero jobs novos')
  const linha = teste.captura.linhas().find((l) => l.msg === 'esqueci acima do limite')
  assert.equal(linha.level, 30)
  assert.equal(linha.rota, 'esqueci')
  assert.equal(linha.tipo, 'email')
})

test('CA3: X-Forwarded-For de cliente fora do loopback não muda o bucket do IP', { tag: '@CIT-78' }, async () => {
  for (let n = 1; n <= 20; n++) {
    const resposta = await login(`xff-${n}@exemplo.com.br`, 'errada', '203.0.113.5', { 'x-forwarded-for': `198.51.100.${n}` })
    assert.equal(resposta.statusCode, 401, `${n}`)
  }
  conferir429(await login('xff-21@exemplo.com.br', 'errada', '203.0.113.5', { 'x-forwarded-for': '198.51.100.99' }), '21ª')
})

test('CA3: IPv4 mapeado, IPv6 no mesmo /64 e zone id contam juntos; outro /64 conta à parte', { tag: '@CIT-78' }, async () => {
  const grupos = [
    ['::ffff:203.0.113.50', '203.0.113.50'],
    ['2001:db8::1', '2001:db8::2', '2001:0db8:0000:0000::3'],
    ['fe80::1%eth0', 'fe80::2']
  ]
  for (const grupo of grupos) {
    for (let n = 0; n < LIMITES.definir.ip; n++) {
      assert.equal((await definir(tokenAleatorio(), SENHA_NOVA, grupo[n % grupo.length])).statusCode, 410, `${grupo} ${n}`)
    }
    for (const ip of grupo) conferir429(await definir(tokenAleatorio(), SENHA_NOVA, ip), ip)
  }
  assert.equal((await definir(tokenAleatorio(), SENHA_NOVA, '2001:db8:0:1::1')).statusCode, 410)
  assert.equal(await sessoesTeste.redis.exists(chaveIp('definir', '2001:0db8:0000:0000')), 1)
  assert.equal(await sessoesTeste.redis.exists(chaveIp('definir', '2001:0db8:0000:0001')), 1)
})

test('CA3/CA5: concorrência: 10 logins errados na mesma conta → exatamente 5 × 401 e 5 × 429; 21 no mesmo IP → exatamente 1 × 429', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const porConta = await Promise.all(
    Array.from({ length: 10 }, (_, n) => login(EMAIL, `errada-${n}`, `203.0.113.${60 + n}`))
  )
  const contar = (respostas, status) => respostas.filter((r) => r.statusCode === status).length
  assert.equal(contar(porConta, 401), 5)
  assert.equal(contar(porConta, 429), 5)
  assert.equal(estado.verificacoes, 5)

  const porIp = await Promise.all(
    Array.from({ length: 21 }, (_, n) => login(`concorrente-${n}@exemplo.com.br`, 'errada', '198.51.100.70'))
  )
  assert.equal(contar(porIp, 401), 20)
  assert.equal(contar(porIp, 429), 1)
})

// --------------------------------------------------------------------------- CA4

test('CA4: 8 erradas numa conta ativa → 1 conta_bloqueada (autor sistema, alvo a conta) e 5 login_falhou', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const falhasAntes = await contarAcao('login_falhou')
  for (let i = 1; i <= 8; i++) await login(EMAIL, `errada-${i}`, '203.0.113.80')
  await assentarAuditoria()
  const linhas = (await banco.admin.query(
    `SELECT autor_tipo, autor_id, alvo_tipo, alvo_id, resultado, host(ip) AS ip, detalhes
       FROM auditoria WHERE acao = 'conta_bloqueada' AND alvo_id = $1`, [contaId]
  )).rows
  assert.deepEqual(linhas, [{
    autor_tipo: 'sistema',
    autor_id: null,
    alvo_tipo: 'conta',
    alvo_id: contaId,
    resultado: 'sucesso',
    ip: '203.0.113.80',
    detalhes: { motivo: 'tentativas' }
  }])
  assert.equal(await contarAcao('login_falhou') - falhasAntes, 5)
})

test('CA4: sem_senha, suspensa e cancelada também auditam o bloqueio, com as mesmas respostas; inexistente só vai ao log', { tag: '@CIT-78' }, async () => {
  const contas = [
    ['semsenha@exemplo.com.br', 'sem_senha'],
    ['suspensa@exemplo.com.br', 'suspensa'],
    ['cancelada@exemplo.com.br', 'cancelada']
  ]
  for (const [indice, [email, estadoConta]] of contas.entries()) {
    const { contaId } = await semearContaPainel(banco.admin, { email, senha: estadoConta === 'sem_senha' ? undefined : SENHA, estado: estadoConta })
    await travar(email, `203.0.113.${90 + indice}`)
    assert.equal(await contarAcao('conta_bloqueada', contaId), 1, estadoConta)
  }
  const antes = await contarAcao('conta_bloqueada')
  const linhasAntes = teste.captura.linhas().length
  await travar(NINGUEM, '203.0.113.95')
  assert.equal(await contarAcao('conta_bloqueada'), antes)
  const semConta = teste.captura.linhas().slice(linhasAntes).filter((l) => l.msg === 'bloqueio sem conta')
  assert.equal(semConta.length, 1)
  assert.equal(semConta[0].level, 30)
})

test('CA4: nova janela → a 2ª linha só na nova 5ª falha; auditoria que lança não muda os status', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  await travar(EMAIL, '203.0.113.100')
  assert.equal(await contarAcao('conta_bloqueada', contaId), 1)
  await sessoesTeste.redis.del(chaveEmail('login', EMAIL))
  for (let i = 1; i <= 4; i++) await login(EMAIL, `errada-${i}`, '203.0.113.101')
  assert.equal(await contarAcao('conta_bloqueada', contaId), 1)
  await login(EMAIL, 'errada-5', '203.0.113.101')
  assert.equal(await contarAcao('conta_bloqueada', contaId), 2)

  await sessoesTeste.redis.del(chaveEmail('login', EMAIL))
  estado.falharAuditoria = true
  await travar(EMAIL, '203.0.113.102')
  assert.equal(await contarAcao('conta_bloqueada', contaId), 2)
  assert.ok(teste.captura.linhas().some((l) => l.msg === 'falha ao gravar a auditoria do login' && l.level === 50))
})

test('CA4: a gravação do conta_bloqueada não atrasa o 401 da 5ª falha (sem oráculo de tempo)', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  for (let i = 1; i <= 4; i++) await login(EMAIL, `errada-${i}`, '203.0.113.105')
  let liberar
  estado.segurarBloqueio = new Promise((resolve) => { liberar = resolve })
  const quinta = await login(EMAIL, 'errada-5', '203.0.113.105')
  assert.equal(quinta.body, CORPO_401, 'o 401 saiu com a gravação ainda presa')
  assert.equal(auditoriasPendentes.size, 1)
  liberar()
  assert.equal(await contarAcao('conta_bloqueada', contaId), 1)
})

test('CA4: senha certa com falha ao gravar a sessão na 5ª tentativa → o mesmo 401 e 1 conta_bloqueada; a 6ª → 429', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  for (let i = 1; i <= 4; i++) assert.equal((await login(EMAIL, `errada-${i}`, '203.0.113.106')).statusCode, 401)
  estado.falharSessao = true
  const quinta = await login(EMAIL, SENHA, '203.0.113.106')
  assert.equal(quinta.statusCode, 401)
  assert.equal(quinta.body, CORPO_401)
  estado.falharSessao = false
  assert.equal(await contarAcao('conta_bloqueada', contaId), 1)
  conferir429(await login(EMAIL, SENHA, '203.0.113.106'), '6ª')
})

test('CA4: banco falhando na 5ª tentativa → 500 sem conta_bloqueada; a 6ª → 429', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  for (let i = 1; i <= 4; i++) assert.equal((await login(EMAIL, `errada-${i}`, '203.0.113.110')).statusCode, 401)
  estado.falharConsulta = true
  assert.equal((await login(EMAIL, 'errada-5', '203.0.113.110')).statusCode, 500)
  estado.falharConsulta = false
  conferir429(await login(EMAIL, 'errada-6', '203.0.113.110'), '6ª')
  assert.equal(await contarAcao('conta_bloqueada', contaId), 0)
})

test('CA4: nenhum log traz o e-mail, o hex do HMAC nem o segredo; as linhas do limitador não trazem o IP', { tag: '@CIT-78' }, async () => {
  await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  const ip = '203.0.113.120'
  await travar(EMAIL, ip)
  for (let n = 1; n <= LIMITES.esqueci.ip + 1; n++) await esqueci(EMAIL, ip)
  const texto = teste.captura.texto()
  for (const proibido of [
    EMAIL, hmac('email', EMAIL), hmac('ip', ip), SEGREDO_LIMITE_TESTE.toString('hex'),
    SEGREDO_LIMITE_TESTE.toString('base64url'), SEGREDO_LIMITE_TESTE.toString('base64')
  ]) {
    assert.ok(!texto.includes(proibido), `log com ${proibido}`)
  }
  const mensagens = ['limite de tentativas excedido', 'esqueci acima do limite', 'bloqueio sem conta']
  const doLimitador = teste.captura.linhas().filter((l) => mensagens.includes(l.msg))
  assert.ok(doLimitador.length > 0)
  for (const linha of doLimitador) {
    const { req: _req, ...resto } = linha
    assert.ok(!JSON.stringify(resto).includes(ip), linha.msg)
  }
})

// --------------------------------------------------------------------------- CA5

test('CA5: limitador direto: 1..N passam, N+1 devolve { indice, contagem, pttl }; PTTL em (0, 900000]', { tag: '@CIT-78' }, async () => {
  const limitador = criarLimitador({ redis: sessoesTeste.redis, prefixo: `${sessoesTeste.prefixo}:unidade`, segredo: SEGREDO_LIMITE_TESTE })
  const regras = [{ rota: 'login', tipo: 'ip', valor: '203.0.113.130', limite: 3 }, { rota: 'login', tipo: 'email', valor: EMAIL, limite: 2 }]
  assert.deepEqual(await limitador.consumir(regras), { excedida: null, contagens: [1, 1] })
  assert.deepEqual(await limitador.consumir(regras), { excedida: null, contagens: [2, 2] })
  const estouro = await limitador.consumir(regras)
  assert.equal(estouro.excedida.indice, 1)
  assert.equal(estouro.excedida.contagem, 3)
  assert.equal(estouro.excedida.regra, regras[1])
  assert.ok(estouro.excedida.pttl > 0 && estouro.excedida.pttl <= JANELA_MS)
  // O IP (3) estoura na 4ª: a chave do e-mail não sobe.
  const doIp = await limitador.consumir(regras)
  assert.equal(doIp.excedida.indice, 0)
  assert.equal(doIp.excedida.contagem, 4)
  const chave = `${sessoesTeste.prefixo}:unidade:limite:login:email:${hmac('email', EMAIL)}`
  assert.equal(await sessoesTeste.redis.get(chave), '3')

  // No estouro do IP, a chave de um e-mail novo não é criada.
  const novo = await limitador.consumir([regras[0], { rota: 'login', tipo: 'email', valor: NINGUEM, limite: 2 }])
  assert.equal(novo.excedida.indice, 0)
  assert.equal(await sessoesTeste.redis.exists(`${sessoesTeste.prefixo}:unidade:limite:login:email:${hmac('email', NINGUEM)}`), 0)
})

test('CA5: chave semeada sem TTL (PTTL -1) é reparada; limpar apaga; resposta fora do formato lança', { tag: '@CIT-78' }, async () => {
  const prefixo = `${sessoesTeste.prefixo}:unidade`
  const limitador = criarLimitador({ redis: sessoesTeste.redis, prefixo, segredo: SEGREDO_LIMITE_TESTE })
  const chave = `${prefixo}:limite:validar:ip:${hmac('ip', '203.0.113.131')}`
  await sessoesTeste.redis.set(chave, '2')
  assert.equal(await sessoesTeste.redis.pttl(chave), -1)
  assert.deepEqual(await limitador.consumir([{ rota: 'validar', tipo: 'ip', valor: '203.0.113.131' }]), { excedida: null, contagens: [3] })
  const pttl = await sessoesTeste.redis.pttl(chave)
  assert.ok(pttl > 0 && pttl <= JANELA_MS, `PTTL ${pttl}`)
  await limitador.limpar('validar', 'ip', '203.0.113.131')
  assert.equal(await sessoesTeste.redis.exists(chave), 0)

  for (const resposta of ['OK', [0], [0, 1, 2], [2, 6, 1000], [1, 1, 1000], [1, 'x', 1000], null]) {
    const falso = criarLimitador({ redis: { status: 'ready', eval: async () => resposta }, prefixo, segredo: SEGREDO_LIMITE_TESTE })
    await assert.rejects(falso.consumir([{ rota: 'login', tipo: 'ip', valor: '203.0.113.1' }]), /resposta inválida/, JSON.stringify(resposta))
  }
})

test('CA5: funções puras: normalizarEmail, normalizarIp e segundos de espera', { tag: '@CIT-78' }, () => {
  assert.equal(normalizarEmail('  Titular@Exemplo.COM.br '), EMAIL)
  assert.equal(normalizarEmail('\ttitular@exemplo.com.br'), '\ttitular@exemplo.com.br', 'só U+0020 sai das pontas')
  const ips = [
    ['203.0.113.5', '203.0.113.5'],
    ['::ffff:203.0.113.5', '203.0.113.5'],
    ['::FFFF:cb00:7105', '203.0.113.5'],
    ['::', '0000:0000:0000:0000'],
    ['::1', '0000:0000:0000:0000'],
    ['fe80::1%eth0', 'fe80:0000:0000:0000'],
    ['2001:DB8::1', '2001:0db8:0000:0000'],
    ['2001:0db8:0000:0000::3', '2001:0db8:0000:0000'],
    ['2001:db8:0:1::1', '2001:0db8:0000:0001'],
    ['2001:db8:a:b:c:d:e:f', '2001:0db8:000a:000b'],
    ['64:ff9b::203.0.113.5', '0064:ff9b:0000:0000']
  ]
  for (const [entrada, esperado] of ips) assert.equal(normalizarIp(entrada), esperado, entrada)
  for (const invalido of ['', 'abc', '999.1.1.1', '203.0.113', '2001:db8::1::2', undefined]) {
    assert.throws(() => normalizarIp(invalido), /IP inválido/, String(invalido))
  }
  assert.equal(segundosDeEspera(1), 1)
  assert.equal(segundosDeEspera(1000), 1)
  assert.equal(segundosDeEspera(1001), 2)
  assert.equal(segundosDeEspera(900000), 900)
  assert.equal(segundosDeEspera(0), 1)
  // CIT-90: limitado à janela da regra.
  assert.equal(segundosDeEspera(60000, 60000), 60)
  assert.equal(segundosDeEspera(900000, 60000), 60)
})

test('CIT-90 CA-A7: janela por regra num único consumir: dominio (60 s) e login (15 min) com PTTL de cada uma', { tag: '@CIT-90' }, async () => {
  assert.deepEqual(LIMITES.dominio, { ip: 10, global: 300, janelaMs: 60_000 })
  assert.equal(LIMITES.login.janelaMs, undefined)
  const prefixo = `${sessoesTeste.prefixo}:janela`
  const limitador = criarLimitador({ redis: sessoesTeste.redis, prefixo, segredo: SEGREDO_LIMITE_TESTE })
  const ip = '203.0.113.132'
  const regras = [{ rota: 'dominio', tipo: 'ip', valor: ip, limite: 2 }, { rota: 'login', tipo: 'ip', valor: ip }]
  assert.deepEqual(await limitador.consumir(regras), { excedida: null, contagens: [1, 1] })
  const pttlDominio = await sessoesTeste.redis.pttl(`${prefixo}:limite:dominio:ip:${hmac('ip', ip)}`)
  const pttlLogin = await sessoesTeste.redis.pttl(`${prefixo}:limite:login:ip:${hmac('ip', ip)}`)
  assert.ok(pttlDominio > 0 && pttlDominio <= 60_000, `PTTL dominio ${pttlDominio}`)
  assert.ok(pttlLogin > 60_000 && pttlLogin <= JANELA_MS, `PTTL login ${pttlLogin}`)
  await limitador.consumir(regras)
  const estouro = await limitador.consumir(regras)
  assert.equal(estouro.excedida.indice, 0)
  assert.equal(estouro.excedida.janelaMs, 60_000)
  assert.ok(estouro.excedida.pttl > 0 && estouro.excedida.pttl <= 60_000)
  // `janelaMs` na regra tem prioridade sobre a da rota.
  const propria = await limitador.consumir([{ rota: 'validar', tipo: 'ip', valor: ip, janelaMs: 5000 }])
  assert.deepEqual(propria, { excedida: null, contagens: [1] })
  const pttlPropria = await sessoesTeste.redis.pttl(`${prefixo}:limite:validar:ip:${hmac('ip', ip)}`)
  assert.ok(pttlPropria > 0 && pttlPropria <= 5000, `PTTL validar ${pttlPropria}`)
})

// --------------------------------------------------------------------------- CA6

test('CA6: com o login em 429, esqueci, validar e definir seguem livres; o definir apaga o bloqueio e a senha nova entra', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  await travar(EMAIL, '203.0.113.140')
  const antes = await jobsDoEsqueci()
  assert.equal((await esqueci(EMAIL, '203.0.113.140')).statusCode, 202)
  assert.equal(await jobsDoEsqueci(), antes + 1)
  const token = await novoLink(contaId)
  assert.equal((await validar(token, '203.0.113.140')).statusCode, 200)
  assert.equal((await definir(token, SENHA_NOVA, '203.0.113.140')).statusCode, 204)
  assert.equal(await sessoesTeste.redis.exists(chaveEmail('login', EMAIL)), 0)
  const entrou = await login(EMAIL, SENHA_NOVA, '203.0.113.140')
  assert.equal(entrou.statusCode, 204)
  assert.match(entrou.headers['set-cookie'], COOKIE)
})

test('CA6: falha ao apagar a chave de login no definir → 204 e log warn', { tag: '@CIT-78' }, async () => {
  const { contaId } = await semearContaPainel(banco.admin, { email: EMAIL, senha: SENHA })
  await travar(EMAIL, '203.0.113.141')
  estado.falharLimpar = true
  const token = await novoLink(contaId)
  assert.equal((await definir(token, SENHA_NOVA, '203.0.113.141')).statusCode, 204)
  const linha = teste.captura.linhas().find((l) => l.msg === 'falha ao limpar o limite de tentativas')
  assert.equal(linha.level, 40)
  assert.equal(linha.codigo, 'FALHA_INJETADA')
  conferir429(await login(EMAIL, SENHA_NOVA, '203.0.113.141'), 'chave não apagada')
})

// --------------------------------------------------------------------------- CA7

test('CA7: limitador que rejeita, que devolve formato inválido ou fora do ar → 503 nas quatro rotas, sem Argon2 nem banco', { tag: '@CIT-78' }, async (t) => {
  const modo = { atual: 'rejeita' }
  const falso = criarLimitador({
    redis: {
      get status() { return modo.atual === 'fora' ? 'reconnecting' : 'ready' },
      async eval() {
        if (modo.atual === 'rejeita') throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        return 'OK'
      }
    },
    prefixo: 'teste-falso',
    segredo: SEGREDO_LIMITE_TESTE
  })
  const app = await construirAppTeste({
    comBanco: false,
    pool: poolEspiao(banco.app),
    sobrescritasConfig: configPainel,
    painel: { sessoes: sessoesTeste.sessoes, limitador: falso, trava: sessoesTeste.trava, filas: filasTeste.filas, hash: hashEspiao }
  })
  t.after(() => app.fechar())
  const chamadas = [
    ['login', { email: EMAIL, senha: SENHA }],
    ['senha/esqueci', { email: EMAIL }],
    ['senha/validar', { token: tokenAleatorio() }],
    ['senha/definir', { token: tokenAleatorio(), senha: SENHA_NOVA }]
  ]
  for (const atual of ['rejeita', 'formato', 'fora']) {
    modo.atual = atual
    for (const [rota, payload] of chamadas) {
      const resposta = await app.app.inject({
        method: 'POST', url: `/api/painel/${rota}`, remoteAddress: '203.0.113.150', headers: { origin: ORIGEM_PAINEL }, payload
      })
      assert.equal(resposta.statusCode, 503, `${atual} ${rota}`)
      assert.equal(resposta.body, CORPO_503)
    }
  }
  assert.equal(estado.verificacoes, 0)
  assert.equal(estado.consultas, 0)
  const erros = app.captura.linhas().filter((l) => l.msg === 'falha no limitador de tentativas')
  assert.equal(erros.length, 8)
  assert.ok(erros.some((l) => l.codigo === 'ECONNRESET'))
})
