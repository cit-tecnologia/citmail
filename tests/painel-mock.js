// @ts-check
// CIT-70/CIT-71/CIT-78: mock de /api/painel/* para as specs de página (login e painel). Não é spec (não termina em .spec.js).
// Modo API = origem http://localhost:4200 (a mesma do Vite, presente em ORIGENS_API de login.js e painel.js);
// o modo local é o baseURL padrão do Playwright (127.0.0.1). Só dados fictícios.

/** baseURL do modo API: `test.use({ baseURL: BASE_API })`. */
export const BASE_API = 'http://localhost:4200/citmail/';
export const EMAIL = 'titular@exemplo.com.br';
export const SENHA = 'Senha-de-teste-123';
/** Quando definida, as specs rodam contra um site publicado (sem Vite em localhost:4200): os casos de modo API pulam. */
export const CONTRA_SITE_PUBLICADO = !!process.env.CITMAIL_BASE_URL;

/**
 * Estado vivo do mock: o teste pode trocar `sessao`, `login`, `logout`, `esqueci`, `validar` e `definir` no meio do caminho.
 * Cada campo é um status HTTP (204, 200, 401, 403, 503...) ou 'abort' (falha de rede).
 * @typedef {object} EstadoPainel
 * @property {number|'abort'} sessao   resposta de GET /api/painel/sessao (200 devolve { email, modo })
 * @property {'completo'|'restrito'|undefined} modo  CIT-355: `modo` do 200 de /sessao (padrão 'completo'); `undefined` omite o campo (API antiga)
 * @property {number|'abort'} login    resposta de POST /api/painel/login (204 passa a sessão para 200)
 * @property {number|'abort'} logout   resposta de POST /api/painel/logout (204 passa a sessão para 401)
 * @property {number|'abort'} esqueci  resposta de POST /api/painel/senha/esqueci (CIT-71; padrão 202, sem corpo)
 * @property {number|'abort'} validar  resposta de POST /api/painel/senha/validar (CIT-71; padrão 200 com { tipo })
 * @property {number|'abort'} definir  resposta de POST /api/painel/senha/definir (CIT-71; padrão 204)
 * @property {'primeiro_acesso'|'redefinicao'} tipo  tipo devolvido por `validar` em 200
 * @property {string} email            e-mail devolvido por GET /sessao
 * @property {number} esperaSegundos   CIT-78: `esperaSegundos` do corpo de qualquer 429 (padrão 840 = 14 min)
 * @property {null|'invalido'} [corpo429]  CIT-78: corpo do 429; null = vazio, 'invalido' = texto que não é JSON; omitido = { erro: 'muitas_tentativas', esperaSegundos }
 * @property {number} [atrasoSessao]   atraso (ms) da resposta de GET /sessao, para o painel ter tempo de (não) pintar
 * @property {number|'abort'} resumo   CIT-73: resposta de GET /api/painel/resumo (padrão 200 com `corpoResumo`)
 * @property {any} corpoResumo         CIT-73: corpo do 200 de /resumo (padrão: `RESUMO_PADRAO`)
 * @property {number} [atrasoResumo]   CIT-73: atraso (ms) da resposta de GET /resumo (cartões ficam ocultos até ela)
 * @property {number|'abort'} caixas   CIT-81: resposta de GET /api/painel/caixas (padrão 200 com `corpoCaixas`)
 * @property {any} corpoCaixas         CIT-81: corpo do 200 de /caixas (padrão: `CAIXAS_PADRAO`)
 * @property {number|'abort'} senhaCaixa   CIT-82: resposta de POST /api/painel/caixas/senha (padrão 204)
 * @property {any} [corpoSenhaCaixa]   CIT-82: corpo da resposta de erro
 * @property {number} [atrasoSenhaCaixa] CIT-82: atraso (ms) da resposta
 * @property {number} [atrasoCaixas]   CIT-81: atraso (ms) da resposta de GET /caixas (lido na chegada do pedido)
 * @property {number|'abort'} faturas  CIT-86: resposta de GET /api/painel/faturas (padrão 200 com `corpoFaturas`)
 * @property {any} corpoFaturas        CIT-86: corpo do 200 de /faturas (padrão: `FATURAS_PADRAO`)
 * @property {number} [atrasoFaturas]  CIT-86: atraso (ms) da resposta de GET /faturas (lido na chegada do pedido)
 * @property {number|'abort'} dados   CIT-87: resposta de GET /api/painel/dados (padrão 200 com `corpoDados`)
 * @property {any} corpoDados          CIT-87: corpo do 200 de GET /dados (padrão: `DADOS_PADRAO`)
 * @property {number} [atrasoDados]    CIT-87: atraso (ms) da resposta de GET /dados (lido na chegada do pedido)
 * @property {number|'abort'} salvarDados  CIT-87: resposta de POST /api/painel/dados (200 devolve `corpoSalvar` ou, sem ele, o corpo enviado sobre `corpoDados`)
 * @property {any} [corpoSalvar]       CIT-87: corpo do POST (200 ou erro); omitido = corpo padrão do status
 * @property {number} [atrasoSalvar]   CIT-87: atraso (ms) da resposta de POST /dados (lido na chegada do pedido)
 * @property {number|'abort'} cancelamento  CIT-88: resposta de GET /api/painel/cancelamento (padrão 200 com `corpoCancelamento`)
 * @property {any} corpoCancelamento   CIT-88: corpo do 200 de GET /cancelamento (padrão: `{ aberta: false }`)
 * @property {number} [atrasoCancelamento]  CIT-88: atraso (ms) das respostas de GET e POST /cancelamento (lido na chegada do pedido)
 * @property {number|'abort'} solicitarCancelamento  CIT-88: resposta de POST /api/painel/cancelamento (padrão 201 com `corpoSolicitar`)
 * @property {any} [corpoSolicitar]    CIT-88: corpo do POST (201 ou erro); omitido = `CANCELAMENTO_CRIADO` ou o corpo padrão do status
 * @property {number|'abort'} dns     CIT-345: resposta de GET /api/painel/dns (padrão 200 com `corpoDns`)
 * @property {any} corpoDns            CIT-345: corpo do 200 de GET /dns (padrão: `DNS_PADRAO`)
 * @property {number|'abort'} verificarDns  CIT-345: resposta de POST /api/painel/dns/verificar (padrão 202, sem corpo)
 * @property {number|'abort'} suspensao  CIT-355: resposta de GET /api/painel/suspensao (padrão 200 com `corpoSuspensao`)
 * @property {any} corpoSuspensao      CIT-355: corpo do 200 de /suspensao (padrão `{ faturas: [] }`); string = corpo inválido (texto, não JSON)
 * @property {Partial<Record<Rota403, any>>} [corpo403]  CIT-355: corpo do 403 por rota (ex.: `{ resumo: { erro: 'conta_suspensa' } }`);
 *   o status 403 vem do campo de status da rota; sem entrada, o 403 é `{ erro: 'origem_recusada' }`
 * @property {{ rota: string, metodo: string, corpo: any }[]} reqs  requisições recebidas, em ordem
 */

