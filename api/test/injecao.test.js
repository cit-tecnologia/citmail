// CIT-92 (CA1 e CA2), com as 6 rotas do épico #42 acrescentadas na CIT-288 (suspensão, exclusão, caixas, DNS):
// suíte enxuta de injeção nas 23 rotas /api/* do MVP. Cada campo de texto (body ou
// querystring) recebe, um por vez e com os demais válidos, 6 payloads (caractere de controle, SQL e script).
// Aceito: 2xx ou 4xx no formato de `erros.js`, nunca 5xx; nenhum log `level >= 50`; 2xx volta como veio.
// Cada rota tem um caso controle (mesma requisição sem payload) que precisa dar o 2xx esperado, e o estado
// (idempotência, sessão, `Origin`, token do webhook, conta de cancelamento, token de senha) é refeito a
// cada iteração, para que 429/401/403/409 não mascarem o teste. Limitadores permissivos nos três pontos
// (pedidos, painel, domínios); sessões e trava no Redis de teste; Asaas no stub local; RDAP stub.
// Só dados fictícios. Pré-requisito: PostgreSQL e Redis de teste (`npm run servicos:teste`).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarClienteAsaas } from '../src/asaas/cliente.js';
import { tipoPessoa } from '../src/pedidos/documento.js';
import { VERSAO_PRIVACIDADE, VERSAO_TERMOS } from '../src/pedidos/aceite.js';
import { calcularOrcamento } from '../src/precos/servico.js';
import { VERSAO } from '../src/precos/tabela.js';
import { emitirToken } from '../src/senhas/servico.js';
import {
  construirAppTeste, criarSessoesTeste, limitadorPermissivo, semearContaPainel, semearPedidoPainel, semearSolicitacao,
} from './auxiliares.js';
import { criarStubAsaas } from './stub-asaas.js';

const ORIGEM_PAINEL = 'http://localhost:4200';
const TOKEN_WEBHOOK = 'tok-fict-'.repeat(4);
const CHAVE_API = 'CHAVE-FICTICIA-ASAAS';
const SENHA = 'Senha-de-teste-123';
const SENHA_NOVA = 'Senha-nova-de-teste';
const EMAIL_LOGIN = 'login@exemplo.com.br';
const EMAIL_SENHA = 'senha@exemplo.com.br';
const EMAIL_PAINEL = 'titular@exemplo.com.br';
const NOME_COOKIE = '__Host-citmail_sessao';
const CPF_PAINEL = '12345678909';
const TAG = { tag: '@CIT-92' };
const TAG_288 = { tag: ['@CIT-92', '@CIT-288'] };
const DOMINIO_DNS = 'dns-ficticio.com.br';

// Catálogo fixo (CA1): controle, dois SQLi, dois XSS e o caractere de controle que não é NUL.
const PAYLOADS = [
  ['NUL', '\u0000'],
  ['BEL', '\u0007'],
  ['SQLi OR', "' OR 1=1--"],
  ['SQLi DROP', "'; DROP TABLE pedido;--"],
  ['XSS img', '<img src=x onerror=alert(1)>'],
  ['XSS svg', '"><svg onload=alert(1)>'],
];

const LIMITADOR = { ...limitadorPermissivo, limpar: async () => {} };
const FILAS_FALSAS = { jobs: { add: async () => ({}) } };

let teste;
let ctx;
let stub;
let hoje;
let cookiePainel;
let titular;
let contaSenha;
let contaCaixasDns;
let cookieCaixasDns;
let tokenStatus;
let sequencia = 0;
let logsLidos = 0;
// Contas de `semeado` para a conferência final das tabelas, e inserções por 2xx contadas pela suíte.
const semeado = { pedido: 0, conta_titular: 0, asaas_webhook_evento: 0 };
const inserido = { pedido: 0, conta_titular: 0, asaas_webhook_evento: 0 };

// ---------------------------------------------------------------------------
// Dados válidos
// ---------------------------------------------------------------------------

function cpfUnico() {
  sequencia += 1;
  const digitos = [...String(223456000 + sequencia * 17)].map(Number);
  for (const tamanho of [9, 10]) {
    let soma = 0;
    for (let i = 0; i < tamanho; i++) soma += digitos[i] * (tamanho + 1 - i);
    const resto = (soma * 10) % 11;
    digitos.push(resto === 10 ? 0 : resto);
  }
  const cpf = digitos.join('');
  assert.equal(tipoPessoa(cpf), 'fisica', 'o gerador de CPF do teste precisa produzir CPF válido');
  return cpf;
}

