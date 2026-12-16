// GET /api/dominios/disponibilidade?nome= (ADR 0009; CIT-90): rota pública, com CORS público
// sem credenciais (padrão fora de `/api/painel/`) e `cache-control: no-store`. Ordem: schema →
// regra de nome (`pedidos/dominio.js`) → limitador por IP e teto global (`LIMITES.dominio`, no
// mesmo `consumir`; os dois estouros respondem o mesmo 429) → cache → RDAP →
// grava o cache. A 400 não consome cota nem chama o provedor; o acerto de cache consome (a
// cota mede o cliente). Nunca loga o domínio (o log de acesso já não leva a query).
import { consumirPorIp, resposta429 } from '../limite/limitador.js'
import { nomeDominioExistente, nomeDominioNovo } from '../pedidos/dominio.js'

const querystring = {
  type: 'object',
  additionalProperties: false,
  required: ['nome'],
  properties: { nome: { type: 'string', minLength: 1, maxLength: 253 } }
}

const resposta200 = {
  type: 'object',
  additionalProperties: false,
  required: ['dominio', 'situacao'],
  properties: {
    dominio: { type: 'string' },
    situacao: { type: 'string', enum: ['disponivel', 'ocupado', 'indisponivel'] }
  }
}

const respostaErro = {
  type: 'object',
  additionalProperties: false,
  required: ['erro'],
  properties: { erro: { type: 'string' } }
}

/**
 * Opções: `limitador` (de `criarLimitador`; ausente ou fora → 503 `consulta_indisponivel`),
 * `rdap` (`{ consultar(nomeCompleto) }`, de `criarConsultaRdap`) e `cache` (`{ ler, gravar }`,
 * de `criarCacheDisponibilidade`; ausente → sem cache).
 */
export default async function rotasDisponibilidade(app, { limitador, rdap, cache }) {
  app.addHook('onSend', async (request, reply) => {
    reply.header('cache-control', 'no-store')
  })

  app.get('/dominios/disponibilidade', {
    schema: {
      querystring,
      response: { 200: resposta200, 429: resposta429, 503: respostaErro }
    }
  }, async (request, reply) => {
    const { nome } = request.query
    const dominio = nomeDominioNovo(nome)
    if (!dominio) {
      const existente = nomeDominioExistente(nome)
      if (existente && !existente.endsWith('.com.br')) return reply.code(400).send({ erro: 'tld_nao_suportado' })
      return reply.code(400).send({ erro: 'validacao', campos: [{ campo: 'nome', mensagem: 'valor inválido' }] })
    }
    if (!(await consumirPorIp({ limitador, request, reply, rota: 'dominio', erro503: 'consulta_indisponivel' }))) {
      return reply
    }
    const emCache = await cache?.ler(dominio)
    if (emCache) {
      request.log.info({ situacao: emCache, origem: 'cache' }, 'disponibilidade consultada')
      return { dominio, situacao: emCache }
    }
    const { situacao, codigo } = await rdap.consultar(dominio)
    if (situacao === 'indisponivel') {
      request.log.warn({ codigo }, 'rdap indisponível')
    } else {
      await cache?.gravar(dominio, situacao)
    }
    request.log.info({ situacao, origem: 'rdap' }, 'disponibilidade consultada')
    return { dominio, situacao }
  })
}