/**
 * CIT-355: chaves de `corpo403`. `dnsVerificar` = POST /dns/verificar; `salvarDados` = POST /dados;
 * `confirmarCancelamento` = POST /cancelamento; `conferenciaCancelamento` = o GET /cancelamento que vem logo depois do
 * POST (conferência de `confirmarCancelamento` sem resposta; status em `cancelamento`).
 * @typedef {'resumo'|'caixas'|'dns'|'dnsVerificar'|'faturas'|'dados'|'salvarDados'|'cancelamento'|'confirmarCancelamento'|'conferenciaCancelamento'} Rota403
 */

const ORIGEM_RECUSADA = { erro: 'origem_recusada' };

const CORPO_ERRO = {
  sessao: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'sessao_indisponivel' } },
  suspensao: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'suspensao_indisponivel' } },
  login: { 401: { erro: 'credenciais_invalidas' }, 403: { erro: 'origem_recusada' }, 503: { erro: 'sessao_indisponivel' } },
  logout: { 403: { erro: 'origem_recusada' }, 503: { erro: 'sessao_indisponivel' } },
  esqueci: { 400: { erro: 'requisicao_invalida' }, 403: { erro: 'origem_recusada' }, 503: { erro: 'sessao_indisponivel' } },
  resumo: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'resumo_indisponivel' } },
  caixas: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'caixas_indisponiveis' } },
  faturas: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'faturas_indisponiveis' } },
  dados: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'dados_indisponiveis' } },
  salvarDados: { 400: { erro: 'dados_invalidos', campos: ['telefone'] }, 401: { erro: 'sem_sessao' }, 403: { erro: 'origem_recusada' }, 409: { erro: 'cadastro_em_conferencia' }, 503: { erro: 'asaas_indisponivel' } },
  cancelamento: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'cancelamento_indisponivel' } },
  dns: { 401: { erro: 'sem_sessao' }, 403: ORIGEM_RECUSADA, 503: { erro: 'dns_indisponivel' } },
  verificarDns: { 401: { erro: 'sem_sessao' }, 403: { erro: 'origem_recusada' }, 404: { erro: 'sem_dominio' }, 503: { erro: 'verificacao_indisponivel' } },
  solicitarCancelamento: { 400: { erro: 'dados_invalidos', campos: ['comentario'] }, 401: { erro: 'sem_sessao' }, 403: { erro: 'origem_recusada' }, 409: { erro: 'cancelamento_em_andamento' }, 503: { erro: 'cancelamento_indisponivel' } },
  validar: { 400: { erro: 'requisicao_invalida' }, 403: { erro: 'origem_recusada' }, 410: { erro: 'link_invalido' }, 503: { erro: 'sessao_indisponivel' } },
  definir: { 400: { erro: 'senha_fora_da_politica' }, 403: { erro: 'origem_recusada' }, 410: { erro: 'link_invalido' }, 503: { erro: 'sessao_indisponivel' } },
};

