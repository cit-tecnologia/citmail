// CIT-90: GET /api/dominios/disponibilidade?nome= (CA-A1 a CA-A6 e janela por regra do limitador).
// RDAP substituído por um stub com contador de chamadas (injeção `dominios: { rdap, cache, limitador }`);
// o limitador e o cache usam o Redis de teste com prefixo único por caso. Todo `inject` usa um
// `remoteAddress` de documentação (203.0.113.0/24, 198.51.100.0/24, 2001:db8::/32). Só dados fictícios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { construirApp } from '../src/app.js'
import { criarCacheDisponibilidade } from '../src/dominios/cache-disponibilidade.js'
import { criarConexaoProdutor } from '../src/fila/conexao.js'
import { criarLimitador } from '../src/limite/limitador.js'
import { criarCapturaDeLog, criarConfigTeste, SEGREDO_LIMITE_TESTE, urlRedisTeste } from './auxiliares.js'

const ORIGEM = 'http://127.0.0.1:4200'
const IP = '203.0.113.10'
const OUTRO_IP = '198.51.100.20'
let contador = 0

// Pool que nunca deveria ser usado por esta rota.
const poolSemUso = { query: async () => { throw new Error('banco não deveria ser usado') }, end: async () => {} }

async function esperarPronto(redis) {
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve))
}

async function apagarPrefixo(redis, prefixo) {
  let cursor = '0'
  do {
    const [proximo, chaves] = await redis.scan(cursor, 'MATCH', `${prefixo}:*`, 'COUNT', 1000)
    cursor = proximo
    if (chaves.length > 0) await redis.del(...chaves)
  } while (cursor !== '0')
}

async function chaves(redis, padrao) {
  const achadas = []
  let cursor = '0'
  do {
    const [proximo, lote] = await redis.scan(cursor, 'MATCH', padrao, 'COUNT', 1000)
    cursor = proximo
    achadas.push(...lote)
  } while (cursor !== '0')
  return achadas
}

// Stub do RDAP: `resultado` pode ser trocado pelo teste; `chamadas` guarda os nomes recebidos.
function criarRdapStub(resultado = { situacao: 'disponivel' }) {
  const stub = {
    chamadas: [],
    resultado,
    async consultar(nome) {
      stub.chamadas.push(nome)
      return stub.resultado
    }
  }
  return stub
}

// Monta o app com stub, cache e limitador reais sobre o Redis de teste. `opcoes.config` sobrescreve a config;
// `opcoes.limitador` / `opcoes.cache` substituem os reais; `opcoes.semDominios` não injeta nada.
async function montar(t, opcoes = {}) {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  const rdap = opcoes.rdap ?? criarRdapStub()
  const limitador = 'limitador' in opcoes
    ? opcoes.limitador
    : criarLimitador({ redis, prefixo, segredo: SEGREDO_LIMITE_TESTE })
  const cache = 'cache' in opcoes ? opcoes.cache : criarCacheDisponibilidade({ redis, prefixo })
  const captura = criarCapturaDeLog()
  const config = criarConfigTeste({ dominiosHabilitado: true, ...opcoes.config })
  const app = construirApp(config, {
    pool: poolSemUso,
    logStream: captura.stream,
    dominios: opcoes.semDominios ? undefined : { rdap, cache, limitador }
  })
  t.after(async () => {
    await app.close()
    try {
      await apagarPrefixo(redis, prefixo)
    } finally {
      redis.disconnect()
    }
  })
  await app.ready()
  const consultar = (nome, { ip = IP, headers } = {}) => app.inject({
    method: 'GET',
    url: `/api/dominios/disponibilidade?nome=${encodeURIComponent(nome)}`,
    remoteAddress: ip,
    headers
  })
  return { app, redis, prefixo, rdap, captura, consultar }
}

// --------------------------------------------------------------------------------------------
// CA-A1: validação (400) sem consultar o provedor nem consumir cota
// --------------------------------------------------------------------------------------------

