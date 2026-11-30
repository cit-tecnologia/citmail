/* ── SESSÃO (ADR 0008; CIT-70) ── */
// Origem da página → origem da API. Cópia de assets/checkout.js (paridade por teste): as cópias mudam juntas, e com o
// connect-src da CSP (#57). Fora do mapa (Pages, homologação, 127.0.0.1) o painel volta ao login sem pintar nada.
const ORIGENS_API = Object.freeze({ 'http://localhost:4200': 'http://localhost:4200' });
const SESSAO_TIMEOUT_MS = 15000;
const MSG_RESUMO_FALHA = 'Não foi possível carregar o resumo agora.';

// 429 { erro: 'muitas_tentativas', esperaSegundos } (CIT-78; resumo na CIT-73): minutos arredondados para cima; corpo
// fora do formato, "alguns minutos". Cópia de assets/login.js e assets/definir-senha.js: as três mudam juntas.
function mensagemLimite(espera) {
  if (!Number.isInteger(espera) || espera < 1 || espera > 3600) return 'Muitas tentativas. Tente de novo em alguns minutos.';
  const minutos = Math.max(1, Math.ceil(espera / 60));
  return `Muitas tentativas. Tente de novo em ${minutos} ${minutos === 1 ? 'minuto' : 'minutos'}.`;
}

function origemApi() {
  return Object.prototype.hasOwnProperty.call(ORIGENS_API, location.origin) ? ORIGENS_API[location.origin] : null;
}

// Regra da URL de fatura do Asaas. Cópia de api/src/pedidos/fatura.js, assets/checkout.js e assets/pedido.js (paridade
// por teste, api/test/fatura-paridade.test.js): as quatro mudam juntas.
const HOSTS_FATURA = Object.freeze(['www.asaas.com', 'sandbox.asaas.com']);

function urlFaturaSegura(url) {
  if (typeof url !== 'string') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !HOSTS_FATURA.includes(u.hostname) || u.port !== '' || u.username !== '' || u.password !== '') return null;
  return u.href;
}

const origem = origemApi();
if (!origem) location.replace('login.html');

/* ── NAVIGATION ── */
const SECTION_TITLES = {
  dashboard: 'Dashboard',
  financeiro: 'Financeiro',
};

function navigate(id) {
  if (!Object.prototype.hasOwnProperty.call(SECTION_TITLES, id)) return;
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('sec-' + id).classList.add('active');
  const navItem = document.querySelector(`.nav-item[data-section="${id}"]`);
  if (navItem) navItem.classList.add('active');
  document.getElementById('topbarTitle').textContent = SECTION_TITLES[id] || id;
  if (id === 'financeiro' && !faturasCarregadas) carregarFaturas();
  closeSidebar();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ── SIDEBAR (mobile) ── */
function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('sidebarBackdrop').classList.toggle('open');
}
function closeSidebar() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarBackdrop').classList.remove('open');
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeSidebar();
});