/** CIT-73: corpo padrão de GET /api/painel/resumo (cliente ativo; fatura somada de contas e domínios). */
export const RESUMO_PADRAO = {
  estado: 'ativa',
  dominio: { principal: 'exemplo-a.com.br', extras: 1, vencimento: null },
  contas: { '5gb': { contratadas: 2, em_uso: null }, '25gb': { contratadas: 1, em_uso: null }, '50gb': { contratadas: 0, em_uso: null } },
  addons: [{ chave: 'talk', quantidade: 3 }, { chave: 'skybox', plano: '1tb', quantidade: 1 }],
  fatura: { disponivel: true, valor_centavos: 11100, vencimento: '2026-12-10', status: 'pendente' },
};

/** CIT-81: corpo padrão de GET /api/painel/caixas (uma caixa ativa de 25 GB). */
export const CAIXAS_PADRAO = {
  fonte: 'local',
  atualizadoEm: '2026-12-10T12:00:00Z',
  caixas: [{ endereco: 'contato@exemplo.com.br', tamanho: '25gb', estado: 'ativa', criadaEm: '2026-12-01T13:00:00Z' }],
};

/** CIT-345: corpo padrão de GET /api/painel/dns (em configuração, sem registros). */
export const DNS_PADRAO = {
  estado: 'em_configuracao', dominio: 'exemplo-a.com.br', dkim: null, registros: [],
  verificadoEm: null, ultimaVerificacaoEm: null, aviso48h: false, nsStatus: null, situacao: null,
};