const URLS_VALIDACAO = [
  ['nome muito curto', '?nome=a'],
  ['hífen no início', '?nome=-ab'],
  ['só números', '?nome=123'],
  ['hífen duplo nas posições 3-4', '?nome=ab--cd'],
  ['caractere fora de a-z0-9-', `?nome=${encodeURIComponent('ação')}`],
  ['punycode', '?nome=xn--acao-x0a'],
  ['sem o parâmetro nome', ''],
  // nomes válidos: só o schema reprova
  ['nome repetido', '?nome=exemplo&nome=exemplo2'],
  ['parâmetro extra', '?nome=exemplo&extra=1'],
  ['nome vazio', '?nome='],
  ['nome acima de 253 caracteres', `?nome=${'a'.repeat(254)}`]
]

for (const [descricao, consulta] of URLS_VALIDACAO) {
  test(`CA-A1: ${descricao} responde 400 "validacao", sem chamar o RDAP nem criar chave do limitador`, async (t) => {
    const { app, redis, prefixo, rdap } = await montar(t)
    const resposta = await app.inject({
      method: 'GET', url: `/api/dominios/disponibilidade${consulta}`, remoteAddress: IP
    })
    assert.equal(resposta.statusCode, 400)
    assert.equal(resposta.json().erro, 'validacao')
    assert.deepEqual(rdap.chamadas, [])
    assert.deepEqual(await chaves(redis, `${prefixo}:limite:dominio:*`), [])
  })
}

for (const nome of ['exemplo.net.br', 'exemplo.com']) {
  test(`CA-A1: "${nome}" responde 400 "tld_nao_suportado", sem chamar o RDAP nem criar chave do limitador`, async (t) => {
    const { consultar, redis, prefixo, rdap } = await montar(t)
    const resposta = await consultar(nome)
    assert.equal(resposta.statusCode, 400)
    assert.deepEqual(resposta.json(), { erro: 'tld_nao_suportado' })
    assert.deepEqual(rdap.chamadas, [])
    assert.deepEqual(await chaves(redis, `${prefixo}:limite:dominio:*`), [])
  })
}

// --------------------------------------------------------------------------------------------
// CA-A2: respostas 200, normalização e cabeçalhos
// --------------------------------------------------------------------------------------------

for (const situacao of ['ocupado', 'disponivel']) {
  test(`CA-A2: stub "${situacao}" responde 200 com o domínio completo e a situação`, async (t) => {
    const { consultar } = await montar(t, { rdap: criarRdapStub({ situacao }) })
    const resposta = await consultar('exemplo-ocupado')
    assert.equal(resposta.statusCode, 200)
    assert.deepEqual(resposta.json(), { dominio: 'exemplo-ocupado.com.br', situacao })
  })
}

test('CA-A2: "WWW.Exemplo-Ocupado.com.br." chega ao RDAP como "exemplo-ocupado.com.br"', async (t) => {
  const { consultar, rdap } = await montar(t)
  const resposta = await consultar('WWW.Exemplo-Ocupado.com.br.')
  assert.equal(resposta.statusCode, 200)
  assert.equal(resposta.json().dominio, 'exemplo-ocupado.com.br')
  assert.deepEqual(rdap.chamadas, ['exemplo-ocupado.com.br'])
})

test('CA-A2: toda resposta leva cache-control no-store (200, 400 e 429)', async (t) => {
  const { consultar } = await montar(t)
  const ok = await consultar('exemplo-ficticio')
  const invalido = await consultar('a')
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.equal(invalido.headers['cache-control'], 'no-store')
  for (let i = 0; i < 10; i++) await consultar('exemplo-ficticio')
  const limitada = await consultar('exemplo-ficticio')
  assert.equal(limitada.statusCode, 429)
  assert.equal(limitada.headers['cache-control'], 'no-store')
})

test('CA-A2: CORS público devolve a origem permitida e nunca allow-credentials', async (t) => {
  const { consultar } = await montar(t)
  const resposta = await consultar('exemplo-ficticio', { headers: { origin: ORIGEM } })
  assert.equal(resposta.headers['access-control-allow-origin'], ORIGEM)
  assert.equal(resposta.headers['access-control-allow-credentials'], undefined)
})

test('CA-A2: a resposta 200 traz só "dominio" e "situacao"', async (t) => {
  const { consultar } = await montar(t)
  const resposta = await consultar('exemplo-ficticio')
  assert.deepEqual(Object.keys(resposta.json()).sort(), ['dominio', 'situacao'])
})

