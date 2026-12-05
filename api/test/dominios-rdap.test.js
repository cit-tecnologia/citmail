// CIT-90, CA-A3: adaptador RDAP (`src/dominios/rdap.js`) contra um servidor HTTP local em
// 127.0.0.1, porta efêmera (permitido pelo `sem-rede.js`; o RDAP real nunca é chamado). O adaptador
// nunca lança: devolve `{ situacao: 'ocupado' | 'disponivel' | 'indisponivel', codigo? }`. Só dados fictícios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { criarConsultaRdap } from '../src/dominios/rdap.js'

const NOME = 'exemplo-ficticio.com.br'

// Sobe um servidor local com o `tratar` do teste; devolve a base, as requisições recebidas e o fechamento.
async function subirServidor(t, tratar) {
  const requisicoes = []
  const servidor = http.createServer((req, res) => {
    requisicoes.push({ url: req.url, headers: req.headers })
    tratar(req, res)
  })
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    servidor.closeAllConnections()
    await new Promise((resolve) => servidor.close(resolve))
  })
  return { baseUrl: `http://127.0.0.1:${servidor.address().port}`, requisicoes }
}

const resposta = (status, corpo = '{}') => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/rdap+json' })
  res.end(corpo)
}

test('CA-A3: 200 do RDAP vira "ocupado"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(200, JSON.stringify({ objectClassName: 'domain' })))
  const consulta = criarConsultaRdap({ baseUrl })
  assert.deepEqual(await consulta.consultar(NOME), { situacao: 'ocupado' })
})

test('CA-A3: 404 do RDAP vira "disponivel"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(404))
  const consulta = criarConsultaRdap({ baseUrl })
  assert.deepEqual(await consulta.consultar(NOME), { situacao: 'disponivel' })
})

test('CA-A3: a requisição vai a /domain/<nome> com accept RDAP, user-agent genérico e sem cookie nem credencial', async (t) => {
  const { baseUrl, requisicoes } = await subirServidor(t, resposta(200))
  await criarConsultaRdap({ baseUrl }).consultar(NOME)
  assert.equal(requisicoes.length, 1)
  assert.equal(requisicoes[0].url, `/domain/${encodeURIComponent(NOME)}`)
  assert.match(requisicoes[0].headers.accept, /application\/rdap\+json/)
  assert.match(requisicoes[0].headers['user-agent'], /CITMail/)
  assert.equal(requisicoes[0].headers.cookie, undefined)
  assert.equal(requisicoes[0].headers.authorization, undefined)
})

test('CA-A3: 500 do RDAP vira "indisponivel" com código "status"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(500))
  assert.deepEqual(await criarConsultaRdap({ baseUrl }).consultar(NOME), { situacao: 'indisponivel', codigo: 'status' })
})

test('CA-A3: 429 do RDAP também vira "indisponivel" com código "status"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(429))
  assert.deepEqual(await criarConsultaRdap({ baseUrl }).consultar(NOME), { situacao: 'indisponivel', codigo: 'status' })
})

test('CA-A3: 302 com Location vira "indisponivel/redirect" e o destino não recebe requisição', async (t) => {
  const destino = await subirServidor(t, resposta(200))
  const { baseUrl } = await subirServidor(t, (_req, res) => {
    res.writeHead(302, { location: `${destino.baseUrl}/domain/${NOME}` })
    res.end()
  })
  const resultado = await criarConsultaRdap({ baseUrl }).consultar(NOME)
  assert.deepEqual(resultado, { situacao: 'indisponivel', codigo: 'redirect' })
  assert.equal(destino.requisicoes.length, 0)
})

test('CA-A3: cabeçalho que chega depois do prazo vira "indisponivel/timeout"', async (t) => {
  const pendentes = new Set()
  t.after(() => pendentes.forEach(clearTimeout))
  const { baseUrl } = await subirServidor(t, (_req, res) => {
    const id = setTimeout(() => { pendentes.delete(id); res.writeHead(200); res.end('{}') }, 200)
    pendentes.add(id)
  })
  const resultado = await criarConsultaRdap({ baseUrl, timeoutMs: 50 }).consultar(NOME)
  assert.deepEqual(resultado, { situacao: 'indisponivel', codigo: 'timeout' })
})

test('CA-A3: corpo que para no meio vira "indisponivel/timeout" (o prazo cobre o corpo)', async (t) => {
  const { baseUrl } = await subirServidor(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/rdap+json' })
    res.write('{"objectClassName":')
  })
  const resultado = await criarConsultaRdap({ baseUrl, timeoutMs: 50 }).consultar(NOME)
  assert.deepEqual(resultado, { situacao: 'indisponivel', codigo: 'timeout' })
})

test('CA-A3: 200 com 65537 bytes vira "indisponivel/tamanho"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(200, 'x'.repeat(65537)))
  assert.deepEqual(await criarConsultaRdap({ baseUrl }).consultar(NOME), { situacao: 'indisponivel', codigo: 'tamanho' })
})

test('CA-A3: 200 com exatamente 65536 bytes ainda é "ocupado"', async (t) => {
  const { baseUrl } = await subirServidor(t, resposta(200, 'x'.repeat(65536)))
  assert.deepEqual(await criarConsultaRdap({ baseUrl }).consultar(NOME), { situacao: 'ocupado' })
})

test('CA-A3: 200 em pedaços que somam mais de 65536 bytes vira "indisponivel/tamanho" sem Content-Length', async (t) => {
  const { baseUrl } = await subirServidor(t, (_req, res) => {
    res.writeHead(200)
    for (let i = 0; i < 70; i++) res.write('x'.repeat(1024))
    res.end()
  })
  assert.deepEqual(await criarConsultaRdap({ baseUrl }).consultar(NOME), { situacao: 'indisponivel', codigo: 'tamanho' })
})

test('CA-A3: conexão recusada vira "indisponivel/rede"', async (t) => {
  const servidor = http.createServer()
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve))
  const porta = servidor.address().port
  await new Promise((resolve) => servidor.close(resolve))
  const resultado = await criarConsultaRdap({ baseUrl: `http://127.0.0.1:${porta}`, timeoutMs: 2000 }).consultar(NOME)
  assert.deepEqual(resultado, { situacao: 'indisponivel', codigo: 'rede' })
  t.diagnostic('porta fechada de propósito')
})

test('CA-A3: fetch injetado que lança não faz a consulta lançar', async () => {
  const fetch = async () => { throw new Error('quebrou') }
  const resultado = await criarConsultaRdap({ fetch }).consultar(NOME)
  assert.equal(resultado.situacao, 'indisponivel')
  assert.equal(resultado.codigo, 'rede')
})

test('CA-A3: o nome entra codificado na URL (sem separadores de caminho ou de query vazando)', async (t) => {
  const { baseUrl, requisicoes } = await subirServidor(t, resposta(404))
  await criarConsultaRdap({ baseUrl }).consultar('a/b?c=d.com.br')
  assert.equal(requisicoes[0].url, `/domain/${encodeURIComponent('a/b?c=d.com.br')}`)
})