/** CIT-86: corpo padrão de GET /api/painel/faturas (uma vencida com boleto, uma paga com comprovante e uma pendente). */
export const FATURAS_PADRAO = {
  faturas: [
    { emissao: '2026-11-10', descricao: 'Domínios, anual', valor_centavos: 7900, vencimento: '2027-01-15', estado: 'pendente', pagar_url: 'https://www.asaas.com/i/stub2' },
    { emissao: '2026-11-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-12-10', estado: 'vencida', pagar_url: 'https://www.asaas.com/i/stub1', boleto_url: 'https://www.asaas.com/b/pdf/stub1' },
    { emissao: '2026-10-10', descricao: 'Contas de e-mail, mensal', valor_centavos: 12990, vencimento: '2026-11-10', estado: 'paga', pago_em: '2026-11-08', comprovante_url: 'https://www.asaas.com/comprovantes/stub1' },
  ],
  ha_mais_antigas: false,
};

/** CIT-87: corpo padrão de GET /api/painel/dados (PF; documento mascarado como na API). */
export const DADOS_PADRAO = { nome: 'Maria da Silva', telefone: '1133334444', email: 'titular@exemplo.com.br', documento: '***.456.789-**', tipo_pessoa: 'fisica' };

/** CIT-87: titular PJ (CNPJ inteiro). */
export const DADOS_PJ = { nome: 'CIT Tecnologia Ltda.', telefone: '11987654321', email: 'titular@exemplo.com.br', documento: '11.222.333/0001-81', tipo_pessoa: 'juridica' };

/** CIT-88: corpo padrão do 201 de POST /api/painel/cancelamento (contas e domínios). */
export const CANCELAMENTO_CRIADO = { protocolo: 'CAN-20261201-ABCD1234', encerra_em: '2026-12-09', dominios_encerra_em: '2027-11-15' };

/** CIT-88: corpo de GET /cancelamento e do 409 cancelamento_ja_solicitado (solicitação aberta). */
export const CANCELAMENTO_ABERTO = { aberta: true, ...CANCELAMENTO_CRIADO, solicitado_em: '2026-12-01T13:00:00.000Z', motivo: 'preco' };

/** CIT-289: corpo do 201 de POST /cancelamento registrado sem data (Asaas fora do ar): só protocolo e `data_pendente`. */
export const CANCELAMENTO_PENDENTE = { protocolo: 'CAN-20261201-PEND1234', data_pendente: true };

/** CIT-289: corpo de GET /cancelamento e do 409 cancelamento_ja_solicitado com a data ainda em cálculo (sem `encerra_em`). */
export const CANCELAMENTO_ABERTO_PENDENTE = { aberta: true, ...CANCELAMENTO_PENDENTE, solicitado_em: '2026-12-01T13:00:00.000Z', motivo: 'preco' };

/**
 * @param {any} route @param {number|'abort'} status @param {any} [corpo]
 * @param {Pick<EstadoPainel, 'esperaSegundos'|'corpo429'>} [limite] CIT-78: dados do 429 (só usados com status 429)
 */
function responder(route, status, corpo, limite) {
  if (status === 'abort') return route.abort('failed');
  const headers = { 'cache-control': 'no-store' };
  if (status === 429 && limite) {
    // Retry-After não é safelisted no CORS: o front lê só o corpo. Aqui o cabeçalho acompanha, como na API real.
    const cabecalhos = { ...headers, 'retry-after': String(limite.esperaSegundos) };
    if (limite.corpo429 === null) return route.fulfill({ status, headers: cabecalhos });
    if (limite.corpo429 === 'invalido') return route.fulfill({ status, headers: cabecalhos, contentType: 'text/plain', body: 'muitas tentativas (texto, não JSON)' });
    return route.fulfill({ status, headers: cabecalhos, contentType: 'application/json', body: JSON.stringify({ erro: 'muitas_tentativas', esperaSegundos: limite.esperaSegundos }) });
  }
  if (status === 204 || status === 202) return route.fulfill({ status, headers });
  return route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(corpo ?? {}) });
}