// --------------------------------------------------------------------------------------------
// CA-A3 (rota): provedor indisponível e log sem o domínio
// --------------------------------------------------------------------------------------------

test('CA-A3: stub "indisponivel" responde 200 com situacao "indisponivel"', async (t) => {
  const { consultar } = await montar(t, { rdap: criarRdapStub({ situacao: 'indisponivel', codigo: 'timeout' }) })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 200)
  assert.deepEqual(resposta.json(), { dominio: 'exemplo-ficticio.com.br', situacao: 'indisponivel' })
})

test('CA-A3: "indisponivel" gera log warn com o código e nenhum log leva o domínio', async (t) => {
  const { consultar, captura } = await montar(t, { rdap: criarRdapStub({ situacao: 'indisponivel', codigo: 'timeout' }) })
  await consultar('exemplo-ficticio')
  const aviso = captura.linhas().find((linha) => linha.msg === 'rdap indisponível')
  assert.ok(aviso, 'era esperado o log "rdap indisponível"')
  assert.equal(aviso.level, 40)
  assert.equal(aviso.codigo, 'timeout')
  assert.ok(!captura.texto().includes('exemplo-ficticio'), 'o domínio não pode aparecer no log')
})

test('CA-A3: o log "disponibilidade consultada" leva situação e origem, sem o domínio', async (t) => {
  const { consultar, captura } = await montar(t, { rdap: criarRdapStub({ situacao: 'ocupado' }) })
  await consultar('exemplo-ficticio')
  await consultar('exemplo-ficticio')
  const linhas = captura.linhas().filter((linha) => linha.msg === 'disponibilidade consultada')
  assert.deepEqual(linhas.map((l) => [l.situacao, l.origem]), [['ocupado', 'rdap'], ['ocupado', 'cache']])
  assert.ok(!captura.texto().includes('exemplo-ficticio'), 'o domínio não pode aparecer no log')
})

// --------------------------------------------------------------------------------------------
// CA-A4: cache
// --------------------------------------------------------------------------------------------

test('CA-A4: duas consultas ao mesmo nome chamam o RDAP uma vez só', async (t) => {
  const { consultar, rdap } = await montar(t)
  const primeira = await consultar('exemplo-ficticio')
  const segunda = await consultar('exemplo-ficticio')
  assert.deepEqual(segunda.json(), primeira.json())
  assert.equal(rdap.chamadas.length, 1)
})

test('CA-A4: o cache serve também a variação de maiúsculas e "www." do mesmo nome', async (t) => {
  const { consultar, rdap } = await montar(t)
  await consultar('exemplo-ficticio')
  await consultar('WWW.Exemplo-Ficticio.com.br')
  assert.equal(rdap.chamadas.length, 1)
})

test('CA-A4: nomes diferentes não compartilham o cache', async (t) => {
  const { consultar, rdap } = await montar(t)
  await consultar('exemplo-um')
  await consultar('exemplo-dois')
  assert.deepEqual(rdap.chamadas, ['exemplo-um.com.br', 'exemplo-dois.com.br'])
})

for (const situacao of ['ocupado', 'disponivel']) {
  test(`CA-A4: "${situacao}" fica na chave <prefixo>:dominio:disponibilidade:<nome> com TTL entre 1 e 300 s`, async (t) => {
    const { consultar, redis, prefixo } = await montar(t, { rdap: criarRdapStub({ situacao }) })
    await consultar('exemplo-ficticio')
    const chave = `${prefixo}:dominio:disponibilidade:exemplo-ficticio.com.br`
    const ttl = await redis.ttl(chave)
    assert.ok(ttl >= 1 && ttl <= 300, `TTL fora de 1..300: ${ttl}`)
  })
}

test('CA-A4: "indisponivel" nunca entra no cache e a consulta seguinte chama o RDAP de novo', async (t) => {
  const { consultar, rdap, redis, prefixo } = await montar(t, { rdap: criarRdapStub({ situacao: 'indisponivel', codigo: 'rede' }) })
  await consultar('exemplo-ficticio')
  assert.deepEqual(await chaves(redis, `${prefixo}:dominio:*`), [])
  rdap.resultado = { situacao: 'disponivel' }
  const segunda = await consultar('exemplo-ficticio')
  assert.equal(rdap.chamadas.length, 2)
  assert.equal(segunda.json().situacao, 'disponivel')
})