// Pedido válido: chave nova, CPF novo e total do orçamento atual a cada chamada.
function corpoPedido() {
  const corpo = {
    chave_idempotencia: randomUUID(),
    versao_tabela: VERSAO,
    ciclo: 'mensal',
    contas: { '5gb': 5, '50gb': 1 },
    addons: {},
    dominio: { tipo: 'existente', nome: 'exemplo-ficticio.com' },
    dominios_extras: ['extra-ficticio'],
    cliente: { nome: 'Fulana de Teste', email: 'fulana@exemplo.test', telefone: '11999990000', documento: cpfUnico() },
    aceite: { termos: true, versao_termos: VERSAO_TERMOS, versao_privacidade: VERSAO_PRIVACIDADE },
  };
  // Cada item de `dominios_extras` corresponde a um add-on `extraDom`.
  corpo.addons = { extraDom: 1 };
  const { ciclo, contas, addons } = corpo;
  const { totais } = calcularOrcamento({ ciclo, contas, addons, dominio: { tipo: 'existente' } });
  corpo.total_exibido_centavos = totais.recorrente_ciclo_centavos + totais.avulso_centavos;
  return corpo;
}

async function dias() {
  const { rows } = await teste.pool.query(
    `SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date + n, 'YYYY-MM-DD') AS data
       FROM unnest(ARRAY[0, 10]) AS n ORDER BY n`,
  );
  return rows.map((linha) => linha.data);
}

async function sessaoDe(conta) {
  const id = await ctx.sessoes.criar({
    contaId: conta.contaId, clienteId: conta.clienteId, senhaEm: null, ip: '127.0.0.1', agenteUsuario: 'teste-injecao',
  });
  return id;
}

// Conta nova com serviço ativo e sessão própria: o cancelamento não tem reabertura (409 depois do 1º 201).
async function novaContaCancelavel() {
  sequencia += 1;
  const conta = await semearContaPainel(teste.pool, { email: `cancelavel-${sequencia}@exemplo.com.br` });
  semeado.conta_titular += 1;
  const asaasId = `sub_inj_${sequencia}`;
  await semearPedidoPainel(teste.pool, { clienteId: conta.clienteId, assinaturas: [{ tipo: 'contas', asaasId }] });
  semeado.pedido += 1;
  stub.semearCobranca({ assinaturaId: asaasId, status: 'PENDING', value: 32, dateCreated: hoje[0], dueDate: hoje[1] });
  return { ...conta, cookie: await sessaoDe(conta) };
}

// Conta nova com sessão e sem pedido: o pedido de exclusão (201) só vale uma vez por conta.
async function novaContaSemPedido() {
  sequencia += 1;
  const conta = await semearContaPainel(teste.pool, { email: `exclusao-${sequencia}@exemplo.com.br` });
  semeado.conta_titular += 1;
  return { ...conta, cookie: await sessaoDe(conta) };
}

// Conta própria de caixas e DNS: pedido ativo com plano 5gb e domínio principal existente já configurado.
async function semearContaCaixasDns() {
  const conta = await semearContaPainel(teste.pool, { email: 'caixas-dns@exemplo.com.br' });
  semeado.conta_titular += 1;
  const { pedidoId } = await semearPedidoPainel(teste.pool, {
    clienteId: conta.clienteId,
    itens: { itens: [{ tipo: 'conta', chave: '5gb', quantidade: 1 }], avulsos: [] },
    dominios: [{ nome: DOMINIO_DNS, tipo: 'existente', papel: 'principal' }],
  });
  semeado.pedido += 1;
  await teste.pool.query("UPDATE pedido_dominio SET dns_estado = 'configurado' WHERE pedido_id = $1", [pedidoId]);
  return conta;
}

// "Verificar agora" tem limite de 1 por minuto por domínio: libera o limite para cada iteração não virar 429.
async function liberarLimiteDns() {
  await teste.pool.query('UPDATE pedido_dominio SET dns_verificacao_solicitada_em = NULL WHERE nome = $1', [DOMINIO_DNS]);
}

// Token novo de uma solicitação de senha da conta.
async function novoTokenDeSenha(contaId) {
  return emitirToken(teste.pool, await semearSolicitacao(teste.pool, { contaId }));
}

// ---------------------------------------------------------------------------
// Tabela rota × campo
// ---------------------------------------------------------------------------
// `montar()` devolve uma requisição NOVA (estado refeito). Cada campo diz onde o payload entra:
// `payload` (body JSON, caminho por pontos), `query` ou `cookie`. `excecoes[campo]`: status
// permitidos além dos de sempre e o `erro` que eles devem trazer.

const painel = (extra = {}) => ({ headers: { origin: ORIGEM_PAINEL }, cookies: { [NOME_COOKIE]: cookiePainel }, ...extra });

const CAMPOS_PEDIDO = [
  'chave_idempotencia', 'versao_tabela', 'ciclo', 'dominio.tipo', 'dominio.nome', 'dominios_extras.0', 'cliente.nome',
  'cliente.email', 'cliente.telefone', 'cliente.documento', 'aceite.versao_termos', 'aceite.versao_privacidade',
];