/**
 * Registra o mock das rotas do painel e das de senha. Chamar antes do `goto`.
 * @param {import('@playwright/test').Page} page
 * @param {Partial<EstadoPainel>} [inicial]
 * @returns {Promise<EstadoPainel>}
 */
export async function mockarPainel(page, inicial = {}) {
  /** @type {EstadoPainel} */
  const estado = { sessao: 401, modo: 'completo', suspensao: 200, corpoSuspensao: { faturas: [] }, login: 401, logout: 204, esqueci: 202, validar: 200, definir: 204, tipo: 'primeiro_acesso', email: EMAIL, esperaSegundos: 840, resumo: 200, corpoResumo: RESUMO_PADRAO, caixas: 200, corpoCaixas: CAIXAS_PADRAO, senhaCaixa: 204, faturas: 200, corpoFaturas: FATURAS_PADRAO, dados: 200, corpoDados: DADOS_PADRAO, salvarDados: 200, cancelamento: 200, corpoCancelamento: { aberta: false }, solicitarCancelamento: 201, dns: 200, corpoDns: DNS_PADRAO, verificarDns: 202, reqs: [], ...inicial };
  // CIT-78: 429 em qualquer rota (login, esqueci, validar, definir); corpo e espera vêm do estado, lidos na hora da resposta
  const resp = (route, status, corpo) => responder(route, status, corpo, estado);
  const registrar = (rota, req) => {
    let corpo = null;
    try { corpo = req.postDataJSON(); } catch { /* sem corpo JSON */ }
    estado.reqs.push({ rota, metodo: req.method(), corpo });
  };
  // CIT-355: corpo de erro da rota; no 403, o de `corpo403[chave]` quando houver (lido na hora da resposta).
  const erro = (chave, grupo, status) => (status === 403 && estado.corpo403 && Object.hasOwn(estado.corpo403, chave)
    ? estado.corpo403[chave]
    : CORPO_ERRO[grupo][/** @type {number} */ (status)]);

  await page.route('**/api/painel/sessao', async route => {
    registrar('sessao', route.request());
    if (estado.atrasoSessao) await new Promise(resolve => setTimeout(resolve, estado.atrasoSessao));
    if (estado.sessao === 200) return resp(route, 200, estado.modo === undefined ? { email: estado.email } : { email: estado.email, modo: estado.modo });
    return resp(route, estado.sessao, CORPO_ERRO.sessao[/** @type {number} */ (estado.sessao)]);
  });
  // CIT-355: faturas da conta suspensa; corpo string = resposta 200 que não é JSON
  await page.route('**/api/painel/suspensao', async route => {
    registrar('suspensao', route.request());
    const { suspensao: status, corpoSuspensao: corpo } = estado;
    if (status === 200 && typeof corpo === 'string') {
      return route.fulfill({ status, headers: { 'cache-control': 'no-store' }, contentType: 'application/json', body: corpo });
    }
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, CORPO_ERRO.suspensao[/** @type {number} */ (status)]);
  });
  await page.route('**/api/painel/resumo', async route => {
    registrar('resumo', route.request());
    // resposta fixada na chegada do pedido: trocar o estado durante o atraso não muda a resposta já em voo
    const { resumo: status, corpoResumo: corpo, atrasoResumo: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, erro('resumo', 'resumo', status));
  });
  await page.route('**/api/painel/caixas', async route => {
    registrar('caixas', route.request());
    const { caixas: status, corpoCaixas: corpo, atrasoCaixas: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, erro('caixas', 'caixas', status));
  });
  // CIT-82: troca da senha da caixa; o POST fica em estado.reqs como 'senhaCaixa' (corpo enviado)
  await page.route('**/api/painel/caixas/senha', async route => {
    registrar('senhaCaixa', route.request());
    const { senhaCaixa: status, corpoSenhaCaixa: corpo, atrasoSenhaCaixa: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    return resp(route, status, corpo);
  });
  await page.route('**/api/painel/faturas', async route => {
    registrar('faturas', route.request());
    const { faturas: status, corpoFaturas: corpo, atrasoFaturas: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, erro('faturas', 'faturas', status));
  });
  // CIT-345: GET do DNS e "Verificar agora" (o POST fica em estado.reqs como 'dns:post')
  await page.route('**/api/painel/dns', async route => {
    registrar('dns', route.request());
    const { dns: status, corpoDns: corpo } = estado;
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, erro('dns', 'dns', status));
  });
  await page.route('**/api/painel/dns/verificar', async route => {
    registrar('dns:post', route.request());
    const status = estado.verificarDns;
    return resp(route, status, erro('dnsVerificar', 'verificarDns', status));
  });
  // CIT-87: GET e POST na mesma rota; o POST fica em estado.reqs como 'dados:post' (corpo enviado)
  await page.route('**/api/painel/dados', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      registrar('dados:post', req);
      const { salvarDados: status, corpoSalvar, atrasoSalvar: atraso } = estado;
      if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
      if (status === 200) {
        let enviado = null;
        try { enviado = req.postDataJSON(); } catch { /* sem corpo JSON */ }
        return resp(route, 200, corpoSalvar ?? { ...estado.corpoDados, ...(enviado ?? {}) });
      }
      return resp(route, status, corpoSalvar ?? erro('salvarDados', 'salvarDados', status));
    }
    registrar('dados', req);
    const { dados: status, corpoDados: corpo, atrasoDados: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, erro('dados', 'dados', status));
  });
  // CIT-88: GET e POST na mesma rota; o POST fica em estado.reqs como 'cancelamento:post' (corpo enviado)
  await page.route('**/api/painel/cancelamento', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      registrar('cancelamento:post', req);
      const { solicitarCancelamento: status, corpoSolicitar, atrasoCancelamento: atraso } = estado;
      if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
      if (status === 201) return resp(route, 201, corpoSolicitar ?? CANCELAMENTO_CRIADO);
      return resp(route, status, corpoSolicitar ?? erro('confirmarCancelamento', 'solicitarCancelamento', status));
    }
    // conferência: o GET logo depois do POST (antes de registrar este)
    const conferencia = estado.reqs.at(-1)?.rota === 'cancelamento:post';
    registrar('cancelamento', req);
    const { cancelamento: status, corpoCancelamento: corpo, atrasoCancelamento: atraso } = estado;
    if (atraso) await new Promise(resolve => setTimeout(resolve, atraso));
    if (status === 200) return resp(route, 200, corpo);
    return resp(route, status, conferencia && estado.corpo403 && Object.hasOwn(estado.corpo403, 'conferenciaCancelamento')
      ? erro('conferenciaCancelamento', 'cancelamento', status)
      : erro('cancelamento', 'cancelamento', status));
  });
  await page.route('**/api/painel/login', route => {
    registrar('login', route.request());
    if (estado.login === 204) estado.sessao = 200;
    return resp(route, estado.login, CORPO_ERRO.login[/** @type {number} */ (estado.login)]);
  });
  await page.route('**/api/painel/logout', route => {
    registrar('logout', route.request());
    if (estado.logout === 204) estado.sessao = 401;
    return resp(route, estado.logout, CORPO_ERRO.logout[/** @type {number} */ (estado.logout)]);
  });
  // CIT-71: o corpo de cada POST fica em estado.reqs (rota 'esqueci' | 'validar' | 'definir'); o token só aparece aí.
  await page.route('**/api/painel/senha/esqueci', route => {
    registrar('esqueci', route.request());
    return resp(route, estado.esqueci, CORPO_ERRO.esqueci[/** @type {number} */ (estado.esqueci)]);
  });
  await page.route('**/api/painel/senha/validar', route => {
    registrar('validar', route.request());
    if (estado.validar === 200) return resp(route, 200, { tipo: estado.tipo });
    return resp(route, estado.validar, CORPO_ERRO.validar[/** @type {number} */ (estado.validar)]);
  });
  await page.route('**/api/painel/senha/definir', route => {
    registrar('definir', route.request());
    return resp(route, estado.definir, CORPO_ERRO.definir[/** @type {number} */ (estado.definir)]);
  });
  return estado;
}