test('CA-A4: o cache recusa gravar "indisponivel" (só ocupado e disponivel entram)', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  t.after(async () => { await apagarPrefixo(redis, prefixo); redis.disconnect() })
  const cache = criarCacheDisponibilidade({ redis, prefixo })
  await cache.gravar('exemplo-ficticio.com.br', 'indisponivel')
  assert.deepEqual(await chaves(redis, `${prefixo}:dominio:*`), [])
  assert.equal(await cache.ler('exemplo-ficticio.com.br'), null)
})

test('CA-A4: falha do Redis na leitura do cache não derruba a rota (segue como cache vazio)', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  t.after(async () => { await apagarPrefixo(redis, prefixo); redis.disconnect() })
  const quebrado = new Proxy(redis, {
    get(alvo, nome) {
      if (nome === 'get' || nome === 'getBuffer') return async () => { throw Object.assign(new Error('redis fora'), { code: 'FALHA_INJETADA' }) }
      const valor = alvo[nome]
      return typeof valor === 'function' ? valor.bind(alvo) : valor
    }
  })
  const rdap = criarRdapStub({ situacao: 'ocupado' })
  const { consultar } = await montar(t, {
    rdap, cache: criarCacheDisponibilidade({ redis: quebrado, prefixo })
  })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 200)
  assert.equal(resposta.json().situacao, 'ocupado')
  assert.equal(rdap.chamadas.length, 1)
})

test('CA-A4: falha do Redis na gravação do cache não derruba a rota', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  t.after(async () => { await apagarPrefixo(redis, prefixo); redis.disconnect() })
  const quebrado = new Proxy(redis, {
    get(alvo, nome) {
      if (nome === 'set' || nome === 'setex') return async () => { throw Object.assign(new Error('redis fora'), { code: 'FALHA_INJETADA' }) }
      const valor = alvo[nome]
      return typeof valor === 'function' ? valor.bind(alvo) : valor
    }
  })
  const { consultar } = await montar(t, {
    rdap: criarRdapStub({ situacao: 'disponivel' }), cache: criarCacheDisponibilidade({ redis: quebrado, prefixo })
  })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 200)
  assert.equal(resposta.json().situacao, 'disponivel')
})

// --------------------------------------------------------------------------------------------
// CA-A5: limite por IP (10 por 60 s)
// --------------------------------------------------------------------------------------------

test('CA-A5: 10 consultas do mesmo IP passam e a 11ª responde 429 com Retry-After e corpo coerentes', async (t) => {
  const { consultar } = await montar(t)
  for (let i = 0; i < 10; i++) {
    const ok = await consultar('exemplo-ficticio')
    assert.equal(ok.statusCode, 200, `consulta ${i + 1}`)
  }
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 429)
  const espera = Number(resposta.headers['retry-after'])
  assert.ok(Number.isInteger(espera) && espera >= 1 && espera <= 60, `Retry-After fora de 1..60: ${resposta.headers['retry-after']}`)
  assert.deepEqual(resposta.json(), { erro: 'muitas_tentativas', esperaSegundos: espera })
})

test('CA-A5: o 429 não chama o RDAP e o acerto de cache também consome cota', async (t) => {
  const { consultar, rdap } = await montar(t)
  for (let i = 0; i < 10; i++) await consultar('exemplo-ficticio')
  assert.equal(rdap.chamadas.length, 1, 'as 10 consultas ao mesmo nome saem do cache depois da 1ª')
  const resposta = await consultar('outro-ficticio')
  assert.equal(resposta.statusCode, 429)
  assert.equal(rdap.chamadas.length, 1)
})

test('CA-A5: outro IP segue com 200 enquanto o primeiro está limitado', async (t) => {
  const { consultar } = await montar(t)
  for (let i = 0; i < 11; i++) await consultar('exemplo-ficticio')
  assert.equal((await consultar('exemplo-ficticio')).statusCode, 429)
  assert.equal((await consultar('exemplo-ficticio', { ip: OUTRO_IP })).statusCode, 200)
})

