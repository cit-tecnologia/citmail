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

const origem = origemApi();
if (!origem) location.replace('login.html');

/* ── NAVIGATION ── */
const SECTION_TITLES = {
  dashboard: 'Dashboard',
};

function navigate(id) {
  if (!Object.prototype.hasOwnProperty.call(SECTION_TITLES, id)) return;
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('sec-' + id).classList.add('active');
  const navItem = document.querySelector(`.nav-item[data-section="${id}"]`);
  if (navItem) navItem.classList.add('active');
  document.getElementById('topbarTitle').textContent = SECTION_TITLES[id] || id;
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

// Esconde o painel e apaga o e-mail e o resumo: estado de antes de GET /sessao responder 200. A geração sobe para
// a resposta de uma consulta do resumo ainda pendente ser descartada (corrida e bfcache).
function ocultarPainel() {
  document.body.classList.add('sessao-pendente');
  preencherUsuario('');
  geracaoResumo++;
  consultandoResumo = false;
  document.getElementById('btnResumoTentar').disabled = false;
  limparResumo();
  document.getElementById('resumoErro').hidden = true;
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
    const url = dominio && typeof dominio.fatura_dominio_url === 'string' ? dominio.fatura_dominio_url : '';
    if (/^https:\/\//.test(url)) acao = { texto: 'Pagar o domínio', href: url, externo: true };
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

if (origem) {
  carregarSessao();
  // bfcache: a cópia guardada sai sem o e-mail nem o resumo e, ao voltar, a sessão é consultada de novo.
  // (consultandoSessao volta a false para o pageshow reconsultar mesmo com o fetch da ida ainda pendente)
  window.addEventListener('pagehide', () => { consultandoSessao = false; ocultarPainel(); });
  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    saindo = false;
    document.getElementById('btnSair').disabled = false;
    carregarSessao();
  });
}