/** Quantas vezes a rota foi chamada. @param {EstadoPainel} estado @param {'sessao'|'suspensao'|'resumo'|'caixas'|'senhaCaixa'|'faturas'|'dados'|'dados:post'|'cancelamento'|'cancelamento:post'|'dns'|'dns:post'|'login'|'logout'|'esqueci'|'validar'|'definir'} rota */
export const chamadas = (estado, rota) => estado.reqs.filter(r => r.rota === rota).length;

/**
 * Retira da fixture `erros` o que o próprio mock provoca em /api/painel/* (4xx/5xx e aborts), no padrão de
 * tests/pedido.spec.js (descartarStatus). Chamar no fim do teste.
 * @param {string[]} erros
 */
export function descartarPainel(erros) {
  for (let i = erros.length - 1; i >= 0; i--) {
    if (/\/api\/painel\/(sessao|suspensao|resumo|caixas|caixas\/senha|faturas|dados|cancelamento|dns|dns\/verificar|login|logout|senha\/(esqueci|validar|definir))$/.test(erros[i].split(' ').slice(1).join(' '))) erros.splice(i, 1);
  }
}

/**
 * CIT-488: retira de `erros` um único 401 de GET /api/painel/sessao da origem do site, a resposta esperada sem sessão.
 * Outro status ou outra rota continua reprovando.
 * @param {string[]} erros @param {string | undefined} baseURL
 */