test('CA-A5: a chave <prefixo>:limite:dominio:ip:<hmac> tem PTTL de até 60000 ms', async (t) => {
  const { consultar, redis, prefixo } = await montar(t)
  await consultar('exemplo-ficticio')
  const achadas = await chaves(redis, `${prefixo}:limite:dominio:ip:*`)
  assert.equal(achadas.length, 1)
  assert.match(achadas[0], new RegExp(`^${prefixo}:limite:dominio:ip:[0-9a-f]{64}$`))
  const pttl = await redis.pttl(achadas[0])
  assert.ok(pttl > 0 && pttl <= 60000, `PTTL fora de 1..60000: ${pttl}`)
})

test('CA-A5: dois IPv6 do mesmo /64 dividem a cota', async (t) => {
  const { consultar } = await montar(t)
  for (let i = 0; i < 10; i++) {
    assert.equal((await consultar('exemplo-ficticio', { ip: '2001:db8:0:0:1:2:3:4' })).statusCode, 200)
  }
  const resposta = await consultar('exemplo-ficticio', { ip: '2001:db8::99' })
  assert.equal(resposta.statusCode, 429)
})

test('CA-A5: IPv6 de /64 diferente tem cota própria', async (t) => {
  const { consultar } = await montar(t)
  for (let i = 0; i < 11; i++) await consultar('exemplo-ficticio', { ip: '2001:db8:0:1::1' })
  assert.equal((await consultar('exemplo-ficticio', { ip: '2001:db8:0:2::1' })).statusCode, 200)
})

test('CA-A5: o teto global responde 429 mesmo com IPs diferentes e não chama o RDAP', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  t.after(async () => { await apagarPrefixo(redis, prefixo); redis.disconnect() })
  const real = criarLimitador({ redis, prefixo, segredo: SEGREDO_LIMITE_TESTE })
  // teto global reduzido a 3 (o de produção é LIMITES.dominio.global)
  const limitador = {
    pronto: () => real.pronto(),
    consumir: (regras) => real.consumir(regras.map((regra) => (regra.tipo === 'global' ? { ...regra, limite: 3 } : regra)))
  }
  const { consultar, rdap, captura } = await montar(t, { limitador })
  const ips = ['203.0.113.1', '203.0.113.2', '198.51.100.3']
  for (const ip of ips) assert.equal((await consultar('exemplo-ficticio', { ip })).statusCode, 200, ip)
  const chamadas = rdap.chamadas.length
  const resposta = await consultar('outro-ficticio', { ip: '198.51.100.4' })
  assert.equal(resposta.statusCode, 429)
  const espera = Number(resposta.headers['retry-after'])
  assert.ok(Number.isInteger(espera) && espera >= 1 && espera <= 60, `Retry-After fora de 1..60: ${resposta.headers['retry-after']}`)
  assert.deepEqual(resposta.json(), { erro: 'muitas_tentativas', esperaSegundos: espera })
  assert.equal(rdap.chamadas.length, chamadas)
  const [global] = await chaves(redis, `${prefixo}:limite:dominio:global:*`)
  assert.match(global, new RegExp(`^${prefixo}:limite:dominio:global:[0-9a-f]{64}$`))
  const pttl = await redis.pttl(global)
  assert.ok(pttl > 0 && pttl <= 60000, `PTTL fora de 1..60000: ${pttl}`)
  assert.match(captura.texto(), /"tipo":"global"/)
})

test('CA-A5: IP já limitado não gasta o teto global', async (t) => {
  const { consultar, redis, prefixo } = await montar(t)
  for (let i = 0; i < 13; i++) await consultar('exemplo-ficticio')
  const [global] = await chaves(redis, `${prefixo}:limite:dominio:global:*`)
  assert.equal(await redis.get(global), '10')
})

// --------------------------------------------------------------------------------------------
// CA-A6: flag, limitador ausente ou com erro, conexão Redis do app
// --------------------------------------------------------------------------------------------

test('CA-A6: com DOMINIOS_HABILITADO desligada a rota não existe (404 nao_encontrado)', async (t) => {
  const { consultar, rdap } = await montar(t, { config: { dominiosHabilitado: false } })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 404)
  assert.equal(resposta.json().erro, 'nao_encontrado')
  assert.deepEqual(rdap.chamadas, [])
})