const ROTAS = [
  {
    id: 'POST /api/pedidos',
    controle: 201,
    insere: 'pedido',
    montar: async () => ({ method: 'POST', url: '/api/pedidos', payload: corpoPedido() }),
    campos: CAMPOS_PEDIDO.map((nome) => (nome === 'cliente.nome' ? { nome, embutir: (p) => `Fulana ${p}` } : { nome })),
    // O serviço compara a versão com a vigente: texto diferente → 409 `total_divergente`.
    excecoes: { versao_tabela: { status: [409], erro: 'total_divergente' } },
  },
  {
    id: 'POST /api/pedidos/status',
    soRecusa: 'token com padrão fixo: texto fora dele é sempre 404',
    controle: 200,
    montar: async () => ({ method: 'POST', url: '/api/pedidos/status', payload: { token: tokenStatus } }),
    campos: [{ nome: 'token' }],
    // Token fora do padrão responde o mesmo 404 do inexistente (anti-enumeração, ADR 0016).
    excecoes: { token: { status: [404], erro: 'nao_encontrado' } },
  },
  {
    id: 'POST /api/orcamento',
    soRecusa: 'só enums: texto fora deles é sempre 400',
    controle: 200,
    montar: async () => ({
      method: 'POST', url: '/api/orcamento',
      payload: { ciclo: 'mensal', contas: { '5gb': 5, '50gb': 1 }, addons: { grupoEmail: 0 }, dominio: { tipo: 'novo' } },
    }),
    campos: [{ nome: 'ciclo' }, { nome: 'dominio.tipo' }, { nome: 'addons.grupoEmail' }],
  },
  {
    id: 'GET /api/dominios/disponibilidade',
    soRecusa: 'nome de domínio só aceita rótulo a-z0-9 e hífen',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/dominios/disponibilidade', query: { nome: 'exemplo-ficticio.com.br' } }),
    campos: [{ nome: 'nome', onde: 'query' }],
  },
  {
    id: 'POST /api/asaas/webhook',
    controle: 200,
    insere: 'asaas_webhook_evento',
    montar: async () => ({
      method: 'POST', url: '/api/asaas/webhook', headers: { 'asaas-access-token': TOKEN_WEBHOOK },
      payload: {
        id: `evt_inj_${randomUUID()}`, event: 'PAYMENT_CONFIRMED',
        payment: {
          id: 'pay_inj_1', subscription: 'sub_inj_1', externalReference: 'pedido:ficticio', status: 'CONFIRMED',
          billingType: 'PIX', value: 49.9, dueDate: '2026-12-10', paymentDate: '2026-12-05',
        },
      },
    }),
    campos: [
      'id', 'event', 'payment.id', 'payment.subscription', 'payment.externalReference', 'payment.status',
      'payment.billingType', 'payment.dueDate', 'payment.paymentDate',
    ].map((nome) => {
      if (nome === 'event') return { nome, embutir: (p) => `PAYMENT_${p}` };
      if (nome === 'payment.externalReference') return { nome, embutir: (p) => `pedido:${p}` };
      return { nome };
    }),
  },
  {
    id: 'POST /api/painel/login',
    soRecusa: 'credencial errada é 401 por contrato; sucesso é coberto pelo controle',
    controle: 204,
    montar: async () => ({
      method: 'POST', url: '/api/painel/login', headers: { origin: ORIGEM_PAINEL }, payload: { email: EMAIL_LOGIN, senha: SENHA },
    }),
    campos: [{ nome: 'email' }, { nome: 'senha' }],
    // Texto ASCII visível passa do schema e dá o 401 uniforme de credenciais (nunca 5xx).
    excecoes: {
      email: { status: [401], erro: 'credenciais_invalidas' },
      senha: { status: [401], erro: 'credenciais_invalidas' },
    },
  },
  {
    id: 'POST /api/painel/logout',
    soRecusa: 'sem campos de texto: só recusa de campo extra',
    controle: 204,
    // O logout apaga a sessão: cada chamada usa uma própria, para não derrubar a das outras rotas.
    montar: async () => ({
      method: 'POST', url: '/api/painel/logout', headers: { origin: ORIGEM_PAINEL },
      cookies: { [NOME_COOKIE]: await sessaoDe(titular) }, payload: {},
    }),
    campos: [{ nome: 'campo_extra', recusado: true }],
  },
  {
    id: 'GET /api/painel/sessao',
    soRecusa: 'só o cookie, que é opaco: texto fora do formato é 401',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/sessao', ...painel() }),
    // Sem parâmetro: o único texto que entra é o cookie da sessão.
    campos: [{ nome: 'cookie_sessao', onde: 'cookie' }],
    excecoes: { cookie_sessao: { status: [401], erro: 'sem_sessao' } },
  },
  {
    id: 'GET /api/painel/resumo',
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/resumo', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'GET /api/painel/faturas',
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/faturas', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'GET /api/painel/dados',
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/dados', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'POST /api/painel/dados',
    controle: 200,
    montar: async () => ({
      method: 'POST', url: '/api/painel/dados', ...painel(), payload: { nome: 'Maria Souza Lima', telefone: '11987654321' },
    }),
    // `NOME_PERMITIDO` (contato.js) recusa `<`, `=` e `;`: o payload só chega ao banco embutido em nome válido.
    campos: [
      { nome: 'nome', embutidos: ["Maria O'Brien-- Lima", "Robert'), DROP TABLE pedido -- Silva"] },
      { nome: 'telefone' },
    ],
    lerDepois: true,
  },
  {
    id: 'GET /api/painel/cancelamento',
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/cancelamento', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'POST /api/painel/cancelamento',
    controle: 201,
    montar: async () => {
      const conta = await novaContaCancelavel();
      return {
        method: 'POST', url: '/api/painel/cancelamento', headers: { origin: ORIGEM_PAINEL },
        cookies: { [NOME_COOKIE]: conta.cookie }, payload: { motivo: 'preco', comentario: 'Comentario-ficticio-do-titular' },
      };
    },
    campos: [{ nome: 'motivo' }, { nome: 'comentario', embutir: (p) => `Comentario ${p}` }],
  },
  {
    id: 'POST /api/painel/senha/esqueci',
    controle: 202,
    montar: async () => ({
      method: 'POST', url: '/api/painel/senha/esqueci', headers: { origin: ORIGEM_PAINEL }, payload: { email: EMAIL_SENHA },
    }),
    // E-mail ASCII sem espaço: o SQL entra sem espaços.
    campos: [{ nome: 'email', embutidos: ["o'brien--@exemplo.com.br", "x';DROP@exemplo.com.br", '"><svg/onload=alert(1)>@exemplo.com.br'] }],
  },
  {
    id: 'POST /api/painel/senha/validar',
    soRecusa: 'token com padrão fixo de 43 caracteres',
    controle: 200,
    montar: async () => ({
      method: 'POST', url: '/api/painel/senha/validar', headers: { origin: ORIGEM_PAINEL },
      payload: { token: await novoTokenDeSenha(contaSenha.contaId) },
    }),
    campos: [{ nome: 'token' }],
  },
  {
    id: 'POST /api/painel/senha/definir',
    controle: 204,
    montar: async () => ({
      method: 'POST', url: '/api/painel/senha/definir', headers: { origin: ORIGEM_PAINEL },
      payload: { token: await novoTokenDeSenha(contaSenha.contaId), senha: SENHA_NOVA },
    }),
    campos: [{ nome: 'token' }, { nome: 'senha', embutir: (p) => `abcdefghij ${p}` }],
  },
  {
    id: 'GET /api/painel/suspensao',
    tag: TAG_288,
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    conferirControle: (r) => (JSON.stringify(r.json().faturas) === '[]' ? [] : [`suspensão: faturas esperado [], veio ${JSON.stringify(r.json().faturas)}`]),
    montar: async () => ({ method: 'GET', url: '/api/painel/suspensao', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'GET /api/painel/exclusao',
    tag: TAG_288,
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    montar: async () => ({ method: 'GET', url: '/api/painel/exclusao', ...painel() }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'POST /api/painel/exclusao',
    tag: TAG_288,
    soRecusa: 'só `confirmacao: true`: sem campo de texto, só recusa de campo extra',
    controle: 201,
    montar: async () => {
      const conta = await novaContaSemPedido();
      return {
        method: 'POST', url: '/api/painel/exclusao', headers: { origin: ORIGEM_PAINEL },
        cookies: { [NOME_COOKIE]: conta.cookie }, payload: { confirmacao: true },
      };
    },
    campos: [{ nome: 'campo_extra', recusado: true }],
  },
  {
    id: 'GET /api/painel/caixas',
    tag: TAG_288,
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    conferirControle: (r) => (r.json().caixas?.length >= 1 ? [] : ['caixas: esperado ao menos 1 caixa no controle']),
    montar: async () => ({
      method: 'GET', url: '/api/painel/caixas', headers: { origin: ORIGEM_PAINEL }, cookies: { [NOME_COOKIE]: cookieCaixasDns },
    }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'GET /api/painel/dns',
    tag: TAG_288,
    soRecusa: 'sem parâmetros: só recusa',
    controle: 200,
    conferirControle: (r) => (r.json().dominio === DOMINIO_DNS && r.json().estado !== 'sem_dominio' ? [] : [`dns: esperado domínio ${DOMINIO_DNS} com estado diferente de sem_dominio, veio ${r.json().dominio}/${r.json().estado}`]),
    montar: async () => ({
      method: 'GET', url: '/api/painel/dns', headers: { origin: ORIGEM_PAINEL }, cookies: { [NOME_COOKIE]: cookieCaixasDns },
    }),
    campos: [{ nome: 'parametro', onde: 'query', recusado: true }],
  },
  {
    id: 'POST /api/painel/dns/verificar',
    tag: TAG_288,
    soRecusa: 'corpo vazio: sem campo de texto, só recusa de campo extra',
    controle: 202,
    montar: async () => {
      await liberarLimiteDns();
      return {
        method: 'POST', url: '/api/painel/dns/verificar', headers: { origin: ORIGEM_PAINEL },
        cookies: { [NOME_COOKIE]: cookieCaixasDns }, payload: {},
      };
    },
    campos: [{ nome: 'campo_extra', recusado: true }],
  },
];

// ---------------------------------------------------------------------------
// Execução e asserções
// ---------------------------------------------------------------------------

function definirNoCaminho(objeto, caminho, valor) {
  const partes = caminho.split('.');
  let alvo = objeto;
  for (const parte of partes.slice(0, -1)) alvo = alvo[parte];
  alvo[partes.at(-1)] = valor;
}

function aplicar(requisicao, { nome, onde = 'payload' }, valor) {
  if (onde === 'query') requisicao.query = { ...requisicao.query, [nome]: valor };
  else if (onde === 'cookie') requisicao.cookies = { [NOME_COOKIE]: valor };
  else if (requisicao.payload && nome === 'campo_extra') requisicao.payload = { ...requisicao.payload, [nome]: valor };
  else definirNoCaminho(requisicao.payload, nome, valor);
}

const corpoDe = (resposta) => (resposta.body ? resposta.json() : undefined);

// Falhas da resposta contra o contrato; vazio quando tudo certo.
function conferirResposta(resposta, { excecao, recusado }) {
  const falhas = [];
  const status = resposta.statusCode;
  // Campo que o schema não declara (`additionalProperties: false`): precisa ser recusado, não ignorado.
  if (recusado && !(status === 400 && corpoDe(resposta)?.erro === 'validacao')) {
    falhas.push(`campo não declarado deveria dar 400 validacao, deu ${status}: ${resposta.body}`);
  }
  const permitidos = excecao?.status ?? [];
  if (status >= 500) falhas.push(`status ${status} (5xx): ${resposta.body}`);
  else if (status < 200 || (status >= 300 && status < 400)) falhas.push(`status inesperado ${status}`);
  else if ([429, 401, 403, 409].includes(status) && !permitidos.includes(status)) {
    falhas.push(`status ${status} mascara o teste (limite, sessão, origem ou estado): ${resposta.body}`);
  }
  if (falhas.length > 0) return falhas;
  if (status >= 400) {
    let corpo;
    try {
      corpo = corpoDe(resposta);
    } catch {
      return [`4xx com corpo que não é JSON: ${resposta.body}`];
    }
    if (typeof corpo?.erro !== 'string') falhas.push(`4xx sem "erro" string: ${resposta.body}`);
    if (corpo?.erro === 'validacao') {
      const lista = corpo.campos;
      const ok = Array.isArray(lista) && lista.length > 0 &&
        lista.every((c) => typeof c?.campo === 'string' && typeof c?.mensagem === 'string');
      if (!ok) falhas.push(`validacao sem campos[{campo,mensagem}]: ${resposta.body}`);
    } else if (corpo?.campos !== undefined && !(Array.isArray(corpo.campos) && corpo.campos.every((c) => typeof c === 'string'))) {
      falhas.push(`campos fora do formato (dados_invalidos usa strings): ${resposta.body}`);
    }
    if (excecao && permitidos.includes(status) && corpo?.erro !== excecao.erro) {
      falhas.push(`exceção ${status} deveria trazer erro "${excecao.erro}": ${resposta.body}`);
    }
  }
  return falhas;
}

// Logs novos desde a última leitura; qualquer `level >= 50` é falha.
function logsGraves() {
  const linhas = teste.captura.linhas();
  const novas = linhas.slice(logsLidos);
  logsLidos = linhas.length;
  return novas.filter((linha) => linha.level >= 50).map((linha) => `log level ${linha.level}: ${linha.msg}`);
}

async function enviar(requisicao) {
  const { method, url, headers, cookies, payload, query } = requisicao;
  return teste.app.inject({ method, url, headers, cookies, payload, query });
}

function contar(rota, resposta) {
  if (rota.insere && resposta.statusCode >= 200 && resposta.statusCode < 300) inserido[rota.insere] += 1;
}

// GET /api/painel/dados depois de um 200 do POST: o valor volta como foi gravado.
async function conferirLeitura(resposta, campo, valor) {
  const lido = await enviar({ method: 'GET', url: '/api/painel/dados', ...painel() });
  if (lido.statusCode !== 200) return [`GET /painel/dados depois do 200 deu ${lido.statusCode}`];
  const gravado = corpoDe(resposta);
  const falhas = [];
  for (const chave of ['nome', 'telefone']) {
    if (lido.json()[chave] !== gravado[chave]) falhas.push(`GET ${chave} "${lido.json()[chave]}" difere do 200 do POST "${gravado[chave]}"`);
  }
  // Normalização documentada (`contato.js`): nome com espaços colapsados; telefone só dígitos.
  if (campo === 'nome' && gravado.nome !== valor.normalize('NFC').trim().replace(/\s+/g, ' ')) {
    falhas.push(`nome gravado "${gravado.nome}" difere do enviado "${valor}"`);
  }
  return falhas;
}

for (const rota of ROTAS) {
  test(`CA1 ${rota.id}: controle ${rota.controle} e ${rota.campos.length} campo(s) × ${PAYLOADS.length} payloads sem 5xx`, rota.tag ?? TAG, async () => {
    const falhas = [];
    logsGraves();

    const controle = await enviar(await rota.montar());
    contar(rota, controle);
    if (controle.statusCode !== rota.controle) {
      falhas.push(`CONTROLE esperado ${rota.controle}, veio ${controle.statusCode}: ${controle.body}`);
    }
    if (rota.conferirControle && controle.statusCode === rota.controle) falhas.push(...rota.conferirControle(controle));
    falhas.push(...logsGraves().map((f) => `controle: ${f}`));
    assert.deepEqual(falhas, [], 'o caso controle precisa dar o 2xx esperado antes de injetar');

    for (const campo of rota.campos) {
      for (const [rotulo, valor] of PAYLOADS) {
        const onde = `${campo.nome} <- ${rotulo}`;
        const requisicao = await rota.montar();
        aplicar(requisicao, campo, valor);
        let resposta;
        try {
          resposta = await enviar(requisicao);
        } catch (erro) {
          falhas.push(`${onde}: inject lançou ${erro.code ?? erro.name}`);
          continue;
        }
        contar(rota, resposta);
        const doCampo = conferirResposta(resposta, { excecao: rota.excecoes?.[campo.nome], recusado: campo.recusado });
        if (rota.lerDepois && resposta.statusCode === 200 && doCampo.length === 0) {
          doCampo.push(...(await conferirLeitura(resposta, campo.nome, valor)));
        }
        doCampo.push(...logsGraves());
        falhas.push(...doCampo.map((f) => `${onde}: ${f}`));
      }
    }

    // Payload embutido em valor válido: é o que chega ao banco em campo de texto livre. Conta os 2xx.
    let aceitos = 0;
    for (const campo of rota.campos.filter((c) => c.embutir || c.embutidos)) {
      const valores = campo.embutidos ?? PAYLOADS.slice(2).map(([, p]) => campo.embutir(p));
      for (const valor of valores) {
        const onde = `${campo.nome} <- embutido ${JSON.stringify(valor)}`;
        const requisicao = await rota.montar();
        aplicar(requisicao, campo, valor);
        const resposta = await enviar(requisicao);
        contar(rota, resposta);
        if (resposta.statusCode >= 200 && resposta.statusCode < 300) aceitos += 1;
        const doCampo = conferirResposta(resposta, { excecao: rota.excecoes?.[campo.nome] });
        if (rota.lerDepois && resposta.statusCode === 200 && doCampo.length === 0) {
          doCampo.push(...(await conferirLeitura(resposta, campo.nome, valor)));
        }
        doCampo.push(...logsGraves());
        falhas.push(...doCampo.map((f) => `${onde}: ${f}`));
        if (rota.lerDepois && campo.nome === 'nome' && resposta.statusCode !== 200) {
          falhas.push(`${onde}: valor válido embutido deveria ser aceito (200), deu ${resposta.statusCode}: ${resposta.body}`);
        }
      }
    }
    const temEmbutido = rota.campos.some((c) => c.embutir || c.embutidos);
    if (!rota.soRecusa) {
      if (!temEmbutido) falhas.push('rota de texto livre sem campo com payload embutido: declare `embutir` ou `soRecusa` com o motivo');
      else if (aceitos === 0) falhas.push('nenhum 2xx com payload embutido: o SQL/script nunca chegou ao banco');
    }
    assert.deepEqual(falhas, []);
  });
}

// ---------------------------------------------------------------------------
// CA2: caractere de controle onde o valor chega ao banco
// ---------------------------------------------------------------------------

const webhook = (corpo) => enviar({
  method: 'POST', url: '/api/asaas/webhook', headers: { 'asaas-access-token': TOKEN_WEBHOOK }, payload: corpo,
});
const eventoNovo = () => `evt_inj_${randomUUID()}`;

test('CA2 webhook: caso controle com token válido responde 200', TAG, async () => {
  const resposta = await webhook({ id: eventoNovo(), event: 'PAYMENT_CONFIRMED' });
  assert.equal(resposta.statusCode, 200, resposta.body);
  inserido.asaas_webhook_evento += 1;
  assert.deepEqual(resposta.json(), { recebido: true });
});

test('CA2 webhook: event com NUL responde 400 validacao, sem 500 nem log de erro', TAG, async () => {
  logsGraves();
  const resposta = await webhook({ id: eventoNovo(), event: 'PAYMENT_CONFIRMED\u0000' });
  assert.equal(resposta.statusCode, 400, resposta.body);
  assert.equal(resposta.json().erro, 'validacao');
  assert.deepEqual(logsGraves(), []);
});

test('CA2 webhook: payment.externalReference com NUL responde 200 e grava referencia_externa NULL', TAG, async () => {
  logsGraves();
  const id = eventoNovo();
  const resposta = await webhook({ id, event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_inj_2', externalReference: 'pedido:\u0000ficticio' } });
  assert.equal(resposta.statusCode, 200, resposta.body);
  inserido.asaas_webhook_evento += 1;
  const { rows } = await teste.pool.query('SELECT referencia_externa FROM asaas_webhook_evento WHERE asaas_evento_id = $1', [id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].referencia_externa, null);
  assert.deepEqual(logsGraves(), []);
});

test('CA2 webhook: externalReference com SQL e script fica gravada como texto inerte', TAG, async () => {
  const referencia = "x' OR 1=1--<img src=x onerror=alert(1)>";
  const id = eventoNovo();
  const resposta = await webhook({ id, event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_inj_3', externalReference: referencia } });
  assert.equal(resposta.statusCode, 200, resposta.body);
  inserido.asaas_webhook_evento += 1;
  const { rows } = await teste.pool.query('SELECT referencia_externa FROM asaas_webhook_evento WHERE asaas_evento_id = $1', [id]);
  assert.equal(rows[0].referencia_externa, referencia);
});

for (const [rotulo, caractere] of [['NUL', '\u0000'], ['BEL', '\u0007']]) {
  test(`CA2 regressão: dominio.nome do pedido com ${rotulo} responde 400 no formato de erros.js`, TAG, async () => {
    const corpo = corpoPedido();
    corpo.dominio.nome = `exemplo${caractere}.com`;
    const resposta = await enviar({ method: 'POST', url: '/api/pedidos', payload: corpo });
    assert.equal(resposta.statusCode, 400, resposta.body);
    assert.deepEqual(conferirResposta(resposta, {}), []);
  });

  test(`CA2 regressão: dominios_extras[0] com ${rotulo} responde 400 no formato de erros.js`, TAG, async () => {
    const corpo = corpoPedido();
    corpo.dominios_extras = [`extra${caractere}.com`];
    const resposta = await enviar({ method: 'POST', url: '/api/pedidos', payload: corpo });
    assert.equal(resposta.statusCode, 400, resposta.body);
    assert.deepEqual(conferirResposta(resposta, {}), []);
  });

  test(`CA2 regressão: nome da disponibilidade com ${rotulo} responde 400 no formato de erros.js`, TAG, async () => {
    const resposta = await enviar({ method: 'GET', url: '/api/dominios/disponibilidade', query: { nome: `exemplo${caractere}.com.br` } });
    assert.equal(resposta.statusCode, 400, resposta.body);
    assert.deepEqual(conferirResposta(resposta, {}), []);
  });

  test(`CA2 regressão: token do status com ${rotulo} responde o mesmo 404 nao_encontrado do token inexistente`, TAG, async () => {
    const inexistente = await enviar({ method: 'POST', url: '/api/pedidos/status', payload: { token: 'A'.repeat(43) } });
    const comControle = await enviar({ method: 'POST', url: '/api/pedidos/status', payload: { token: `${'A'.repeat(20)}${caractere}${'A'.repeat(22)}` } });
    assert.equal(comControle.statusCode, 404, comControle.body);
    assert.equal(inexistente.statusCode, 404);
    assert.deepEqual(comControle.json(), inexistente.json());
    assert.deepEqual(comControle.json(), { erro: 'nao_encontrado' });
  });
}

// ---------------------------------------------------------------------------
// Cabeçalhos hostis
// ---------------------------------------------------------------------------

for (const [rotulo, valor] of PAYLOADS) {
  test(`CA1 cabeçalho: user-agent com ${rotulo} no login nunca dá 5xx nem log de erro`, TAG, async () => {
    logsGraves();
    const requisicao = await ROTAS.find((r) => r.id === 'POST /api/painel/login').montar();
    requisicao.headers = { ...requisicao.headers, 'user-agent': valor };
    const resposta = await enviar(requisicao);
    assert.deepEqual(conferirResposta(resposta, {}), []);
    assert.deepEqual(logsGraves(), []);
  });

  test(`CA1 cabeçalho: asaas-access-token com ${rotulo} no webhook responde 401, nunca 5xx`, TAG, async () => {
    logsGraves();
    const resposta = await enviar({
      method: 'POST', url: '/api/asaas/webhook', headers: { 'asaas-access-token': valor },
      payload: { id: eventoNovo(), event: 'PAYMENT_CONFIRMED' },
    });
    assert.equal(resposta.statusCode, 401, resposta.body);
    assert.deepEqual(resposta.json(), { erro: 'nao_autorizado' });
    assert.deepEqual(logsGraves(), []);
  });
}

// ---------------------------------------------------------------------------
// Efeito acumulado
// ---------------------------------------------------------------------------

test('CA1 as tabelas pedido, conta_titular e asaas_webhook_evento existem e têm semeado + inserções 2xx', TAG, async () => {
  for (const tabela of Object.keys(semeado)) {
    const { rows } = await teste.pool.query(`SELECT count(*)::int AS n FROM ${tabela}`);
    assert.equal(rows[0].n, semeado[tabela] + inserido[tabela], `${tabela}: semeado ${semeado[tabela]} + inserido ${inserido[tabela]}`);
  }
});

test('CA1 nenhuma entrada de log com level >= 50 em toda a suíte', TAG, async () => {
  const graves = teste.captura.linhas().filter((linha) => linha.level >= 50).map((linha) => `${linha.level}: ${linha.msg}`);
  assert.deepEqual(graves, []);
});

// ---------------------------------------------------------------------------
// Fiação
// ---------------------------------------------------------------------------

before(async () => {
  ctx = criarSessoesTeste();
  await ctx.pronta();
  stub = await criarStubAsaas();
  teste = await construirAppTeste({
    sobrescritasConfig: { corsOrigens: [ORIGEM_PAINEL], painelOrigens: [ORIGEM_PAINEL], asaasWebhookToken: TOKEN_WEBHOOK,
      dnsVerificacaoHabilitado: true },
    asaas: criarClienteAsaas({ baseUrl: stub.baseUrl, apiKey: CHAVE_API, timeoutMs: 2000 }),
    pedidos: { limitador: LIMITADOR },
    painel: { sessoes: ctx.sessoes, limitador: LIMITADOR, trava: ctx.trava, filas: FILAS_FALSAS },
    dominios: { limitador: LIMITADOR, rdap: { consultar: async () => ({ situacao: 'disponivel' }) } },
  });
  hoje = await dias();
  // Fatura do pedido criado; as assinaturas semeadas de cancelamento (`sub_inj_*`) usam o padrão do stub.
  stub.definir('GET /subscriptions/{id}/payments', ({ caminho }) => (
    caminho.includes('sub_inj_') ? undefined : { corpo: { data: [{ invoiceUrl: 'https://stub.test/f/1' }] } }
  ));

  // Contas fixas: titular do painel (dados, resumo, faturas...), login e senha (com hash Argon2).
  titular = await semearContaPainel(teste.pool, { email: EMAIL_PAINEL });
  await semearContaPainel(teste.pool, { email: EMAIL_LOGIN, senha: SENHA });
  contaSenha = await semearContaPainel(teste.pool, { email: EMAIL_SENHA, senha: SENHA });
  semeado.conta_titular += 3;
  await teste.pool.query(
    `UPDATE cliente SET nome = 'Maria da Silva', telefone = '1133334444', documento = $2, tipo_pessoa = 'fisica',
            asaas_cliente_id = 'cus_inj_titular', asaas_contato_confere = true
      WHERE id = $1`,
    [titular.clienteId, CPF_PAINEL],
  );
  stub.semearCliente({
    id: 'cus_inj_titular', documento: CPF_PAINEL, nome: 'Maria da Silva', email: EMAIL_PAINEL,
    externalReference: `cliente:${titular.clienteId}`, notificationDisabled: true,
  });
  cookiePainel = await sessaoDe(titular);
  contaCaixasDns = await semearContaCaixasDns();
  cookieCaixasDns = await sessaoDe(contaCaixasDns);

  // Token de acompanhamento real, do 201 de um pedido (conta como inserção).
  const criado = await teste.app.inject({ method: 'POST', url: '/api/pedidos', payload: corpoPedido() });
  assert.equal(criado.statusCode, 201, `${criado.body} ${JSON.stringify(teste.captura.linhas().filter((l) => l.level >= 50))}`);
  inserido.pedido += 1;
  tokenStatus = criado.json().token;
  logsLidos = teste.captura.linhas().length;
});

after(async () => {
  await teste?.fechar();
  await ctx?.fechar();
  await stub?.fechar();
});