export function descartarSemSessao(erros, baseURL) {
  const i = erros.indexOf(`401 ${new URL('/api/painel/sessao', baseURL).href}`);
  if (i !== -1) erros.splice(i, 1);
}

/** No perfil mobile o menu lateral fica fora da tela: abre-o antes de usar um item dele. @param {import('@playwright/test').Page} page */
export async function abrirMenuSeMobile(page) {
  if ((page.viewportSize()?.width ?? 1280) < 768) await page.locator('#sidebarToggle').click();
}

/**
 * Observador de `.app` visível em painel.html, em qualquer documento carregado depois (sobrevive a navegações):
 * cada vez que o DOM muda e `.app` está visível, chama window.__appVisivel(e-mail mostrado). Chamar antes do goto.
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<(string|null)[]>} lista viva dos e-mails vistos com `.app` visível
 */
export async function observarAppVisivel(page) {
  /** @type {(string|null)[]} */
  const vistos = [];
  await page.exposeFunction('__appVisivel', (/** @type {string|null} */ email) => { vistos.push(email); });
  await page.addInitScript(() => {
    if (!location.pathname.endsWith('/painel.html')) return;
    const checar = () => {
      const app = document.querySelector('.app');
      if (!app) return;
      // antes de assets/painel.css carregar, .app ainda não tem o display:none da classe sessao-pendente (falso positivo)
      if (![...document.styleSheets].some(f => f.href && f.href.includes('/painel.css'))) return;
      const cs = getComputedStyle(app);
      if (cs.display !== 'none' && cs.visibility !== 'hidden') {
        // @ts-ignore
        window.__appVisivel(document.getElementById('painelEmail')?.textContent || '');
      }
    };
    new MutationObserver(checar).observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    document.addEventListener('DOMContentLoaded', checar);
    window.addEventListener('load', checar);
    window.addEventListener('pageshow', checar);
    // quadro a quadro durante a carga: pega o painel pintado antes de qualquer mutação do DOM
    const fim = Date.now() + 3000;
    const quadro = () => { checar(); if (Date.now() < fim) requestAnimationFrame(quadro); };
    requestAnimationFrame(quadro);
  });
  return vistos;
}