test('CA-A6: sem limitador a rota responde 503 consulta_indisponivel e não chama o RDAP', async (t) => {
  const { consultar, rdap } = await montar(t, { limitador: undefined })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 503)
  assert.deepEqual(resposta.json(), { erro: 'consulta_indisponivel' })
  assert.deepEqual(rdap.chamadas, [])
})

test('CA-A6: limitador que não está pronto responde 503 consulta_indisponivel e não chama o RDAP', async (t) => {
  const limitador = { pronto: () => false, consumir: async () => ({ excedida: null, contagens: [1] }) }
  const { consultar, rdap } = await montar(t, { limitador })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 503)
  assert.deepEqual(resposta.json(), { erro: 'consulta_indisponivel' })
  assert.deepEqual(rdap.chamadas, [])
})

test('CA-A6: limitador que lança responde 503 consulta_indisponivel e não chama o RDAP', async (t) => {
  const limitador = { pronto: () => true, consumir: async () => { throw Object.assign(new Error('redis fora'), { code: 'FALHA_INJETADA' }) } }
  const { consultar, rdap, captura } = await montar(t, { limitador })
  const resposta = await consultar('exemplo-ficticio')
  assert.equal(resposta.statusCode, 503)
  assert.deepEqual(resposta.json(), { erro: 'consulta_indisponivel' })
  assert.deepEqual(rdap.chamadas, [])
  assert.ok(!captura.texto().includes('exemplo-ficticio'), 'o domínio não pode aparecer no log')
})

// Conexões ao Redis vistas pelo servidor (CLIENT LIST); o delta mostra se o app abriu e fechou a sua.
// `filas: {}` evita a conexão própria das filas de exemplo, que contaria como conexão a mais.
async function contarClientes(admin) {
  const lista = await admin.client('LIST')
  return lista.split('\n').filter(Boolean).length
}

async function esperarClientes(admin, esperado, mensagem) {
  const limite = Date.now() + 3000
  let atual = await contarClientes(admin)
  while (atual !== esperado && Date.now() < limite) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    atual = await contarClientes(admin)
  }
  assert.equal(atual, esperado, mensagem)
}

test('CA-A6: com domínios ligados, painel desligado e REDIS_URL, o app abre uma conexão e o close a encerra', async (t) => {
  const admin = criarConexaoProdutor(urlRedisTeste())
  admin.on('error', () => {})
  await esperarPronto(admin)
  t.after(() => admin.disconnect())
  const base = await contarClientes(admin)

  const captura = criarCapturaDeLog()
  const app = construirApp(
    criarConfigTeste({ dominiosHabilitado: true, painelHabilitado: false, redisUrl: urlRedisTeste() }),
    { pool: poolSemUso, logStream: captura.stream, filas: {}, dominios: { rdap: criarRdapStub() } }
  )
  let fechado = false
  t.after(async () => { if (!fechado) await app.close() })
  await app.ready()
  await esperarClientes(admin, base + 1, 'o app deveria abrir exatamente uma conexão')

  // a conexão do app pode ainda estar subindo: o limitador responde 503 até ficar pronta
  let resposta
  const limite = Date.now() + 3000
  do {
    resposta = await app.inject({ method: 'GET', url: '/api/dominios/disponibilidade?nome=exemplo-ficticio', remoteAddress: IP })
    if (resposta.statusCode !== 200) await new Promise((resolve) => setTimeout(resolve, 50))
  } while (resposta.statusCode !== 200 && Date.now() < limite)
  assert.equal(resposta.statusCode, 200)

  await app.close()
  fechado = true
  await esperarClientes(admin, base, 'app.close() deveria encerrar a conexão criada')
})