/* ── ESCAPE de texto em HTML montado por innerHTML ── */
function esc(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ── TOAST ── */
function showToast(msg, type = 'info') {
  const icons = { success: 'circle-check', error: 'circle-x', info: 'info' };
  const wrap = document.getElementById('toastWrap');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<svg class="icon" aria-hidden="true"><use href="assets/icons.svg#${icons[type]}"></use></svg><span>${esc(msg)}</span>`;
  wrap.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity .3s';
    setTimeout(() => toast.remove(), 300);
  }, 3800);
}

/* ── USUÁRIO DA SESSÃO (só por textContent) ── */
function preencherUsuario(email) {
  const inicial = (Array.from(email)[0] || '').toUpperCase();
  document.getElementById('painelEmail').textContent = email;
  document.getElementById('sidebarName').textContent = email;
  document.getElementById('sidebarInitials').textContent = inicial;
  document.getElementById('topbarAvatar').textContent = inicial;
}

// Esconde o painel e apaga o e-mail, o resumo e as faturas: estado de antes de GET /sessao responder 200. As gerações
// sobem para a resposta de uma consulta ainda pendente ser descartada (corrida e bfcache).
function ocultarPainel() {
  document.body.classList.add('sessao-pendente');
  preencherUsuario('');
  geracaoResumo++;
  consultandoResumo = false;
  document.getElementById('btnResumoTentar').disabled = false;
  limparResumo();
  document.getElementById('resumoErro').hidden = true;
  geracaoFaturas++;
  consultandoFaturas = false;
  faturasCarregadas = false;
  document.getElementById('faturasTentar').disabled = false;
  limparFaturas();
  document.getElementById('faturasIndisponivel').hidden = true;
}

// setTimeout + abort (e não AbortSignal.timeout) para o page.clock dos testes controlar o prazo.
async function chamarApi(caminho, opcoes) {
  const controlador = new AbortController();
  const prazo = setTimeout(() => controlador.abort(), SESSAO_TIMEOUT_MS);
  let status = 0;
  let dados = null;
  try {
    const r = await fetch(`${origem}${caminho}`, { ...opcoes, credentials: 'include', cache: 'no-store', signal: controlador.signal });
    status = r.status;
    // O corpo só é lido no 200 e no 429 (espera do limite).
    dados = status === 200 || status === 429 ? await r.json().catch(() => null) : null;
  } catch {
    status = 0;
  } finally {
    clearTimeout(prazo);
  }
  return { status, dados };
}

// GET /api/painel/sessao: 200 mostra o painel; 401 volta ao login; demais respostas e rede, tela de erro.
let consultandoSessao = false;
async function carregarSessao() {
  if (consultandoSessao) return;
  consultandoSessao = true;
  ocultarPainel();
  document.getElementById('painelErro').classList.add('is-hidden');
  const { status, dados } = await chamarApi('/api/painel/sessao', { method: 'GET' });
  consultandoSessao = false;
  if (status === 200 && dados && typeof dados.email === 'string' && dados.email !== '') {
    preencherUsuario(dados.email);
    document.body.classList.remove('sessao-pendente');
    carregarResumo();
    // bfcache: a seção Financeiro aberta na volta recarrega as faturas apagadas no pagehide.
    if (document.getElementById('sec-financeiro').classList.contains('active') && !faturasCarregadas) carregarFaturas();
    return;
  }
  if (status === 401) {
    location.replace('login.html');
    return;
  }
  document.getElementById('painelErro').classList.remove('is-hidden');
}

/* ── RESUMO DO DASHBOARD (CIT-73) ── */
// Cópia dos rótulos de api/src/pedidos/estados.js (paridade por teste): as duas mudam juntas.
const ROTULOS_PAINEL = Object.freeze({
  contas: Object.freeze({ '5gb': 'Conta 5 GB', '25gb': 'Conta 25 GB', '50gb': 'Conta 50 GB' }),
  addons: Object.freeze({
    talk: 'Talk',
    backup90: 'Backup 90 dias',
    backup365: 'Backup 365 dias',
    grupoEmail: 'Grupo de E-mail',
  }),
  skybox: Object.freeze({ '50gb': 'Skybox 50 GB', '100gb': 'Skybox 100 GB', '1tb': 'Skybox 1 TB' }),
});
const TIPOS_CONTA = ['5gb', '25gb', '50gb'];
const EM_USO_PENDENTE = 'disponível após a ativação das caixas';
const CONTATO_COMERCIAL = 'mailto:comercial@citmail.com.br';

// Texto, classe do alerta e ação por estado; `ativa` não mostra alerta.
const ALERTAS_ESTADO = Object.freeze({
  em_ativacao: { classe: 'alert-blue', icone: 'info', texto: 'Estamos ativando seu serviço. As caixas aparecem aqui assim que estiverem prontas.' },
  dominio_pendente: { classe: 'alert-blue', icone: 'info', texto: 'O pagamento do domínio ainda não foi confirmado.' },
  suspensa: { classe: 'alert-error', icone: 'circle-alert', texto: 'Sua conta está suspensa.', acao: { texto: 'Falar com o comercial', href: CONTATO_COMERCIAL } },
  sem_servico: { classe: 'alert-blue', icone: 'info', texto: 'Você ainda não tem um serviço ativo.', acao: { texto: 'Contratar o CITMail', href: 'checkout.html' } },
});
const ESTADOS_RESUMO = new Set(['ativa', ...Object.keys(ALERTAS_ESTADO)]);

let geracaoResumo = 0;
let consultandoResumo = false;

const formatoReais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
function formatarReais(centavos) {
  return formatoReais.format(centavos / 100).replace(/[  ]/g, ' ');
}

// AAAA-MM-DD → DD/MM/AAAA sem Date (new Date('2026-12-10') cairia em 09/12 no fuso do Brasil).
function formatarData(iso) {
  const m = typeof iso === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  return m ? `${m[3]}/${m[2]}/${m[1]}` : null;
}

function inteiroNaoNegativo(v) {
  return Number.isInteger(v) && v >= 0;
}

function definirTexto(id, texto) {
  const el = document.getElementById(id);
  el.textContent = texto || '';
  el.hidden = !texto;
}

// Esconde os cartões e o alerta e apaga o que foi pintado: a cópia do bfcache não guarda dados do cliente.
function limparResumo() {
  document.getElementById('resumo').hidden = true;
  document.getElementById('alertaEstado').hidden = true;
  document.getElementById('alertaEstadoTexto').textContent = '';
  document.getElementById('alertaEstadoAcaoLugar').textContent = '';
  ['resumoDominio', 'resumoExtras', 'resumoDominioVence', 'faturaValor', 'faturaVencimento', 'faturaStatus'].forEach(id => {
    document.getElementById(id).textContent = '';
  });
  document.querySelectorAll('#cardContas .resumo-linha .contratadas, #cardContas .resumo-linha .em-uso').forEach(el => {
    el.textContent = '';
  });
  document.getElementById('resumoAddons').textContent = '';
}

function pintarAlerta(estado, dominio) {
  const alerta = document.getElementById('alertaEstado');
  const cfg = ALERTAS_ESTADO[estado];
  if (!cfg) return;
  alerta.classList.remove('alert-blue', 'alert-error');
  alerta.classList.add(cfg.classe);
  document.getElementById('alertaEstadoIcone').setAttribute('href', `assets/icons.svg#${cfg.icone}`);
  document.getElementById('alertaEstadoTexto').textContent = cfg.texto;
  let acao = cfg.acao;
  let nota = null;
  if (estado === 'dominio_pendente') {
    const url = urlFaturaSegura(dominio ? dominio.fatura_dominio_url : null);
    if (url) acao = { texto: 'Pagar o domínio', href: url, externo: true };
    else nota = 'A fatura do domínio foi enviada por e-mail.';
  }
  const lugar = document.getElementById('alertaEstadoAcaoLugar');
  if (acao) {
    const a = document.createElement('a');
    a.id = 'alertaEstadoAcao';
    a.href = acao.href;
    a.textContent = acao.texto;
    if (acao.externo) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    lugar.appendChild(a);
  } else if (nota) {
    const span = document.createElement('span');
    span.id = 'alertaEstadoAcao';
    span.textContent = nota;
    lugar.appendChild(span);
  }
  alerta.hidden = false;
}

function pintarDominio(dominio) {
  const card = document.getElementById('cardDominio');
  if (!dominio || typeof dominio.principal !== 'string') {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  document.getElementById('resumoDominio').textContent = dominio.principal;
  const extras = inteiroNaoNegativo(dominio.extras) ? dominio.extras : 0;
  definirTexto('resumoExtras', extras === 0 ? '' : extras === 1 ? '+ 1 domínio extra' : `+ ${extras} domínios extras`);
  const vence = formatarData(dominio.vencimento);
  definirTexto('resumoDominioVence', vence ? `Vence em ${vence}` : '');
}

function pintarContas(contas) {
  TIPOS_CONTA.forEach(tipo => {
    const linha = document.querySelector(`#cardContas .resumo-linha[data-tipo="${tipo}"]`);
    const item = contas && contas[tipo] ? contas[tipo] : {};
    linha.querySelector('.rotulo').textContent = ROTULOS_PAINEL.contas[tipo];
    linha.querySelector('.contratadas').textContent = String(inteiroNaoNegativo(item.contratadas) ? item.contratadas : 0);
    linha.querySelector('.em-uso').textContent = inteiroNaoNegativo(item.em_uso) ? String(item.em_uso) : EM_USO_PENDENTE;
  });
}

function pintarAddons(addons) {
  const lista = document.getElementById('resumoAddons');
  lista.textContent = '';
  (Array.isArray(addons) ? addons : []).forEach(a => {
    if (!a || !Number.isInteger(a.quantidade) || a.quantidade < 1) return;
    const rotulo = a.chave === 'skybox'
      ? (Object.prototype.hasOwnProperty.call(ROTULOS_PAINEL.skybox, a.plano) ? ROTULOS_PAINEL.skybox[a.plano] : null)
      : (Object.prototype.hasOwnProperty.call(ROTULOS_PAINEL.addons, a.chave) ? ROTULOS_PAINEL.addons[a.chave] : null);
    if (!rotulo) return;
    const li = document.createElement('li');
    li.className = 'resumo-linha';
    li.textContent = `${rotulo} × ${a.quantidade}`;
    lista.appendChild(li);
  });
  lista.hidden = lista.children.length === 0;
  document.getElementById('resumoSemAddons').hidden = lista.children.length > 0;
}

function pintarFatura(fatura) {
  const disponivel = fatura.disponivel === true;
  const vencimento = formatarData(fatura.vencimento);
  const temCobranca = disponivel && inteiroNaoNegativo(fatura.valor_centavos) && vencimento !== null;
  document.getElementById('faturaIndisponivel').hidden = disponivel;
  document.getElementById('faturaNenhuma').hidden = !disponivel || temCobranca;
  document.getElementById('faturaDados').hidden = !temCobranca;
  if (!temCobranca) return;
  document.getElementById('faturaValor').textContent = formatarReais(fatura.valor_centavos);
  document.getElementById('faturaVencimento').textContent = vencimento;
  const status = document.getElementById('faturaStatus');
  const vencida = fatura.status === 'vencida';
  status.textContent = vencida ? 'Vencida' : 'Em aberto';
  status.classList.toggle('is-vencida', vencida);
}

function resumoValido(d) {
  return !!d && typeof d === 'object' && ESTADOS_RESUMO.has(d.estado)
    && !!d.contas && typeof d.contas === 'object' && Array.isArray(d.addons)
    && !!d.fatura && typeof d.fatura === 'object';
}

function pintarResumo(d) {
  const semServico = d.estado === 'sem_servico';
  pintarAlerta(d.estado, d.dominio);
  pintarDominio(semServico ? null : d.dominio);
  pintarContas(d.contas);
  pintarAddons(d.addons);
  document.getElementById('cardContas').hidden = semServico;
  document.getElementById('cardAddons').hidden = semServico;
  pintarFatura(d.fatura);
  document.getElementById('resumo').hidden = false;
}

// GET /api/painel/resumo, só depois do 200 da sessão: 200 pinta os cartões; 401 volta ao login; demais respostas e
// rede, #resumoErro sem esconder o resto do painel. Resposta de geração antiga é descartada.
async function carregarResumo() {
  if (consultandoResumo) return;
  consultandoResumo = true;
  const geracao = ++geracaoResumo;
  const btn = document.getElementById('btnResumoTentar');
  btn.disabled = true;
  limparResumo();
  const { status, dados } = await chamarApi('/api/painel/resumo', { method: 'GET' });
  if (geracao !== geracaoResumo) return;
  consultandoResumo = false;
  btn.disabled = false;
  if (status === 200 && resumoValido(dados)) {
    document.getElementById('resumoErro').hidden = true;
    document.getElementById('resumoErroMsg').textContent = MSG_RESUMO_FALHA;
    pintarResumo(dados);
    return;
  }
  if (status === 401) {
    ocultarPainel();
    location.replace('login.html');
    return;
  }
  document.getElementById('resumoErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_RESUMO_FALHA;
  document.getElementById('resumoErro').hidden = false;
}

/* ── FATURAS (CIT-86) ── */
const MSG_FATURAS_FALHA = 'Não foi possível consultar as faturas agora.';
const ROTULOS_ESTADO_FATURA = Object.freeze({
  paga: 'Paga',
  pendente: 'Pendente',
  vencida: 'Vencida',
  estornada: 'Estornada',
  em_processamento: 'Em processamento',
});
const ESTADOS_PAGAVEIS = new Set(['pendente', 'vencida']);

let geracaoFaturas = 0;
let consultandoFaturas = false;
let faturasCarregadas = false;   // uma carga por exibição do painel; "Tentar novamente" recarrega

// Apaga a lista e as notas: a cópia do bfcache não guarda dados do cliente.
function limparFaturas() {
  document.getElementById('faturasLista').textContent = '';
  ['faturasLista', 'faturasCabecalho', 'faturasCarregando', 'faturasVazia', 'faturasExcesso', 'faturasMaisAntigas'].forEach(id => {
    document.getElementById(id).hidden = true;
  });
}

function campoFatura(rotulo, campo, texto) {
  const div = document.createElement('div');
  div.className = 'fatura-campo';
  const r = document.createElement('span');
  r.className = 'fatura-rotulo';
  r.textContent = rotulo;
  const v = document.createElement('span');
  v.className = 'fatura-valor';
  v.dataset.campo = campo;
  v.textContent = texto;
  div.append(r, v);
  return div;
}

function linkFatura(classe, texto, url) {
  const a = document.createElement('a');
  a.className = `btn fatura-acao ${classe}`;
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = texto;
  return a;
}

// Item fora do formato → null (ignorado). Tudo por textContent; link só com estado pagável/pago e URL aprovada.
function criarItemFatura(f) {
  if (!f || typeof f !== 'object') return null;
  const emissao = formatarData(f.emissao);
  const vencimento = formatarData(f.vencimento);
  if (!emissao || !vencimento || typeof f.descricao !== 'string' || f.descricao === ''
    || !inteiroNaoNegativo(f.valor_centavos) || !Object.prototype.hasOwnProperty.call(ROTULOS_ESTADO_FATURA, f.estado)) return null;

  const li = document.createElement('li');
  li.className = 'fatura-item';
  li.append(
    campoFatura('Emissão', 'data', emissao),
    campoFatura('Descrição', 'descricao', f.descricao),
    campoFatura('Valor', 'valor', formatarReais(f.valor_centavos)),
    campoFatura('Vencimento', 'vencimento', vencimento),
  );

  const estado = campoFatura('Estado', 'estado', ROTULOS_ESTADO_FATURA[f.estado]);
  const status = estado.querySelector('[data-campo="estado"]');
  status.classList.add('fatura-status', `is-${f.estado}`);
  const pagoEm = f.estado === 'paga' ? formatarData(f.pago_em) : null;
  if (pagoEm) {
    const nota = document.createElement('span');
    nota.className = 'fatura-pago-em';
    nota.dataset.campo = 'pago-em';
    nota.textContent = `Paga em ${pagoEm}`;
    estado.appendChild(nota);
  }
  li.appendChild(estado);

  const acoes = document.createElement('div');
  acoes.className = 'fatura-acoes';
  if (ESTADOS_PAGAVEIS.has(f.estado)) {
    const pagar = urlFaturaSegura(f.pagar_url);
    const boleto = urlFaturaSegura(f.boleto_url);
    if (pagar) acoes.appendChild(linkFatura('fatura-pagar', 'Pagar', pagar));
    if (boleto) acoes.appendChild(linkFatura('fatura-boleto', 'Boleto', boleto));
  } else if (f.estado === 'paga') {
    const comprovante = urlFaturaSegura(f.comprovante_url);
    if (comprovante) acoes.appendChild(linkFatura('fatura-comprovante', 'Comprovante', comprovante));
  }
  li.appendChild(acoes);
  return li;
}

function pintarFaturas(d) {
  if (d.excesso === true) {
    document.getElementById('faturasExcesso').hidden = false;
    return;
  }
  const lista = document.getElementById('faturasLista');
  d.faturas.forEach(f => {
    const li = criarItemFatura(f);
    if (li) lista.appendChild(li);
  });
  const vazia = lista.children.length === 0;
  document.getElementById('faturasVazia').hidden = !vazia;
  lista.hidden = vazia;
  document.getElementById('faturasCabecalho').hidden = vazia;
  document.getElementById('faturasMaisAntigas').hidden = d.ha_mais_antigas !== true;
}

// GET /api/painel/faturas, só ao abrir a seção Financeiro: 200 pinta a lista; 401 volta ao login; demais respostas e
// rede, #faturasIndisponivel sem afetar o dashboard. Resposta de geração antiga é descartada.
async function carregarFaturas() {
  if (consultandoFaturas) return;
  consultandoFaturas = true;
  faturasCarregadas = true;
  const geracao = ++geracaoFaturas;
  const btn = document.getElementById('faturasTentar');
  const erro = document.getElementById('faturasIndisponivel');
  btn.disabled = true;
  limparFaturas();
  document.getElementById('faturasCarregando').hidden = !erro.hidden;
  const { status, dados } = await chamarApi('/api/painel/faturas', { method: 'GET' });
  if (geracao !== geracaoFaturas) return;
  consultandoFaturas = false;
  btn.disabled = false;
  document.getElementById('faturasCarregando').hidden = true;
  if (status === 200 && dados && typeof dados === 'object' && Array.isArray(dados.faturas)) {
    erro.hidden = true;
    document.getElementById('faturasErroMsg').textContent = MSG_FATURAS_FALHA;
    pintarFaturas(dados);
    return;
  }
  if (status === 401) {
    ocultarPainel();
    location.replace('login.html');
    return;
  }
  document.getElementById('faturasErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_FATURAS_FALHA;
  erro.hidden = false;
}

// POST /api/painel/logout: 204 volta ao login; 403, 5xx ou rede mantêm o painel com um aviso.
let saindo = false;
async function sair() {
  if (saindo) return;
  saindo = true;
  const btn = document.getElementById('btnSair');
  btn.disabled = true;
  const { status } = await chamarApi('/api/painel/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (status === 204) {
    ocultarPainel();
    location.replace('login.html');
    return;
  }
  saindo = false;
  btn.disabled = false;
  showToast('Não foi possível sair. Tente novamente.', 'error');
}

/* ================================================================
   VÍNCULOS — sem handler inline, por causa da CSP.
================================================================ */
document.querySelectorAll('.nav-item[data-section]').forEach(el => {
  el.addEventListener('click', e => navigate(e.currentTarget.dataset.section));
});
document.getElementById('sidebarToggle').addEventListener('click', () => toggleSidebar());
document.getElementById('sidebarBackdrop').addEventListener('click', () => closeSidebar());
document.getElementById('btnSair').addEventListener('click', () => sair());
document.getElementById('btnPainelTentar').addEventListener('click', () => carregarSessao());
document.getElementById('btnResumoTentar').addEventListener('click', () => carregarResumo());
document.getElementById('faturasTentar').addEventListener('click', () => carregarFaturas());

if (origem) {
  carregarSessao();
  // bfcache: a cópia guardada sai sem o e-mail, o resumo nem as faturas e, ao voltar, a sessão é consultada de novo.
  // (consultandoSessao volta a false para o pageshow reconsultar mesmo com o fetch da ida ainda pendente)
  window.addEventListener('pagehide', () => { consultandoSessao = false; ocultarPainel(); });
  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    saindo = false;
    document.getElementById('btnSair').disabled = false;
    carregarSessao();
  });
}