test('CA-A6: com painel e domínios ligados, sem injeção e com REDIS_URL, o app abre uma conexão e o close fecha as filas antes dela', async (t) => {
  const admin = criarConexaoProdutor(urlRedisTeste())
  admin.on('error', () => {})
  await esperarPronto(admin)
  t.after(() => admin.disconnect())
  const base = await contarClientes(admin)

  // Ordem do fechamento: as filas próprias do painel (BullMQ) e o disconnect da conexão do app.
  const ordem = []
  const closeOriginal = Queue.prototype.close
  t.mock.method(Queue.prototype, 'close', async function (...args) {
    await closeOriginal.apply(this, args)
    ordem.push('filas')
  })
  const disconnectOriginal = Redis.prototype.disconnect
  t.mock.method(Redis.prototype, 'disconnect', function (...args) {
    if (this !== admin) ordem.push('disconnect')
    return disconnectOriginal.apply(this, args)
  })

  const app = construirApp(
    criarConfigTeste({ dominiosHabilitado: true, painelHabilitado: true, redisUrl: urlRedisTeste() }),
    { pool: poolSemUso, logStream: criarCapturaDeLog().stream, filas: {}, dominios: { rdap: criarRdapStub() } }
  )
  let fechado = false
  t.after(async () => { if (!fechado) await app.close() })
  await app.ready()
  await esperarClientes(admin, base + 1, 'painel e domínios deveriam dividir uma só conexão')

  await app.close()
  fechado = true
  await esperarClientes(admin, base, 'app.close() deveria encerrar a conexão criada')
  assert.equal(ordem.filter((evento) => evento === 'filas').length, 2, `filas fechadas: ${ordem}`)
  assert.ok(ordem.includes('disconnect'), `sem disconnect: ${ordem}`)
  assert.ok(ordem.lastIndexOf('filas') < ordem.indexOf('disconnect'), `as filas deveriam fechar antes do disconnect: ${ordem}`)
})

test('CA-A6: com dominios.limitador injetado e painel desligado o app não abre conexão', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const admin = criarConexaoProdutor(urlRedisTeste())
  admin.on('error', () => {})
  await esperarPronto(admin)
  t.after(async () => { await apagarPrefixo(admin, prefixo); admin.disconnect() })
  const limitador = criarLimitador({ redis: admin, prefixo, segredo: SEGREDO_LIMITE_TESTE })
  const base = await contarClientes(admin)

  const app = construirApp(
    criarConfigTeste({ dominiosHabilitado: true, painelHabilitado: false, redisUrl: urlRedisTeste() }),
    { pool: poolSemUso, logStream: criarCapturaDeLog().stream, filas: {}, dominios: { rdap: criarRdapStub(), limitador } }
  )
  t.after(() => app.close())
  await app.ready()
  const resposta = await app.inject({ method: 'GET', url: '/api/dominios/disponibilidade?nome=exemplo-ficticio', remoteAddress: IP })
  assert.equal(resposta.statusCode, 200)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(await contarClientes(admin), base, 'com limitador injetado nenhuma conexão deveria ser criada')
})

// --------------------------------------------------------------------------------------------
// CA-A7 (novo): janela por regra num único `consumir`
// --------------------------------------------------------------------------------------------

test('CA-A7: num só consumir, a regra "dominio" expira em até 60 s e a regra "login" mantém a janela de 15 min', async (t) => {
  const prefixo = `teste-dom-${process.pid}-${contador++}`
  const redis = criarConexaoProdutor(urlRedisTeste())
  redis.on('error', () => {})
  await esperarPronto(redis)
  t.after(async () => { await apagarPrefixo(redis, prefixo); redis.disconnect() })
  const limitador = criarLimitador({ redis, prefixo, segredo: SEGREDO_LIMITE_TESTE })

  const resultado = await limitador.consumir([
    { rota: 'dominio', tipo: 'ip', valor: IP },
    { rota: 'login', tipo: 'ip', valor: IP }
  ])
  assert.equal(resultado.excedida, null)
  const [dominio] = await chaves(redis, `${prefixo}:limite:dominio:ip:*`)
  const [login] = await chaves(redis, `${prefixo}:limite:login:ip:*`)
  const pttlDominio = await redis.pttl(dominio)
  const pttlLogin = await redis.pttl(login)
  assert.ok(pttlDominio > 0 && pttlDominio <= 60_000, `PTTL de dominio: ${pttlDominio}`)
  assert.ok(pttlLogin > 60_000 && pttlLogin <= 15 * 60_000, `PTTL de login: ${pttlLogin}`)
})
