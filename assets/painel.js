/* ── SESSÃO (ADR 0008; CIT-70) ── */
// Origem da página → origem da API. Cópia de assets/checkout.js (paridade por teste): as cópias mudam juntas, e com o
// connect-src da CSP (#57). Fora do mapa (homologação, 127.0.0.1) o painel volta ao login sem pintar nada.
// staging (teste fechado da produção, CIT-488): a API responde em /api da mesma origem, atrás do Cloudflare Access.
const ORIGENS_API = Object.freeze({
  'http://localhost:4200': 'http://localhost:4200',
  'https://staging.citmail.com.br': 'https://staging.citmail.com.br',
});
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
  emails: 'E-mails',
  financeiro: 'Financeiro',
  dados: 'Dados cadastrais',
  cancelamento: 'Cancelamento',
  dns: 'DNS',
  configuracoes: 'Configurações',
};
const secaoValida = id => typeof id === 'string' && Object.prototype.hasOwnProperty.call(SECTION_TITLES, id);

// Retorno do login à seção (CIT-345): `{ s: <id>, t: <ms> }` no sessionStorage, só com id de SECTION_TITLES (nunca
// URL); vale por 10 min e é removido no 200 da sessão, usado ou não.
const CHAVE_DESTINO = 'citmail.painel.destino';
const PRAZO_DESTINO_MS = 10 * 60 * 1000;
function secaoDoHash() {
  const id = location.hash.slice(1);
  return secaoValida(id) ? id : null;
}
function secaoAtiva() {
  const ativa = document.querySelector('.section.active');
  return ativa ? ativa.id.replace(/^sec-/, '') : null;
}
// CIT-355: hash que o modo restrito ignorou não vira destino; volta a valer no 200 completo da sessão.
let hashDoRestrito = false;
function irParaLogin() {
  const s = (hashDoRestrito ? null : secaoDoHash()) || secaoAtiva();
  try {
    if (secaoValida(s)) sessionStorage.setItem(CHAVE_DESTINO, JSON.stringify({ s, t: Date.now() }));
  } catch { /* sem sessionStorage, o login volta ao Dashboard */ }
  location.replace('login.html');
}
// Lê e sempre remove a chave; destino só dentro do prazo.
function consumirDestino() {
  let destino = null;
  try {
    const d = JSON.parse(sessionStorage.getItem(CHAVE_DESTINO));
    const idade = Date.now() - d?.t;
    if (d && secaoValida(d.s) && Number.isFinite(idade) && idade >= 0 && idade <= PRAZO_DESTINO_MS) destino = d.s;
  } catch { /* chave corrompida: ignorada */ }
  try { sessionStorage.removeItem(CHAVE_DESTINO); } catch { /* sem sessionStorage */ }
  return destino;
}

function navigate(id) {
  // CIT-355: no modo restrito nenhuma seção abre (nem por clique, nem por hash).
  if (!secaoValida(id) || document.body.classList.contains('modo-restrito')) return;
  history.replaceState(null, '', `#${id}`);
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById('sec-' + id).classList.add('active');
  const navItem = document.querySelector(`.nav-item[data-section="${id}"]`);
  if (navItem) navItem.classList.add('active');
  document.getElementById('topbarTitle').textContent = SECTION_TITLES[id] || id;
  if (id === 'emails' && !caixasCarregadas) carregarCaixas();
  if (id === 'financeiro' && !faturasCarregadas) carregarFaturas();
  if (id === 'dns' && !dnsCarregado) carregarDns();
  if (id === 'dados') abrirDados();
  if (id === 'cancelamento') abrirCancelamento();
  if (id === 'configuracoes') carregarExclusao();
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

// Esconde o painel e apaga o e-mail, o resumo, as caixas e as faturas: estado de antes de GET /sessao responder 200. As gerações
// sobem para a resposta de uma consulta ainda pendente ser descartada (corrida e bfcache).
function ocultarPainel() {
  document.body.classList.add('sessao-pendente');
  preencherUsuario('');
  // CIT-355: sai do modo restrito; o próximo 200 da sessão decide o modo de novo.
  document.body.classList.remove('modo-restrito');
  document.querySelectorAll('.sidebar-nav .nav-item').forEach(n => { n.hidden = false; });
  document.getElementById('sec-suspensao').classList.remove('active');
  geracaoSuspensao++;
  consultandoSuspensao = false;
  document.getElementById('btnSuspensaoTentar').disabled = false;
  limparSuspensao();
  geracaoResumo++;
  consultandoResumo = false;
  document.getElementById('btnResumoTentar').disabled = false;
  limparResumo();
  document.getElementById('resumoErro').hidden = true;
  geracaoCaixas++;
  consultandoCaixas = false;
  caixasCarregadas = false;
  document.getElementById('btnTentarCaixas').disabled = false;
  limparCaixas();
  fecharSenhaCaixa(false);
  fecharExcluirCaixa(false);
  document.getElementById('emailsErro').hidden = true;
  geracaoFaturas++;
  consultandoFaturas = false;
  faturasCarregadas = false;
  document.getElementById('faturasTentar').disabled = false;
  limparFaturas();
  document.getElementById('faturasIndisponivel').hidden = true;
  geracaoDados++;
  consultandoDados = false;
  enviandoDados = false;
  dadosCarregados = false;
  document.getElementById('dadosTentar').disabled = false;
  document.getElementById('dadosSalvar').disabled = false;
  ['dadosCarregando', 'dadosIndisponivel', 'dadosAviso'].forEach(id => { document.getElementById(id).hidden = true; });
  // Formulário sujo fica (a volta do bfcache não o sobrescreve); limpo, é apagado como o resto.
  if (!dadosSujo()) limparDados();
  geracaoCancelamento++;
  consultandoCancelamento = false;
  enviandoCancelamento = false;
  cancelamentoCarregado = false;
  document.getElementById('cancelamento-tentar').disabled = false;
  document.getElementById('cancelamento-confirmar').disabled = false;
  ['cancelamento-carregando', 'cancelamento-indisponivel', 'cancelamento-aviso'].forEach(id => { document.getElementById(id).hidden = true; });
  limparCancelamentoAberto();
  // Mesma regra dos dados: formulário preenchido fica (a volta do bfcache não o apaga); vazio, a seção é apagada.
  if (!cancelamentoSujo()) limparCancelamento();
  geracaoExclusao++;
  consultandoExclusao = false;
  enviandoExclusao = false;
  fecharDialogoExclusao(null);
  document.getElementById('exclusao-tentar').disabled = false;
  ['exclusao-carregando', 'exclusao-indisponivel'].forEach(id => { document.getElementById(id).hidden = true; });
  limparExclusao();
  geracaoDns++;
  consultandoDns = false;
  dnsCarregado = false;
  document.getElementById('btnTentarDns').disabled = false;
  limparDns();
  document.getElementById('dnsErro').hidden = true;
  liberarVerificarDns();
}

// setTimeout + abort (e não AbortSignal.timeout) para o page.clock dos testes controlar o prazo.
async function chamarApi(caminho, opcoes, prazoMs = SESSAO_TIMEOUT_MS) {
  const controlador = new AbortController();
  const prazo = setTimeout(() => controlador.abort(), prazoMs);
  let status = 0;
  let dados = null;
  try {
    const r = await fetch(`${origem}${caminho}`, { ...opcoes, credentials: 'include', cache: 'no-store', signal: controlador.signal });
    status = r.status;
    // O corpo só é lido no 200 e no 201, no 400, no 403, no 404, no 409, no 422 e no 502 (código do erro) e no 429 (espera do limite). 403 ou
    // 502 de proxy com HTML vira null (não é conta suspensa).
    dados = [200, 201, 400, 403, 404, 409, 422, 429, 502].includes(status) ? await r.json().catch(() => null) : null;
  } catch {
    status = 0;
  } finally {
    clearTimeout(prazo);
  }
  return { status, dados };
}

// CIT-355: 403 { erro: 'conta_suspensa' } de qualquer seção (conta suspensa no meio da sessão) reconsulta a sessão, que
// entra no modo restrito. Chamado depois do teste de geração e antes do ramo do 401.
// A flag barra o laço 403 → sessão completa → resumo → 403: com ela ligada, só o modo restrito é aceito; completo vira a
// tela de erro. Sai no modo restrito e nas consultas do usuário (carga inicial, Tentar de novo, pageshow).
let reconsultaPorSuspensao = false;
function contaSuspensa(status, dados) {
  if (status !== 403 || dados?.erro !== 'conta_suspensa') return false;
  reconsultaPorSuspensao = true;
  carregarSessao();
  return true;
}

// GET /api/painel/sessao: 200 mostra o painel (modo restrito ou completo); 401 volta ao login; demais respostas e rede,
// tela de erro.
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
    // CIT-345: hash válido vence a chave do retorno do login; a chave sai sempre. Só depois do 200, nunca antes.
    const destinoLogin = consumirDestino();
    // CIT-355: modo restrito antes dos ramos de bfcache; hash e chave ignorados, nenhuma carga de seção. `modo` ausente
    // ou desconhecido vale como completo (API antiga; quem bloqueia é o servidor).
    if (dados.modo === 'restrito') {
      reconsultaPorSuspensao = false;
      entrarModoRestrito();
      return;
    }
    if (reconsultaPorSuspensao) {
      document.body.classList.add('sessao-pendente');
      document.getElementById('painelErro').classList.remove('is-hidden');
      return;
    }
    // Saída do modo restrito: menu de volta e #sec-suspensao fechada antes de navegar.
    hashDoRestrito = false;
    document.body.classList.remove('modo-restrito');
    document.querySelectorAll('.sidebar-nav .nav-item').forEach(n => { n.hidden = false; });
    document.getElementById('sec-suspensao').classList.remove('active');
    carregarResumo();
    const destino = secaoDoHash() || destinoLogin;
    // Volta do modo restrito (nenhuma seção ativa): sem destino, cai no Dashboard.
    if ((destino && destino !== secaoAtiva()) || !secaoValida(secaoAtiva())) {
      navigate(destino || 'dashboard');
      return;
    }
    // bfcache: a seção DNS aberta na volta recarrega os registros apagados no pagehide.
    if (document.getElementById('sec-dns').classList.contains('active') && !dnsCarregado) carregarDns();
    // bfcache: a seção E-mails ou Financeiro aberta na volta recarrega a lista apagada no pagehide.
    if (document.getElementById('sec-emails').classList.contains('active') && !caixasCarregadas) carregarCaixas();
    // bfcache: a seção Financeiro aberta na volta recarrega as faturas apagadas no pagehide.
    if (document.getElementById('sec-financeiro').classList.contains('active') && !faturasCarregadas) carregarFaturas();
    if (document.getElementById('sec-dados').classList.contains('active')) abrirDados();
    if (document.getElementById('sec-cancelamento').classList.contains('active')) abrirCancelamento();
    if (document.getElementById('sec-configuracoes').classList.contains('active')) carregarExclusao();
    return;
  }
  if (status === 401) {
    irParaLogin();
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

// Texto, classe do alerta e ação por estado; `ativa` não mostra alerta.
const ALERTAS_ESTADO = Object.freeze({
  em_ativacao: { classe: 'alert-blue', icone: 'info', texto: 'Estamos ativando seu serviço. As caixas aparecem aqui assim que estiverem prontas.' },
  dominio_pendente: { classe: 'alert-blue', icone: 'info', texto: 'O pagamento do domínio ainda não foi confirmado.' },
  // CIT-355: defesa (a API não devolve resumo de conta suspensa); sem link, só a nota.
  suspensa: { classe: 'alert-error', icone: 'circle-alert', texto: 'Sua conta está suspensa.', nota: 'Recarregue a página para ver as faturas.' },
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
  let nota = cfg.nota || null;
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
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('resumoErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_RESUMO_FALHA;
  document.getElementById('resumoErro').hidden = false;
}

/* ── CAIXAS DE E-MAIL (CIT-81) ── */
const MSG_CAIXAS_FALHA = 'Não foi possível carregar as caixas agora.';
const ROTULOS_TAMANHO_CAIXA = Object.freeze({ '5gb': '5 GB', '25gb': '25 GB', '50gb': '50 GB' });
const ROTULOS_ESTADO_CAIXA = Object.freeze({
  ativa: 'Ativa', suspensa: 'Suspensa', criando: 'Criando…', excluindo: 'Excluindo…', nao_criada: 'Não criada',
});
const CLASSES_ESTADO_CAIXA = Object.freeze({
  suspensa: 'is-suspensa', criando: 'is-andamento', excluindo: 'is-andamento', nao_criada: 'is-falha',
});
// CIT-84: por que a caixa não foi criada (`motivo` da API).
const MSG_NAO_CRIADA = 'Não foi possível criar a caixa.';
const MOTIVOS_NAO_CRIADA = Object.freeze({
  caixa_existente: 'Este endereço já existe no serviço de e-mail. Escolha outro nome.',
  sem_licenca: 'Não há caixa deste tamanho disponível agora. Fale com o suporte.',
  valor_mudou: 'O valor mudou antes da criação. Nada foi cobrado; crie a caixa de novo.',
  conta_indisponivel: 'A assinatura não permite criar caixas agora. Fale com o suporte.',
  cobranca_recusada: 'O ajuste da cobrança foi recusado. Tente de novo mais tarde.',
  servico_recusou: 'O serviço de e-mail recusou a criação. Fale com o suporte.',
  servico_indisponivel: 'O serviço de e-mail não respondeu. Tente de novo mais tarde.',
  assinatura_encerrada: 'A assinatura foi encerrada.',
  cobranca_sem_caixa: 'A caixa não foi criada e a cobrança está em ajuste pela nossa equipe.',
});
// CIT-85: por que a exclusão pedida não aconteceu (`exclusaoFalhou` da API).
const MSG_NAO_EXCLUIDA = 'Não foi possível excluir a caixa. Fale com o suporte.';
const MOTIVOS_NAO_EXCLUIDA = Object.freeze({
  valor_mudou: 'A caixa não foi excluída: o valor mudou. Confira e peça de novo.',
  servico_indisponivel: 'A caixa não foi excluída: o serviço de e-mail não respondeu. Tente de novo mais tarde.',
  cancelamento_solicitado: 'A caixa não foi excluída: há um cancelamento solicitado.',
});
const formatoDataCaixa = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' });

let geracaoCaixas = 0;
let consultandoCaixas = false;
let caixasCarregadas = false;   // uma carga por exibição do painel; "Tentar novamente" recarrega

// Apaga a lista e os estados: a cópia do bfcache e a próxima sessão não guardam endereços.
function limparCaixas() {
  desligarCriacaoCaixa();
  limparListaCaixas();
}

// Só a lista: ao recarregar, o formulário de criar aberto fica como está.
function limparListaCaixas() {
  document.getElementById('emailsLista').textContent = '';
  avisoCaixas('');
  ['emailsLista', 'emailsCabecalho', 'emailsCarregando', 'emailsVazio'].forEach(id => {
    document.getElementById(id).hidden = true;
  });
}

// Data e hora ISO → DD/MM/AAAA no fuso de Brasília; null ou fora do formato → "—".
function formatarDataCaixa(iso) {
  if (typeof iso !== 'string') return '—';
  const instante = new Date(iso);
  return Number.isNaN(instante.getTime()) ? '—' : formatoDataCaixa.format(instante);
}

function campoCaixa(rotulo, campo, texto) {
  const div = document.createElement('div');
  div.className = 'caixa-campo';
  const r = document.createElement('span');
  r.className = 'caixa-rotulo';
  r.textContent = rotulo;
  const v = document.createElement('span');
  v.className = 'caixa-valor';
  v.dataset.campo = campo;
  v.textContent = texto;
  div.append(r, v);
  return div;
}

// CIT-82: o nome acessível leva o endereço, porque a lista repete o botão.
function botaoTrocarSenha(endereco) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn caixa-trocar-senha';
  btn.textContent = 'Trocar senha';
  btn.setAttribute('aria-label', `Trocar senha de ${endereco}`);
  btn.addEventListener('click', () => abrirSenhaCaixa(endereco, btn));
  return btn;
}

// CIT-85: só na caixa adicional ativa, com a exclusão ligada.
function botaoExcluirCaixa({ id, endereco }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn caixa-excluir';
  btn.dataset.acao = 'excluir-caixa';
  btn.textContent = 'Excluir';
  btn.setAttribute('aria-label', `Excluir ${endereco}`);
  btn.addEventListener('click', () => abrirExcluirCaixa(id, endereco, btn));
  return btn;
}

function textoNaoExcluida({ exclusaoFalhou, tamanho }) {
  if (exclusaoFalhou === 'minimo_do_tipo' || exclusaoFalhou === 'limite_de_addons') {
    return `A caixa não foi excluída. ${textoBloqueioExcluir(exclusaoFalhou, { tamanho })}`;
  }
  return Object.prototype.hasOwnProperty.call(MOTIVOS_NAO_EXCLUIDA, exclusaoFalhou) ? MOTIVOS_NAO_EXCLUIDA[exclusaoFalhou] : MSG_NAO_EXCLUIDA;
}

function notaCaixa(campo, texto) {
  const p = document.createElement('p');
  p.className = 'caixa-motivo';
  p.dataset.campo = campo;
  p.textContent = texto;
  return p;
}

// Item sem endereço → null (ignorado). Tamanho ou estado fora do enum → "—" no campo, sem cor de estado (não some em
// silêncio). Tudo por textContent.
function criarItemCaixa(c, podeExcluir) {
  if (!c || typeof c !== 'object' || typeof c.endereco !== 'string' || c.endereco === '') return null;
  const tamanhoConhecido = Object.prototype.hasOwnProperty.call(ROTULOS_TAMANHO_CAIXA, c.tamanho);
  const estadoConhecido = Object.prototype.hasOwnProperty.call(ROTULOS_ESTADO_CAIXA, c.estado);
  const li = document.createElement('li');
  li.className = 'caixa-item';
  li.dataset.caixa = '';
  const estado = campoCaixa('Estado', 'estado', estadoConhecido ? ROTULOS_ESTADO_CAIXA[c.estado] : '—');
  if (estadoConhecido) {
    const valorEstado = estado.querySelector('[data-campo="estado"]');
    valorEstado.classList.add('caixa-estado');
    if (CLASSES_ESTADO_CAIXA[c.estado]) valorEstado.classList.add(CLASSES_ESTADO_CAIXA[c.estado]);
    valorEstado.dataset.estado = c.estado;
  }
  li.append(
    campoCaixa('Endereço', 'endereco', c.endereco),
    campoCaixa('Tamanho', 'tamanho', tamanhoConhecido ? ROTULOS_TAMANHO_CAIXA[c.tamanho] : '—'),
    estado,
    campoCaixa('Criada em', 'criadaEm', formatarDataCaixa(c.criadaEm)),
  );
  // CIT-82: só caixa ativa (ou sem o campo, API antiga) troca a senha.
  if (c.estado === undefined || c.estado === 'ativa') {
    const acoes = document.createElement('div');
    acoes.className = 'caixa-acoes';
    acoes.append(botaoTrocarSenha(c.endereco));
    if (podeExcluir && typeof c.id === 'string') acoes.append(botaoExcluirCaixa(c));
    li.append(acoes);
  }
  if (podeExcluir && c.id === null) li.append(notaCaixa('principal', 'Caixa principal: não pode ser excluída.'));
  if (c.estado === 'ativa' && typeof c.exclusaoFalhou === 'string') {
    li.append(notaCaixa('exclusaoFalhou', textoNaoExcluida(c)));
  }
  if (c.estado === 'nao_criada') {
    li.append(notaCaixa('motivo', Object.prototype.hasOwnProperty.call(MOTIVOS_NAO_CRIADA, c.motivo) ? MOTIVOS_NAO_CRIADA[c.motivo] : MSG_NAO_CRIADA));
  }
  return li;
}

function pintarCaixas(caixas, podeExcluir) {
  const lista = document.getElementById('emailsLista');
  caixas.forEach(c => {
    const li = criarItemCaixa(c, podeExcluir);
    if (li) lista.appendChild(li);
  });
  const vazia = lista.children.length === 0;
  document.getElementById('emailsVazio').hidden = !vazia;
  lista.hidden = vazia;
  document.getElementById('emailsCabecalho').hidden = vazia;
}

// GET /api/painel/caixas, na 1ª abertura da aba E-mails e em "Tentar novamente": 200 pinta a lista (ou o vazio); 401
// volta ao login; demais respostas, rede e corpo fora do formato, #emailsErro. Resposta de geração antiga é descartada.
async function carregarCaixas() {
  if (consultandoCaixas) return;
  consultandoCaixas = true;
  caixasCarregadas = true;
  const geracao = ++geracaoCaixas;
  const btn = document.getElementById('btnTentarCaixas');
  const erro = document.getElementById('emailsErro');
  btn.disabled = true;
  erro.hidden = true;
  limparListaCaixas();
  document.getElementById('emailsCarregando').hidden = false;
  const { status, dados } = await chamarApi('/api/painel/caixas', { method: 'GET' });
  if (geracao !== geracaoCaixas) return;
  consultandoCaixas = false;
  btn.disabled = false;
  document.getElementById('emailsCarregando').hidden = true;
  if (status === 200 && dados && typeof dados === 'object' && Array.isArray(dados.caixas)) {
    const podeExcluir = dados.podeExcluir === true;
    pintarCaixas(dados.caixas, podeExcluir);
    if (dados.cobrancaEmAjuste === true) avisoCaixas(MSG_COBRANCA_EM_AJUSTE);
    else if (document.getElementById('emailsAvisoTexto').textContent === MSG_EXCLUIR_RECEBIDO &&
      !dados.caixas.some(c => c?.estado === 'excluindo')) avisoCaixas('');
    if (dados.podeCriar === true) ligarCriacaoCaixa(dados.criacao);
    else {
      const some = [podeExcluir ? 'btnCriarCaixa' : 'emailsAcoes', 'formCriarCaixa'];
      const focoSome = some.some(id => document.getElementById(id).contains(document.activeElement));
      desligarCriacaoCaixa(podeExcluir);
      if (focoSome) document.getElementById('emailsTitulo').focus();
    }
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('emailsErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_CAIXAS_FALHA;
  erro.hidden = false;
}

/* ── CRIAR CAIXA (CIT-84) ── */
// O mesmo padrão e a mesma lista da API, que confere de novo.
const LOCAL_CAIXA = /^(?!.*\.\.)[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const LOCAIS_RESERVADOS = Object.freeze(['admin', 'administrator', 'postmaster', 'hostmaster', 'webmaster', 'abuse']);
const MSG_CAIXA_LOCAL = 'Nome inválido. Use letras sem acento, números, ponto, hífen e sublinhado, começando e terminando com letra ou número.';
const MSG_CAIXA_PONTOS = 'Nome inválido. Não use um ponto logo depois do outro.';
const MSG_CAIXA_RESERVADA = 'Este nome é reservado para a administração do domínio. Escolha outro.';
const MSG_CAIXA_FALHA = 'Não foi possível criar a caixa agora. Tente de novo em alguns minutos.';
const MSG_CAIXA_INCERTA = 'O pedido pode ter sido recebido. Atualize a lista antes de tentar de novo.';
const MSG_PREVIA_FALHA = 'Não foi possível calcular o valor agora. Tente de novo em alguns minutos.';
const MSGS_ERRO_CAIXA = Object.freeze({
  dados_invalidos: MSG_CAIXA_LOCAL,
  nome_reservado: MSG_CAIXA_RESERVADA,
  caixa_existente: 'Este endereço já existe. Escolha outro nome.',
  operacao_em_andamento: 'Há outra alteração em andamento na sua conta. Aguarde alguns minutos e tente de novo.',
  mais_de_um_pedido: 'Fale com o suporte para criar a caixa.',
  cobranca_bloqueada: 'A assinatura não permite criar caixas agora. Fale com o suporte.',
  limite_de_caixas: 'Você atingiu o limite de caixas. Fale com o suporte.',
  valor_mudou: 'O valor mudou. Confira o novo valor e confirme de novo.',
});

const CAMPOS_CRIAR_CAIXA = ['fCaixaLocal', 'caixaSenhaAtual'];

let geracaoPrevia = 0;       // sobe a cada tamanho escolhido e ao fechar: resposta antiga é descartada
let previaCaixa = null;      // a prévia na tela; o POST leva o valor dela
let enviandoCaixa = false;

// Botão de volta ao estado vazio, desabilitado, como na página (criação desligada ou painel oculto).
// `comAtualizar`: com a exclusão ligada, #btnAtualizarCaixas continua na tela.
function desligarCriacaoCaixa(comAtualizar = false) {
  fecharCriarCaixa();
  const btn = document.getElementById('btnCriarCaixa');
  const nota = document.getElementById('criarCaixaNota');
  nota.before(btn);
  nota.hidden = false;
  btn.disabled = true;
  btn.setAttribute('aria-describedby', 'criarCaixaNota');
  document.getElementById('emailsAcoes').hidden = !comAtualizar;
  document.getElementById('caixaDominio').textContent = '';
  document.querySelectorAll('[data-preco]').forEach(el => { el.textContent = ''; });
}

// `criacao` ausente (nenhum ou mais de um pedido ativo): o formulário abre e a prévia traz o motivo.
function ligarCriacaoCaixa(criacao) {
  const btn = document.getElementById('btnCriarCaixa');
  const acoes = document.getElementById('emailsAcoes');
  // Mover o botão tira o foco dele: só quando ainda não está no lugar.
  if (btn.parentElement !== acoes) acoes.prepend(btn);
  btn.disabled = false;
  btn.removeAttribute('aria-describedby');
  document.getElementById('criarCaixaNota').hidden = true;
  acoes.hidden = false;
  document.getElementById('caixaDominio').textContent = typeof criacao?.dominio === 'string' ? `@${criacao.dominio}` : '';
  document.querySelectorAll('[data-preco]').forEach(el => {
    const preco = criacao?.precos?.[el.dataset.preco];
    el.textContent = Number.isSafeInteger(preco) ? `${formatarReais(preco)}/mês` : '';
  });
}

function erroCaixa(texto) {
  document.getElementById('caixaErroMsg').textContent = texto;
  document.getElementById('caixaErro').hidden = texto === '';
  CAMPOS_CRIAR_CAIXA.forEach(id => { document.getElementById(id).removeAttribute('aria-invalid'); });
}

// Erro de um campo: a mensagem, a marca e o foco nele.
function erroCampoCaixa(texto, id) {
  erroCaixa(texto);
  document.getElementById(id).setAttribute('aria-invalid', 'true');
  document.getElementById(id).focus();
}

// Mensagem do nome recusado, ou '' com o nome aceito.
function validarLocalCaixa(local) {
  if (local.includes('..')) return MSG_CAIXA_PONTOS;
  if (LOCAIS_RESERVADOS.includes(local)) return MSG_CAIXA_RESERVADA;
  return LOCAL_CAIXA.test(local) ? '' : MSG_CAIXA_LOCAL;
}

function travarCriarCaixa(enviando) {
  enviandoCaixa = enviando;
  document.getElementById('caixaCancelar').disabled = enviando;
  document.getElementById('btnAtualizarCaixas').disabled = enviando;
  CAMPOS_CRIAR_CAIXA.forEach(id => { document.getElementById(id).disabled = enviando; });
  document.querySelectorAll('input[name="caixaTamanho"]').forEach(el => { el.disabled = enviando; });
  document.getElementById('caixaConfirmar').disabled = enviando || !previaCaixa;
}

function pintarPrevia(previa) {
  previaCaixa = previa;
  const caixa = document.getElementById('caixaPrevia');
  caixa.textContent = '';
  caixa.hidden = !previa;
  document.getElementById('caixaConfirmar').disabled = !previa || enviandoCaixa;
  if (!previa) return;
  const periodo = previa.ciclo === 'anual' ? 'por ano' : 'por mês';
  const linha = (rotulo, centavos, classe) => {
    const p = document.createElement('p');
    p.className = `caixa-previa-linha ${classe}`;
    const r = document.createElement('span');
    r.textContent = rotulo;
    const v = document.createElement('span');
    v.textContent = `${formatarReais(centavos)} ${periodo}`;
    p.append(r, ' ', v);
    return p;
  };
  const nota = (texto) => {
    const p = document.createElement('p');
    p.className = 'caixa-previa-nota';
    p.textContent = texto;
    return p;
  };
  caixa.append(linha('Valor atual', previa.valorAtualCentavos, 'caixa-previa-atual'));
  if (!previa.mudaValor) {
    caixa.append(nota('Já incluída na sua assinatura'));
    return;
  }
  caixa.append(linha('Novo valor', previa.valorNovoCentavos, 'caixa-previa-novo'), nota('A partir da próxima fatura'));
  if (previa.minimoAplicado) {
    caixa.append(nota(`O mínimo para ${ROTULOS_TAMANHO_CAIXA[previa.tamanho]} é de ${previa.minimo} contas.`));
  }
}

function previaValida(p) {
  return p !== null && typeof p === 'object' && typeof p.mudaValor === 'boolean' &&
    Number.isSafeInteger(p.valorAtualCentavos) && Number.isSafeInteger(p.valorNovoCentavos);
}

function fecharCriarCaixa() {
  geracaoPrevia++;
  pintarPrevia(null);
  travarCriarCaixa(false);
  erroCaixa('');
  document.getElementById('formCriarCaixa').reset();
  document.getElementById('formCriarCaixa').hidden = true;
}

function abrirCriarCaixa() {
  if (!document.getElementById('formCriarCaixa').hidden) return;
  avisoCaixas('');
  document.getElementById('formCriarCaixa').hidden = false;
  document.getElementById('fCaixaLocal').focus();
}

function textoErroCaixa(status, dados, padrao) {
  if (status === 429) return mensagemLimite(dados?.esperaSegundos);
  return Object.prototype.hasOwnProperty.call(MSGS_ERRO_CAIXA, dados?.erro) ? MSGS_ERRO_CAIXA[dados.erro] : padrao;
}

// Conta suspensa e sessão encerrada, como nas outras seções. true: a resposta já foi tratada.
function saiuDoPainel(status, dados) {
  if (contaSuspensa(status, dados)) return true;
  if (status !== 401) return false;
  ocultarPainel();
  irParaLogin();
  return true;
}

// GET /api/painel/caixas/previa a cada tamanho escolhido; sem prévia na tela, não há envio.
async function consultarPrevia(tamanho) {
  const geracao = ++geracaoPrevia;
  pintarPrevia(null);
  erroCaixa('');
  const { status, dados } = await chamarApi(`/api/painel/caixas/previa?acao=criar&tamanho=${encodeURIComponent(tamanho)}`, { method: 'GET' });
  if (geracao !== geracaoPrevia) return;
  if (status === 200 && previaValida(dados)) {
    pintarPrevia(dados);
    return;
  }
  if (saiuDoPainel(status, dados)) return;
  erroCaixa(textoErroCaixa(status, dados, MSG_PREVIA_FALHA));
}

// POST /api/painel/caixas: 202 fecha o formulário e recarrega a lista (a caixa aparece como "Criando…").
async function confirmarCriarCaixa() {
  if (enviandoCaixa || !previaCaixa) return;
  const local = document.getElementById('fCaixaLocal').value.trim().toLowerCase();
  const senhaAtual = document.getElementById('caixaSenhaAtual').value;
  const nomeInvalido = validarLocalCaixa(local);
  if (nomeInvalido) {
    erroCampoCaixa(nomeInvalido, 'fCaixaLocal');
    return;
  }
  if (senhaAtual === '') {
    erroCampoCaixa(MSG_SENHA_ATUAL_VAZIA, 'caixaSenhaAtual');
    return;
  }
  erroCaixa('');
  const geracao = ++geracaoPrevia;
  const { tamanho, valorNovoCentavos } = previaCaixa;
  travarCriarCaixa(true);
  const { status, dados } = await chamarApi('/api/painel/caixas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ local, tamanho, valorEsperado: valorNovoCentavos, senhaAtual }),
  });
  if (geracao !== geracaoPrevia) return;
  travarCriarCaixa(false);
  if (status === 202) {
    fecharCriarCaixa();
    document.getElementById('btnCriarCaixa').focus();
    // Uma consulta em curso é anterior ao pedido e não traria a caixa nova: esta a substitui.
    consultandoCaixas = false;
    carregarCaixas();
    avisoCaixas('Pedido recebido. A caixa aparece como “Criando…” até ficar pronta; use “Atualizar” para conferir.');
    return;
  }
  if (saiuDoPainel(status, dados)) return;
  if (status === 403 && dados?.erro === 'reautenticacao') {
    document.getElementById('caixaSenhaAtual').value = '';
    erroCampoCaixa(MSG_SENHA_ATUAL_ERRADA, 'caixaSenhaAtual');
    return;
  }
  if (status === 409 && dados?.erro === 'valor_mudou' && previaValida(dados.previa)) pintarPrevia(dados.previa);
  erroCaixa(status === 0 ? MSG_CAIXA_INCERTA : textoErroCaixa(status, dados, MSG_CAIXA_FALHA));
}

/* ── SENHA DA CAIXA (CIT-82) ── */
// Acima dos 15 s da API, para a resposta dela chegar antes de o navegador desistir.
const SENHA_CAIXA_TIMEOUT_MS = 20000;
const MSG_SENHA_TAMANHO = 'A senha precisa ter de 12 a 128 caracteres.';
const MSG_SENHA_IGUAL = 'A senha não pode ser o próprio endereço.';
const MSG_SENHA_DIFERENTE = 'As senhas não conferem.';
const MSG_SENHA_RECUSADA = 'O serviço de e-mail recusou esta senha. Escolha outra.';
const MSG_SENHA_NAO_PRONTA = 'Esta caixa ainda não está pronta. Tente mais tarde.';
const MSG_SENHA_NAO_ATIVA = 'Esta caixa não está ativa, e a senha dela não pode ser trocada agora.';
const MSG_SENHA_EM_ANDAMENTO = 'Outra troca de senha está em andamento. Aguarde alguns segundos e tente de novo.';
const MSG_SENHA_SEM_CAIXA = 'Esta caixa não está mais na sua conta. A lista foi atualizada.';
const MSG_SENHA_ATUAL_VAZIA = 'Informe a sua senha do painel.';
const MSG_SENHA_ATUAL_ERRADA = 'A senha do painel não confere. Use a senha com que você entra aqui, não a da caixa.';
const MSG_SENHA_FALHA = 'Não foi possível trocar a senha agora. Tente de novo em alguns minutos.';
const MSG_SENHA_INCERTA = 'A troca pode ter sido aplicada; teste a nova senha antes de tentar de novo.';

const CAMPOS_SENHA_CAIXA = ['senha-caixa-nova', 'senha-caixa-confirmacao', 'senha-caixa-atual'];

let geracaoSenhaCaixa = 0;
let enviandoSenhaCaixa = false;
let origemSenhaCaixa = null;   // botão que abriu o diálogo: recebe o foco de volta
let inertesSenhaCaixa = [];

function senhaCaixaAberta() {
  return !document.getElementById('senha-caixa-fundo').hidden;
}

function travarSenhaCaixa(enviando) {
  enviandoSenhaCaixa = enviando;
  ['senha-caixa-confirmar', 'senha-caixa-cancelar'].forEach(id => { document.getElementById(id).disabled = enviando; });
}

function erroSenhaCaixa(texto, campo = 'senha-caixa-nova') {
  document.getElementById('senha-caixa-erro').textContent = texto;
  document.getElementById('senha-caixa-aviso').hidden = texto === '';
  CAMPOS_SENHA_CAIXA.forEach(id => { document.getElementById(id).removeAttribute('aria-invalid'); });
  if (texto === '') return;
  document.getElementById(campo).focus();
}

function avisoCaixas(texto) {
  document.getElementById('emailsAvisoTexto').textContent = texto;
  document.getElementById('emailsAviso').hidden = texto === '';
}

// As senhas nunca ficam nos campos com o diálogo fechado.
function limparSenhaCaixa() {
  CAMPOS_SENHA_CAIXA.forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('senha-caixa-endereco').textContent = '';
  erroSenhaCaixa('');
}

function abrirSenhaCaixa(endereco, botao) {
  limparSenhaCaixa();
  avisoCaixas('');
  origemSenhaCaixa = botao;
  document.getElementById('senha-caixa-endereco').textContent = endereco;
  inertesSenhaCaixa = [...document.querySelectorAll('body > *:not(#senha-caixa-fundo):not(script)')].filter(el => !el.inert);
  inertesSenhaCaixa.forEach(el => { el.inert = true; });
  document.getElementById('senha-caixa-fundo').hidden = false;
  document.getElementById('senha-caixa-nova').focus();
}

function fecharSenhaCaixa(devolverFoco) {
  geracaoSenhaCaixa++;
  travarSenhaCaixa(false);
  limparSenhaCaixa();
  if (!senhaCaixaAberta()) return;
  document.getElementById('senha-caixa-fundo').hidden = true;
  inertesSenhaCaixa.forEach(el => { el.inert = false; });
  inertesSenhaCaixa = [];
  // O botão some quando a lista recarrega (404): o foco vai ao título da seção.
  if (devolverFoco) (origemSenhaCaixa?.isConnected ? origemSenhaCaixa : document.getElementById('emailsTitulo')).focus();
  origemSenhaCaixa = null;
}

function cancelarSenhaCaixa() {
  if (!enviandoSenhaCaixa) fecharSenhaCaixa(true);
}

// Esc cancela e Tab não sai do diálogo.
function teclaDialogoCaixa(e, idDialogo, cancelar) {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelar();
    return;
  }
  if (e.key !== 'Tab') return;
  const controles = [...document.getElementById(idDialogo).querySelectorAll('input, button')].filter(el => !el.disabled && el.offsetParent !== null);
  const indice = controles.indexOf(document.activeElement);
  const saida = e.shiftKey ? indice <= 0 : indice === -1 || indice === controles.length - 1;
  if (!saida) return;
  e.preventDefault();
  controles[e.shiftKey ? controles.length - 1 : 0].focus();
}

// Mesma regra da API (code points); a API confere de novo.
function validarSenhaCaixa(endereco, senha, confirmacao, senhaAtual) {
  const tamanho = Array.from(senha).length;
  if (senha.trim().toLowerCase() === endereco.toLowerCase()) return { texto: MSG_SENHA_IGUAL, campo: 'senha-caixa-nova' };
  if (tamanho < 12 || tamanho > 128) return { texto: MSG_SENHA_TAMANHO, campo: 'senha-caixa-nova' };
  if (senha !== confirmacao) return { texto: MSG_SENHA_DIFERENTE, campo: 'senha-caixa-confirmacao' };
  if (senhaAtual === '') return { texto: MSG_SENHA_ATUAL_VAZIA, campo: 'senha-caixa-atual' };
  return null;
}

function textoErroSenhaCaixa(status, dados) {
  if (status === 429) return mensagemLimite(dados?.esperaSegundos);
  if (status === 400 && dados?.erro === 'senha_recusada') return MSG_SENHA_RECUSADA;
  if (status === 400 && dados?.erro === 'senha_invalida') return MSG_SENHA_TAMANHO;
  if (status === 409 && dados?.erro === 'caixa_nao_provisionada') return MSG_SENHA_NAO_PRONTA;
  if (status === 409 && dados?.erro === 'caixa_nao_ativa') return MSG_SENHA_NAO_ATIVA;
  if (status === 409 && dados?.erro === 'troca_em_andamento') return MSG_SENHA_EM_ANDAMENTO;
  // Sem resposta (rede ou prazo do navegador), com 500 ou com 502 e 504 do proxy, a troca também pode ter sido aplicada.
  const semRespostaDaApi = [0, 500, 504].includes(status) || (status === 502 && dados?.erro !== 'skymail_indisponivel');
  return dados?.incerto === true || semRespostaDaApi ? `${MSG_SENHA_FALHA} ${MSG_SENHA_INCERTA}` : MSG_SENHA_FALHA;
}

// POST /api/painel/caixas/senha: 204 fecha o diálogo e avisa; falha fica no diálogo, com os campos preenchidos.
async function confirmarSenhaCaixa() {
  if (enviandoSenhaCaixa || !senhaCaixaAberta()) return;
  const endereco = document.getElementById('senha-caixa-endereco').textContent;
  const senha = document.getElementById('senha-caixa-nova').value;
  const senhaAtual = document.getElementById('senha-caixa-atual').value;
  const invalida = validarSenhaCaixa(endereco, senha, document.getElementById('senha-caixa-confirmacao').value, senhaAtual);
  if (invalida) {
    erroSenhaCaixa(invalida.texto, invalida.campo);
    document.getElementById(invalida.campo).setAttribute('aria-invalid', 'true');
    return;
  }
  erroSenhaCaixa('');
  travarSenhaCaixa(true);
  const geracao = ++geracaoSenhaCaixa;
  const { status, dados } = await chamarApi('/api/painel/caixas/senha', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endereco, senha, senhaAtual }),
  }, SENHA_CAIXA_TIMEOUT_MS);
  if (geracao !== geracaoSenhaCaixa) return;
  travarSenhaCaixa(false);
  if (status === 204) {
    fecharSenhaCaixa(true);
    avisoCaixas(`Senha de ${endereco} trocada.`);
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  if (status === 403 && dados?.erro === 'reautenticacao') {
    document.getElementById('senha-caixa-atual').value = '';
    erroSenhaCaixa(MSG_SENHA_ATUAL_ERRADA, 'senha-caixa-atual');
    document.getElementById('senha-caixa-atual').setAttribute('aria-invalid', 'true');
    return;
  }
  if (status === 404 && dados?.erro === 'caixa_nao_encontrada') {
    erroSenhaCaixa(MSG_SENHA_SEM_CAIXA);
    carregarCaixas();
    return;
  }
  erroSenhaCaixa(textoErroSenhaCaixa(status, dados));
}

/* ── EXCLUIR CAIXA (CIT-85) ── */
const MSG_COBRANCA_EM_AJUSTE = 'Caixa excluída. A redução da cobrança está em andamento.';
const MSG_EXCLUIR_RECEBIDO = 'Pedido recebido. A caixa aparece como “Excluindo…” até sair da lista; use “Atualizar” para conferir.';
const MSG_EXCLUIR_FALHA = 'Não foi possível excluir a caixa agora. Tente de novo em alguns minutos.';
const MSG_EXCLUIR_SEM_CAIXA = 'Esta caixa não está mais na sua conta. Feche e atualize a lista.';
const BLOQUEIOS_EXCLUIR_CAIXA = Object.freeze({
  limite_de_addons: 'Os seus add-ons precisam da quantidade atual de contas. Para reduzir, fale com o suporte: comercial@citmail.com.br.',
  cobranca_em_ajuste: 'Há outra alteração em andamento na sua conta. Aguarde alguns minutos e tente de novo.',
  cancelamento_solicitado: 'Há um cancelamento solicitado na sua assinatura. A caixa não pode ser excluída agora.',
});
const MSG_EXCLUIR_BLOQUEADA = 'Esta caixa não pode ser excluída agora. Fale com o suporte: comercial@citmail.com.br.';
const CAMPOS_EXCLUIR_CAIXA = ['fConfirmaEndereco', 'fExcluirSenha'];

let geracaoExcluir = 0;        // sobe ao abrir, enviar e fechar: resposta antiga é descartada
let caixaExcluir = null;       // `{ id, endereco }` do diálogo aberto
let previaExcluir = null;      // a prévia na tela; o POST leva o valor dela
let enviandoExcluir = false;
let origemExcluir = null;      // botão que abriu o diálogo: recebe o foco de volta
let inertesExcluir = [];

function excluirCaixaAberta() {
  return !document.getElementById('excluirCaixaFundo').hidden;
}

// O botão só habilita com a prévia na tela e o endereço digitado igual.
function atualizarExcluirCaixa() {
  const digitado = document.getElementById('fConfirmaEndereco').value.trim().toLowerCase();
  document.getElementById('btnConfirmarExclusao').disabled =
    enviandoExcluir || !previaExcluir || digitado !== caixaExcluir?.endereco.toLowerCase();
  document.getElementById('btnCancelarExclusao').disabled = enviandoExcluir;
  CAMPOS_EXCLUIR_CAIXA.forEach(id => { document.getElementById(id).disabled = enviandoExcluir; });
}

function erroExcluirCaixa(texto, campo) {
  document.getElementById('excluirCaixaErroMsg').textContent = texto;
  document.getElementById('excluirCaixaErro').hidden = texto === '';
  CAMPOS_EXCLUIR_CAIXA.forEach(id => { document.getElementById(id).removeAttribute('aria-invalid'); });
  if (!campo) return;
  document.getElementById(campo).setAttribute('aria-invalid', 'true');
  document.getElementById(campo).focus();
}

// Sem prévia, o diálogo fica só com a mensagem e "Cancelar".
function pintarExcluirCaixa(previa) {
  previaExcluir = previa;
  document.getElementById('excluirCaixaDados').hidden = !previa;
  document.getElementById('btnConfirmarExclusao').hidden = !previa;
  document.getElementById('btnCancelarExclusao').textContent = previa ? 'Cancelar' : 'Fechar';
  if (previa) {
    const periodo = previa.ciclo === 'anual' ? 'por ano' : 'por mês';
    document.getElementById('excluirValorAtual').textContent = `${formatarReais(previa.valorAtualCentavos)} ${periodo}`;
    document.getElementById('excluirValorNovo').textContent = `${formatarReais(previa.valorNovoCentavos)} ${periodo}`;
  }
  atualizarExcluirCaixa();
}

// Sem `minimo` (na lista, que não o traz), o texto fica sem o número.
function textoBloqueioExcluir(motivo, { minimo, tamanho }) {
  if (motivo === 'minimo_do_tipo') {
    const rotulo = ROTULOS_TAMANHO_CAIXA[tamanho];
    const quantas = Number.isSafeInteger(minimo) ? `ao menos ${minimo} ${minimo === 1 ? 'conta' : 'contas'}` : 'o mínimo de contas';
    return `É preciso manter ${quantas}${rotulo ? ` de ${rotulo}` : ''}.`;
  }
  return Object.prototype.hasOwnProperty.call(BLOQUEIOS_EXCLUIR_CAIXA, motivo) ? BLOQUEIOS_EXCLUIR_CAIXA[motivo] : MSG_EXCLUIR_BLOQUEADA;
}

// Só a explicação, sem campo: o foco volta ao diálogo, porque o campo em que estava pode ter sumido.
function bloquearExcluirCaixa(texto) {
  pintarExcluirCaixa(null);
  erroExcluirCaixa(texto);
  document.getElementById('btnCancelarExclusao').focus();
}

function limparExcluirCaixa() {
  document.getElementById('formExcluirCaixa').reset();
  document.getElementById('excluirCaixaEndereco').textContent = '';
  document.getElementById('excluirCaixaCarregando').hidden = true;
  erroExcluirCaixa('');
  pintarExcluirCaixa(null);
}

// GET da prévia ao abrir: valores e campos de confirmação, ou só o motivo do bloqueio.
async function abrirExcluirCaixa(id, endereco, botao) {
  limparExcluirCaixa();
  avisoCaixas('');
  origemExcluir = botao;
  caixaExcluir = { id, endereco };
  document.getElementById('excluirCaixaEndereco').textContent = endereco;
  document.getElementById('excluirCaixaCarregando').hidden = false;
  inertesExcluir = [...document.querySelectorAll('body > *:not(#excluirCaixaFundo):not(script)')].filter(el => !el.inert);
  inertesExcluir.forEach(el => { el.inert = true; });
  document.getElementById('excluirCaixaFundo').hidden = false;
  document.getElementById('excluirCaixaTitulo').focus();
  const geracao = ++geracaoExcluir;
  const { status, dados } = await chamarApi(`/api/painel/caixas/previa?acao=excluir&caixa=${encodeURIComponent(id)}`, { method: 'GET' });
  if (geracao !== geracaoExcluir) return;
  document.getElementById('excluirCaixaCarregando').hidden = true;
  if (status === 200 && dados && typeof dados === 'object') {
    caixaExcluir.tamanho = dados.tamanho;
    if (typeof dados.bloqueio === 'string') {
      bloquearExcluirCaixa(textoBloqueioExcluir(dados.bloqueio, dados));
      return;
    }
    if (previaValida(dados)) {
      pintarExcluirCaixa(dados);
      document.getElementById('fConfirmaEndereco').focus();
      return;
    }
  }
  if (saiuDoPainel(status, dados)) return;
  if (status === 404) bloquearExcluirCaixa(MSG_EXCLUIR_SEM_CAIXA);
  else bloquearExcluirCaixa(status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_PREVIA_FALHA);
}

function fecharExcluirCaixa(devolverFoco) {
  geracaoExcluir++;
  enviandoExcluir = false;
  caixaExcluir = null;
  limparExcluirCaixa();
  if (!excluirCaixaAberta()) return;
  document.getElementById('excluirCaixaFundo').hidden = true;
  inertesExcluir.forEach(el => { el.inert = false; });
  inertesExcluir = [];
  if (devolverFoco) (origemExcluir?.isConnected ? origemExcluir : document.getElementById('emailsTitulo')).focus();
  origemExcluir = null;
}

function cancelarExcluirCaixa() {
  if (!enviandoExcluir) fecharExcluirCaixa(true);
}

// POST /api/painel/caixas/:id/exclusao: 202 fecha o diálogo e recarrega a lista (a caixa aparece como "Excluindo…").
async function confirmarExcluirCaixa() {
  if (document.getElementById('btnConfirmarExclusao').disabled || !previaExcluir) return;
  const senhaAtual = document.getElementById('fExcluirSenha').value;
  if (senhaAtual === '') {
    erroExcluirCaixa(MSG_SENHA_ATUAL_VAZIA, 'fExcluirSenha');
    return;
  }
  erroExcluirCaixa('');
  const geracao = ++geracaoExcluir;
  enviandoExcluir = true;
  atualizarExcluirCaixa();
  const { status, dados } = await chamarApi(`/api/painel/caixas/${encodeURIComponent(caixaExcluir.id)}/exclusao`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      confirmacao: document.getElementById('fConfirmaEndereco').value.trim(), valorEsperado: previaExcluir.valorNovoCentavos, senhaAtual,
    }),
  });
  if (geracao !== geracaoExcluir) return;
  enviandoExcluir = false;
  atualizarExcluirCaixa();
  if (status === 202) {
    fecharExcluirCaixa(false);
    document.getElementById('emailsTitulo').focus();
    // Uma consulta em curso é anterior ao pedido: esta a substitui.
    consultandoCaixas = false;
    carregarCaixas();
    avisoCaixas(MSG_EXCLUIR_RECEBIDO);
    return;
  }
  if (saiuDoPainel(status, dados)) return;
  if (status === 403 && dados?.erro === 'reautenticacao') {
    document.getElementById('fExcluirSenha').value = '';
    erroExcluirCaixa(MSG_SENHA_ATUAL_ERRADA, 'fExcluirSenha');
    return;
  }
  if (status === 422 && typeof dados?.motivo === 'string') {
    bloquearExcluirCaixa(textoBloqueioExcluir(dados.motivo, { minimo: dados.minimo, tamanho: caixaExcluir.tamanho }));
    return;
  }
  if (status === 404) {
    bloquearExcluirCaixa(MSG_EXCLUIR_SEM_CAIXA);
    return;
  }
  if (status === 409 && dados?.erro === 'valor_mudou' && previaValida(dados.previa)) {
    pintarExcluirCaixa(dados.previa);
    erroExcluirCaixa(MSGS_ERRO_CAIXA.valor_mudou, 'fExcluirSenha');
    return;
  }
  if (status === 429) erroExcluirCaixa(mensagemLimite(dados?.esperaSegundos));
  else erroExcluirCaixa(status === 0 ? MSG_CAIXA_INCERTA : MSG_EXCLUIR_FALHA);
  // Os campos foram desabilitados no envio: sem isto, o foco se perde.
  document.getElementById('btnConfirmarExclusao').focus();
}

/* ── DNS DO DOMÍNIO (CIT-345) ── */
const MSG_DNS_FALHA = 'Não foi possível consultar o DNS agora.';
const MSG_DNS_INDISPONIVEL = 'Verificação de DNS indisponível no momento.';
const MSG_VERIFICAR_FALHA = 'Não foi possível solicitar a verificação agora. Tente de novo.';
const CONTATO_SUPORTE = 'comercial@citmail.com.br';
const ESTADOS_DNS = new Set(['sem_dominio', 'em_configuracao', 'aguardando_publicacao', 'verificado', 'falha']);
const TEXTOS_SITUACAO_DNS = Object.freeze({
  aguardando_registros: 'Faltam registros no seu provedor de domínio. Confira a lista abaixo.',
  aguardando_dns_externo: 'Aguardando a publicação no seu provedor de DNS.',
  divergente: 'Algum valor no seu provedor está diferente do indicado abaixo.',
});
const TEXTOS_STATUS_DNS = Object.freeze({
  ok: 'Correto',
  ausente: 'Não encontrado',
  incorreto: 'Valor diferente',
  indeterminado: 'Não foi possível conferir',
  nao_verificado: 'Aguardando verificação',
  informativo: 'Opcional',
});
const CLASSES_STATUS_DNS = Object.freeze({
  ok: 'is-ok', ausente: 'is-erro', incorreto: 'is-erro', indeterminado: 'is-alerta', nao_verificado: 'is-alerta',
});
const formatoVerificadoDns = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const RELEITURA_DNS_MS = 5000;
const REABILITAR_DNS_MS = 60000;

let geracaoDns = 0;
let consultandoDns = false;
let dnsCarregado = false;   // uma carga por exibição do painel; "Tentar novamente" recarrega
let enviandoDns = false;    // trava do duplo clique em "Verificar agora"
let timerContagemDns = null;
let timerReleituraDns = null;
let timerReabilitarDns = null;

// Apaga a lista e os estados: a cópia do bfcache e a próxima sessão não guardam registros.
function limparDns() {
  document.getElementById('dnsLista').textContent = '';
  document.getElementById('dnsEstadoTexto').textContent = '';
  document.getElementById('dnsEstado').removeAttribute('data-estado');
  document.getElementById('dnsAviso').textContent = '';
  document.getElementById('dnsNs').textContent = '';
  ['dnsInstrucao', 'dnsCarregando', 'dnsEstado', 'dnsAviso', 'dnsNs', 'dnsAcoes', 'dnsCabecalho', 'dnsLista'].forEach(id => {
    document.getElementById(id).hidden = true;
  });
}

// Texto do botão sem perder o ícone do sprite.
function textoBotaoDns(texto) {
  const btn = document.getElementById('btnVerificarDns');
  Array.from(btn.childNodes).forEach(n => { if (n.nodeType === Node.TEXT_NODE) n.remove(); });
  btn.appendChild(document.createTextNode(` ${texto}`));
}

// Limpa os timers da aba e devolve o botão ao estado inicial (saída do painel).
function liberarVerificarDns() {
  clearInterval(timerContagemDns);
  clearTimeout(timerReleituraDns);
  clearTimeout(timerReabilitarDns);
  timerContagemDns = timerReleituraDns = timerReabilitarDns = null;
  enviandoDns = false;
  document.getElementById('btnVerificarDns').disabled = false;
  textoBotaoDns('Verificar agora');
}

function formatarVerificadoDns(iso) {
  const instante = typeof iso === 'string' ? new Date(iso) : null;
  return instante && !Number.isNaN(instante.getTime()) ? formatoVerificadoDns.format(instante) : '—';
}

// Rótulo do tipo para o aria-label do Copiar: o TXT ganha o papel (SPF, DKIM, DMARC), o MX a prioridade.
function rotuloTipoDns(r) {
  if (r.tipo === 'MX') return Number.isInteger(r.prioridade) ? `MX prioridade ${r.prioridade}` : 'MX';
  if (r.tipo === 'TXT') {
    if (/^v=spf1(\s|$)/i.test(r.valor)) return 'SPF';
    if (/^v=DMARC1/i.test(r.valor) || /^_dmarc\./i.test(r.nome)) return 'DMARC';
    if (/\._domainkey\./i.test(r.nome)) return 'DKIM';
  }
  return String(r.tipo);
}

function campoDns(rotulo, classe, texto, tag = 'span') {
  const div = document.createElement('div');
  div.className = 'dns-campo';
  const r = document.createElement('span');
  r.className = 'dns-rotulo';
  r.textContent = rotulo;
  const v = document.createElement(tag);
  v.className = classe;
  v.textContent = texto;
  div.append(r, v);
  return div;
}

async function copiarValorDns(valor, codigo) {
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('sem clipboard');
    await navigator.clipboard.writeText(valor);
    showToast('Copiado', 'success');
  } catch {
    const selecao = getSelection();
    const faixa = document.createRange();
    faixa.selectNodeContents(codigo);
    selecao.removeAllRanges();
    selecao.addRange(faixa);
    showToast('Selecione e copie manualmente', 'info');
  }
}

// Registro sem tipo, nome ou valor em texto → null (ignorado). Tudo por textContent, setAttribute e dataset.
function criarItemDns(r, rotulosUsados) {
  if (!r || typeof r !== 'object' || typeof r.tipo !== 'string' || typeof r.nome !== 'string' || typeof r.valor !== 'string') return null;
  let rotulo = rotuloTipoDns(r);
  const base = rotulo;
  for (let n = 2; rotulosUsados.has(`${rotulo} de ${r.nome}`); n++) rotulo = `${base} (${n})`;
  rotulosUsados.add(`${rotulo} de ${r.nome}`);
  const li = document.createElement('li');
  li.className = 'dns-item';
  li.dataset.registro = rotulo;
  const tipo = campoDns('Tipo', 'dns-tipo', r.tipo);
  // Prioridade do MX na mesma linha do tipo ("MX 10"), sem mudar o texto de .dns-tipo nem a altura do campo.
  if (r.tipo === 'MX' && Number.isInteger(r.prioridade)) {
    const linha = document.createElement('span');
    const prioridade = document.createElement('span');
    prioridade.className = 'dns-prioridade';
    const rotuloPrioridade = document.createElement('span');
    rotuloPrioridade.className = 'sr-only';
    rotuloPrioridade.textContent = 'prioridade ';
    prioridade.append(rotuloPrioridade, String(r.prioridade));
    linha.append(tipo.querySelector('.dns-tipo'), ' ', prioridade);
    tipo.appendChild(linha);
  }
  const valor = campoDns('Valor', 'dns-valor', r.valor, 'code');
  const conhecido = Object.prototype.hasOwnProperty.call(TEXTOS_STATUS_DNS, r.status);
  const status = campoDns('Status', 'dns-status', conhecido ? TEXTOS_STATUS_DNS[r.status] : '—');
  const classeStatus = CLASSES_STATUS_DNS[r.status];
  if (classeStatus) status.querySelector('.dns-status').classList.add(classeStatus);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dns-copiar';
  btn.setAttribute('aria-label', `Copiar valor do registro ${rotulo} de ${r.nome}`);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', 'assets/icons.svg#copy');
  svg.appendChild(use);
  btn.appendChild(svg);
  const codigo = valor.querySelector('.dns-valor');
  btn.addEventListener('click', () => copiarValorDns(r.valor, codigo));
  li.append(tipo, campoDns('Nome', 'dns-nome', r.nome), valor, status, btn);
  return li;
}

function dnsValido(d) {
  return !!d && typeof d === 'object' && ESTADOS_DNS.has(d.estado) && Array.isArray(d.registros);
}

function pintarDns(d) {
  const estado = document.getElementById('dnsEstado');
  const frases = [];
  if (d.estado === 'sem_dominio') frases.push('Seu domínio é gerenciado por nós; não há DNS a configurar.');
  else if (d.estado === 'falha') frases.push(`Não foi possível configurar o seu domínio. Fale com o suporte: ${CONTATO_SUPORTE}.`);
  else if (d.estado === 'verificado') frases.push(`Domínio verificado em ${formatarVerificadoDns(d.verificadoEm)}`);
  else if (d.estado === 'em_configuracao') frases.push('Estamos configurando o seu domínio.');
  else if (Object.prototype.hasOwnProperty.call(TEXTOS_SITUACAO_DNS, d.situacao)) frases.push(TEXTOS_SITUACAO_DNS[d.situacao]);
  const ativo = d.estado !== 'sem_dominio' && d.estado !== 'falha';
  if (ativo && d.dkim === 'em_geracao') frases.push('Assinatura de segurança (DKIM) em preparação, volte em alguns minutos.');
  estado.dataset.estado = d.estado;
  document.getElementById('dnsEstadoTexto').textContent = frases.join(' ');
  estado.hidden = frases.length === 0;
  // Texto só quando visível: oculto, o elemento fica vazio.
  const comAviso = d.estado === 'aguardando_publicacao' && d.aviso48h === true;
  const aviso = document.getElementById('dnsAviso');
  aviso.textContent = comAviso ? 'As mudanças podem levar até 48 h para valer.' : '';
  aviso.hidden = !comAviso;
  const comNs = ativo && d.estado !== 'verificado' && (d.nsStatus === 'ausente' || d.nsStatus === 'incorreto');
  const ns = document.getElementById('dnsNs');
  ns.textContent = comNs ? 'Os servidores do seu domínio (NS) ainda não apontam para nós.' : '';
  ns.hidden = !comNs;
  document.getElementById('dnsAcoes').hidden = !ativo;
  const lista = document.getElementById('dnsLista');
  if (ativo) {
    const rotulos = new Set();
    d.registros.forEach(r => {
      const li = criarItemDns(r, rotulos);
      if (li) lista.appendChild(li);
    });
  }
  const comItens = lista.children.length > 0;
  lista.hidden = !comItens;
  document.getElementById('dnsCabecalho').hidden = !comItens;
  document.getElementById('dnsInstrucao').hidden = !comItens;
}

// GET /api/painel/dns, na 1ª abertura da aba DNS, em "Tentar novamente" e na releitura após o 202: 200 pinta os
// estados e a lista; 401 volta ao login; 404 (verificação desligada), demais respostas, rede e corpo fora do formato,
// #dnsErro. Resposta de geração antiga é descartada.
async function carregarDns() {
  if (consultandoDns) return;
  consultandoDns = true;
  dnsCarregado = true;
  const geracao = ++geracaoDns;
  const btn = document.getElementById('btnTentarDns');
  const erro = document.getElementById('dnsErro');
  btn.disabled = true;
  erro.hidden = true;
  limparDns();
  document.getElementById('dnsCarregando').hidden = false;
  const { status, dados } = await chamarApi('/api/painel/dns', { method: 'GET' });
  if (geracao !== geracaoDns) return;
  consultandoDns = false;
  btn.disabled = false;
  document.getElementById('dnsCarregando').hidden = true;
  if (status === 200 && dnsValido(dados)) {
    pintarDns(dados);
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('dnsErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos)
    : status === 404 ? MSG_DNS_INDISPONIVEL : MSG_DNS_FALHA;
  erro.hidden = false;
}

// 429 do POST: contagem por `esperaSegundos` (inteiro 1..900; fora disso, 60) até um prazo absoluto.
function contagemVerificarDns(espera) {
  const segundos = Number.isInteger(espera) && espera >= 1 && espera <= 900 ? espera : 60;
  const prazo = Date.now() + segundos * 1000;
  const btn = document.getElementById('btnVerificarDns');
  btn.disabled = true;
  const passo = () => {
    const restante = Math.ceil((prazo - Date.now()) / 1000);
    if (restante <= 0) {
      liberarVerificarDns();
      return;
    }
    textoBotaoDns(`Tente de novo em ${restante} s`);
  };
  passo();
  timerContagemDns = setInterval(passo, 1000);
}

// POST /api/painel/dns/verificar: 202 relê o GET aos 5 s e reabilita o botão aos 60 s; 429 conta a espera; 401 volta
// ao login; 404, 503 e rede reabilitam o botão com um aviso.
async function verificarDns() {
  if (enviandoDns) return;
  enviandoDns = true;
  const geracao = geracaoDns;
  const btn = document.getElementById('btnVerificarDns');
  btn.disabled = true;
  const { status, dados } = await chamarApi('/api/painel/dns/verificar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (geracao !== geracaoDns) {
    // Geração mudada durante o POST: a resposta é descartada, mas a trava e o botão não ficam presos.
    enviandoDns = false;
    btn.disabled = false;
    return;
  }
  if (status === 202) {
    textoBotaoDns('Verificação solicitada');
    timerReleituraDns = setTimeout(() => {
      timerReleituraDns = null;
      carregarDns();
    }, RELEITURA_DNS_MS);
    timerReabilitarDns = setTimeout(() => liberarVerificarDns(), REABILITAR_DNS_MS);
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  if (status === 429) {
    contagemVerificarDns(dados?.esperaSegundos);
    return;
  }
  liberarVerificarDns();
  showToast(MSG_VERIFICAR_FALHA, 'error');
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
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('faturasErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_FATURAS_FALHA;
  erro.hidden = false;
}

/* ── DADOS CADASTRAIS (CIT-87) ── */
const MSG_DADOS_FALHA = 'Não foi possível carregar seus dados agora.';
const MSG_SALVAR_FALHA = 'Não foi possível salvar agora. Tente de novo.';
const AVISOS_DADOS = Object.freeze({
  cadastro_em_conferencia: 'Seu cadastro está em conferência.',
  cadastro_anonimizado: 'Seu cadastro não pode mais ser alterado.',
});
// Mesmo conjunto de caracteres de api/src/painel/contato.js (letras, marcas, dígitos, espaço e .,'&/()-).
const NOME_PERMITIDO = /^[\p{L}\p{M}\p{N} .,'&/()-]+$/u;
// Invisíveis que passam como letra ou marca (CGJ e preenchimentos do hangul), recusados como na API.
const NOME_INVISIVEIS = /[\u034F\u115F\u1160\u3164\uFFA0]/u;

let geracaoDados = 0;
let consultandoDados = false;
let enviandoDados = false;
let dadosCarregados = false;   // uma carga por exibição do painel; "Tentar novamente" recarrega
let dadosBase = null;          // { nome, nomeCampo, telefoneCampo }: o que foi carregado (null = formulário vazio)

// Cópia de maskPhone de assets/checkout.js.
function maskPhone(v) {
  const n = v.replace(/\D/g,'').slice(0,11);
  if (n.length <= 10) return n.replace(/(\d{2})(\d{4})(\d{0,4})/,'($1) $2-$3');
  return n.replace(/(\d{2})(\d{5})(\d{0,4})/,'($1) $2-$3');
}

function normalizarNome(nome) {
  return nome.normalize('NFC').trim().replace(/\s+/g, ' ');
}

function dadosSujo() {
  return dadosBase !== null && (document.getElementById('dadosNome').value !== dadosBase.nomeCampo
    || document.getElementById('dadosTelefone').value !== dadosBase.telefoneCampo);
}

function erroDados(campo, mostrar) {
  document.getElementById(`err-dados-${campo}`).hidden = !mostrar;
  const input = document.getElementById(campo === 'nome' ? 'dadosNome' : 'dadosTelefone');
  if (mostrar) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

// Apaga campos e leitura: a cópia do bfcache não guarda dados do cliente.
function limparDados() {
  dadosBase = null;
  document.getElementById('dadosConteudo').hidden = true;
  ['dadosNome', 'dadosTelefone'].forEach(id => { document.getElementById(id).value = ''; });
  ['dadosEmail', 'dadosDocumento'].forEach(id => { document.getElementById(id).textContent = ''; });
  erroDados('nome', false);
  erroDados('telefone', false);
}

function dadosValidos(d) {
  return !!d && typeof d === 'object' && ['nome', 'telefone', 'email', 'documento'].every(k => typeof d[k] === 'string');
}

// Tudo por value/textContent; o formulário fica limpo (igual ao carregado).
function pintarDados(d) {
  const nome = document.getElementById('dadosNome');
  const telefone = document.getElementById('dadosTelefone');
  nome.value = d.nome;
  telefone.value = maskPhone(d.telefone);
  dadosBase = { nome: d.nome, nomeCampo: nome.value, telefoneCampo: telefone.value };
  document.getElementById('dadosEmail').textContent = d.email;
  document.getElementById('dadosDocumentoRotulo').textContent = d.tipo_pessoa === 'juridica' ? 'CNPJ' : 'CPF';
  document.getElementById('dadosDocumento').textContent = d.documento;
  erroDados('nome', false);
  erroDados('telefone', false);
  document.getElementById('dadosConteudo').hidden = false;
}

// Ao abrir a seção: carrega uma vez por exibição; formulário sujo (volta do bfcache) fica como está.
function abrirDados() {
  if (dadosCarregados) return;
  if (dadosSujo()) {
    dadosCarregados = true;
    return;
  }
  carregarDados();
}

// GET /api/painel/dados: 200 pinta o formulário; 401 volta ao login; demais respostas e rede, #dadosIndisponivel.
// Resposta de geração antiga é descartada.
async function carregarDados() {
  if (consultandoDados) return;
  consultandoDados = true;
  dadosCarregados = true;
  const geracao = ++geracaoDados;
  const btn = document.getElementById('dadosTentar');
  const erro = document.getElementById('dadosIndisponivel');
  btn.disabled = true;
  limparDados();
  document.getElementById('dadosAviso').hidden = true;
  document.getElementById('dadosCarregando').hidden = !erro.hidden;
  const { status, dados } = await chamarApi('/api/painel/dados', { method: 'GET' });
  if (geracao !== geracaoDados) return;
  consultandoDados = false;
  btn.disabled = false;
  document.getElementById('dadosCarregando').hidden = true;
  if (status === 200 && dadosValidos(dados)) {
    erro.hidden = true;
    document.getElementById('dadosErroMsg').textContent = MSG_DADOS_FALHA;
    pintarDados(dados);
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('dadosErroMsg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_DADOS_FALHA;
  erro.hidden = false;
}

// POST /api/painel/dados com { nome, telefone }. Validação local igual à da API: telefone sempre com 10 ou 11
// dígitos; nome com 2 a 100 caracteres, 2 palavras com letra, caracteres permitidos e sem invisíveis só quando muda.
async function salvarDados() {
  if (enviandoDados || dadosBase === null) return;
  const nome = normalizarNome(document.getElementById('dadosNome').value);
  const telefone = document.getElementById('dadosTelefone').value.replace(/\D/g, '');
  // O gravado pode não estar em NFC: compara normalizado, como a API.
  const nomeMudou = nome !== normalizarNome(dadosBase.nome);
  const nomeOk = !nomeMudou || ([...nome].length >= 2 && [...nome].length <= 100
    && nome.split(' ').filter(p => /\p{L}/u.test(p)).length >= 2
    && NOME_PERMITIDO.test(nome) && !NOME_INVISIVEIS.test(nome));
  const telefoneOk = /^[0-9]{10,11}$/.test(telefone);
  erroDados('nome', !nomeOk);
  erroDados('telefone', !telefoneOk);
  document.getElementById('dadosAviso').hidden = true;
  if (!nomeOk || !telefoneOk) {
    document.getElementById(nomeOk ? 'dadosTelefone' : 'dadosNome').focus();
    return;
  }

  enviandoDados = true;
  const geracao = ++geracaoDados;
  const btn = document.getElementById('dadosSalvar');
  btn.disabled = true;
  const { status, dados } = await chamarApi('/api/painel/dados', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nome, telefone }),
  });
  // Envio tardio (depois do pagehide ou de outra carga) não altera a tela.
  if (geracao !== geracaoDados) return;
  enviandoDados = false;
  btn.disabled = false;
  if (status === 200 && dadosValidos(dados)) {
    pintarDados(dados);
    showToast('Dados atualizados.', 'success');
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  const codigo = dados && typeof dados.erro === 'string' ? dados.erro : '';
  if (status === 400 && Array.isArray(dados?.campos) && (dados.campos.includes('nome') || dados.campos.includes('telefone'))) {
    erroDados('nome', dados.campos.includes('nome'));
    erroDados('telefone', dados.campos.includes('telefone'));
    return;
  }
  if (status === 409 && Object.prototype.hasOwnProperty.call(AVISOS_DADOS, codigo)) {
    document.getElementById('dadosAvisoTexto').textContent = AVISOS_DADOS[codigo];
    document.getElementById('dadosAviso').hidden = false;
    return;
  }
  if (status === 409 && codigo === 'cadastro_em_alteracao') {
    showToast('Já há uma alteração em andamento. Tente de novo em instantes.', 'info');
    return;
  }
  showToast(status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_SALVAR_FALHA, 'error');
}

/* ── CANCELAMENTO (CIT-88) ── */
const MSG_CANCELAMENTO_FALHA = 'Não foi possível consultar o cancelamento agora.';
const MSG_SOLICITAR_FALHA = 'Não foi possível solicitar agora. Tente de novo ou fale com o suporte.';
const MOTIVOS_CANCELAMENTO = Object.freeze({
  preco: 'Preço',
  outro_provedor: 'Mudança para outro provedor',
  encerrou_atividade: 'Encerramento da atividade',
  insatisfacao: 'Insatisfação com o serviço',
  problema_tecnico: 'Problema técnico',
  outro: 'Outro motivo',
});

let geracaoCancelamento = 0;
let consultandoCancelamento = false;
let enviandoCancelamento = false;
let cancelamentoCarregado = false;   // uma carga por exibição do painel; "Tentar novamente" recarrega

function cancelamentoSujo() {
  return document.getElementById('cancelamento-motivo').value !== ''
    || document.getElementById('cancelamento-comentario').value !== '';
}

function erroCancelamento(campo, mostrar) {
  document.getElementById(`err-cancelamento-${campo}`).hidden = !mostrar;
  const el = document.getElementById(`cancelamento-${campo}`);
  if (mostrar) el.setAttribute('aria-invalid', 'true');
  else el.removeAttribute('aria-invalid');
}

function atualizarContador() {
  document.getElementById('cancelamento-contador').textContent = `${document.getElementById('cancelamento-comentario').value.length}/500`;
}

// Mostra uma etapa do cartão (form, confirmacao ou aberto) e esconde as outras.
function etapaCancelamento(etapa) {
  document.getElementById('cancelamento-form').hidden = etapa !== 'form';
  document.getElementById('cancelamento-confirmacao').hidden = etapa !== 'confirmacao';
  document.getElementById('cancelamento-aberto').hidden = etapa !== 'aberto';
  document.getElementById('cancelamento-conteudo').hidden = false;
}

function avisoCancelamento(texto, comSuporte) {
  document.getElementById('cancelamento-aviso-texto').textContent = texto;
  document.getElementById('cancelamento-aviso-suporte').hidden = !comSuporte;
  document.getElementById('cancelamento-aviso').hidden = false;
}

// Apaga protocolo e datas: a cópia do bfcache não guarda dados do cliente.
function limparCancelamentoAberto() {
  ['cancelamento-protocolo', 'cancelamento-encerra-em', 'cancelamento-dominios'].forEach(id => {
    document.getElementById(id).textContent = '';
  });
  document.getElementById('cancelamento-dominios').hidden = true;
  document.getElementById('cancelamento-data-pendente').textContent = '';
  document.getElementById('cancelamento-data-pendente').hidden = true;
  document.getElementById('cancelamento-encerra-texto').hidden = false;
  document.getElementById('cancelamento-aberto').hidden = true;
}

// Volta o formulário ao início (etapa 1 vazia) e esconde o cartão.
function limparCancelamento() {
  document.getElementById('cancelamento-motivo').value = '';
  document.getElementById('cancelamento-comentario').value = '';
  document.getElementById('cancelamento-resumo-motivo').textContent = '';
  atualizarContador();
  erroCancelamento('motivo', false);
  erroCancelamento('comentario', false);
  limparCancelamentoAberto();
  document.getElementById('cancelamento-form').hidden = false;
  document.getElementById('cancelamento-confirmacao').hidden = true;
  document.getElementById('cancelamento-conteudo').hidden = true;
}

// { protocolo, encerra_em, dominios_encerra_em? } ou { protocolo, data_pendente: true } (data em cálculo) do GET, do 201
// ou do 409; fora do formato → false (nada pintado).
function pintarCancelamentoAberto(d) {
  const encerra = d && typeof d === 'object' ? formatarData(d.encerra_em) : null;
  const pendente = !encerra && d?.data_pendente === true;
  if ((!encerra && !pendente) || typeof d.protocolo !== 'string' || d.protocolo === '') return false;
  limparCancelamento();
  document.getElementById('cancelamento-protocolo').textContent = d.protocolo;
  if (pendente) {
    document.getElementById('cancelamento-encerra-texto').hidden = true;
    definirTexto('cancelamento-data-pendente', 'Data de encerramento em cálculo. Você receberá a data por e-mail.');
    document.getElementById('cancelamento-data-pendente').hidden = false;
  } else {
    document.getElementById('cancelamento-encerra-em').textContent = encerra;
  }
  const dominios = formatarData(d.dominios_encerra_em);
  definirTexto('cancelamento-dominios', dominios ? `Domínios: ativos até ${dominios}` : '');
  document.getElementById('cancelamento-aviso').hidden = true;
  etapaCancelamento('aberto');
  return true;
}

// Ao abrir a seção: carrega uma vez por exibição; formulário preenchido (volta do bfcache) fica como está.
function abrirCancelamento() {
  if (cancelamentoCarregado) return;
  if (cancelamentoSujo()) {
    cancelamentoCarregado = true;
    return;
  }
  carregarCancelamento();
}

// GET /api/painel/cancelamento: 200 mostra a etapa 1 ou o estado aberto; 401 volta ao login; demais respostas e rede,
// #cancelamento-indisponivel. Resposta de geração antiga é descartada.
async function carregarCancelamento() {
  if (consultandoCancelamento) return;
  consultandoCancelamento = true;
  cancelamentoCarregado = true;
  const geracao = ++geracaoCancelamento;
  const btn = document.getElementById('cancelamento-tentar');
  const erro = document.getElementById('cancelamento-indisponivel');
  btn.disabled = true;
  limparCancelamento();
  document.getElementById('cancelamento-aviso').hidden = true;
  document.getElementById('cancelamento-carregando').hidden = !erro.hidden;
  const { status, dados } = await chamarApi('/api/painel/cancelamento', { method: 'GET' });
  if (geracao !== geracaoCancelamento) return;
  consultandoCancelamento = false;
  btn.disabled = false;
  document.getElementById('cancelamento-carregando').hidden = true;
  if (status === 200 && dados && (dados.aberta === false || (dados.aberta === true && pintarCancelamentoAberto(dados)))) {
    erro.hidden = true;
    document.getElementById('cancelamento-erro-msg').textContent = MSG_CANCELAMENTO_FALHA;
    if (dados.aberta === false) etapaCancelamento('form');
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('cancelamento-erro-msg').textContent = status === 429 ? mensagemLimite(dados?.esperaSegundos) : MSG_CANCELAMENTO_FALHA;
  erro.hidden = false;
}

// Etapa 1 → 2: motivo obrigatório; comentário obrigatório (sem contar espaços) em "Outro motivo".
function continuarCancelamento() {
  const motivo = document.getElementById('cancelamento-motivo').value;
  const motivoOk = Object.prototype.hasOwnProperty.call(MOTIVOS_CANCELAMENTO, motivo);
  const comentarioOk = motivo !== 'outro' || document.getElementById('cancelamento-comentario').value.trim() !== '';
  erroCancelamento('motivo', !motivoOk);
  erroCancelamento('comentario', motivoOk && !comentarioOk);
  if (!motivoOk || !comentarioOk) {
    document.getElementById(motivoOk ? 'cancelamento-comentario' : 'cancelamento-motivo').focus();
    return;
  }
  document.getElementById('cancelamento-resumo-motivo').textContent = MOTIVOS_CANCELAMENTO[motivo];
  etapaCancelamento('confirmacao');
  document.getElementById('cancelamento-confirmacao-titulo').focus();
}

function voltarCancelamento() {
  etapaCancelamento('form');
  document.getElementById('cancelamento-motivo').focus();
}

// POST /api/painel/cancelamento com { motivo, comentario? } (comentário vazio não vai; \r\n vira \n). Em toda falha
// o formulário fica com o que foi preenchido.
async function confirmarCancelamento() {
  if (enviandoCancelamento) return;
  const motivo = document.getElementById('cancelamento-motivo').value;
  const comentario = document.getElementById('cancelamento-comentario').value.replace(/\r\n?/g, '\n');
  const corpo = comentario.trim() === '' ? { motivo } : { motivo, comentario };

  enviandoCancelamento = true;
  const geracao = ++geracaoCancelamento;
  const btn = document.getElementById('cancelamento-confirmar');
  btn.disabled = true;
  document.getElementById('cancelamento-aviso').hidden = true;
  const { status, dados } = await chamarApi('/api/painel/cancelamento', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  // Envio tardio (depois do pagehide ou de outra carga) não altera a tela.
  if (geracao !== geracaoCancelamento) return;
  if (status === 0) {
    // Sem resposta (rede ou prazo): a solicitação pode ter sido gravada. Confere pelo GET sem apagar o formulário;
    // aberta → estado aberto; senão, o aviso de falha abaixo.
    const lida = await chamarApi('/api/painel/cancelamento', { method: 'GET' });
    if (geracao !== geracaoCancelamento) return;
    if (contaSuspensa(lida.status, lida.dados)) return;
    if (lida.status === 200 && lida.dados?.aberta === true && pintarCancelamentoAberto(lida.dados)) {
      enviandoCancelamento = false;
      btn.disabled = false;
      return;
    }
  }
  enviandoCancelamento = false;
  btn.disabled = false;
  const codigo = dados && typeof dados.erro === 'string' ? dados.erro : '';
  if (status === 201 || (status === 409 && codigo === 'cancelamento_ja_solicitado')) {
    // Corpo fora do formato: a solicitação existe; o GET a mostra.
    if (!pintarCancelamentoAberto(dados)) carregarCancelamento();
    return;
  }
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  // 400 da regra (`['comentario']`) ou do schema (`[{ campo, mensagem }]`).
  const campos = status === 400 && Array.isArray(dados?.campos)
    ? dados.campos.map(c => (typeof c === 'string' ? c : c?.campo)).filter(c => c === 'motivo' || c === 'comentario')
    : [];
  if (campos.length > 0) {
    etapaCancelamento('form');
    erroCancelamento('motivo', campos.includes('motivo'));
    erroCancelamento('comentario', campos.includes('comentario'));
    document.getElementById(`cancelamento-${campos[0]}`).focus();
    return;
  }
  if (status === 409 && codigo === 'cancelamento_em_andamento') {
    showToast('Já há uma solicitação em andamento. Tente de novo em instantes.', 'info');
    return;
  }
  if (status === 409 && codigo === 'sem_servico_ativo') {
    avisoCancelamento('Não há serviço ativo para cancelar.', false);
    return;
  }
  if (status === 429) {
    avisoCancelamento(mensagemLimite(dados?.esperaSegundos), false);
    return;
  }
  avisoCancelamento(MSG_SOLICITAR_FALHA, true);
}

/* ── EXCLUSÃO DE DADOS (CIT-101) ── */
const MSG_EXCLUSAO_FALHA = 'Não foi possível registrar o pedido agora. Tente de novo ou escreva para';
const ESTADOS_EXCLUSAO = ['exclusao-servico-ativo', 'exclusao-pedido-em-aberto', 'exclusao-pedir', 'exclusao-aberto'];

let geracaoExclusao = 0;
let consultandoExclusao = false;
let enviandoExclusao = false;

// Mostra um estado do cartão (id de ESTADOS_EXCLUSAO) e esconde os outros; null esconde o cartão.
function estadoExclusao(id) {
  ESTADOS_EXCLUSAO.forEach(e => { document.getElementById(e).hidden = e !== id; });
  document.getElementById('exclusao').hidden = id === null;
}

// Apaga protocolo e data e esconde o cartão: a cópia do bfcache não guarda dados do cliente.
function limparExclusao() {
  document.getElementById('exclusao-protocolo').textContent = '';
  document.getElementById('exclusao-data').textContent = '';
  estadoExclusao(null);
}

const MSG_EXCLUSAO_RECEBIDA = 'Recebido. Nossa equipe analisa o pedido e responde pelo e-mail da sua conta.';

// { aberta: true, protocolo, solicitado_em, estado, prazo } do GET ou do 409 (201 sem estado); fora do formato → false
// (nada pintado). `aprovada` (CIT-382) mostra o prazo da anonimização.
function pintarExclusaoAberta(d) {
  if (!d || typeof d !== 'object' || typeof d.protocolo !== 'string' || d.protocolo === '') return false;
  document.getElementById('exclusao-protocolo').textContent = d.protocolo;
  document.getElementById('exclusao-data').textContent = formatarDataCaixa(d.solicitado_em);
  const aprovada = d.estado === 'aprovada';
  document.getElementById('exclusao-situacao').textContent = aprovada ? 'Aprovado' : 'Em análise';
  document.getElementById('exclusao-status').textContent = aprovada
    ? `Aprovado. Seus dados pessoais serão anonimizados a partir de ${formatarDataCaixa(d.prazo)}.`
    : MSG_EXCLUSAO_RECEBIDA;
  estadoExclusao('exclusao-aberto');
  return true;
}

// Corpo 200 do GET → estado; fora do formato → false.
function pintarExclusao(d) {
  if (!d || typeof d !== 'object') return false;
  if (d.aberta === true) return pintarExclusaoAberta(d);
  if (d.aberta !== false) return false;
  if (d.servico_ativo === true) estadoExclusao('exclusao-servico-ativo');
  else if (d.pedido_em_aberto === true) estadoExclusao('exclusao-pedido-em-aberto');
  else estadoExclusao('exclusao-pedir');
  return true;
}

// GET /api/painel/exclusao a cada abertura da seção: 200 mostra o estado; 401 volta ao login; demais respostas e rede,
// #exclusao-indisponivel. Resposta de geração antiga é descartada.
async function carregarExclusao() {
  if (consultandoExclusao || enviandoExclusao) return;
  consultandoExclusao = true;
  const geracao = ++geracaoExclusao;
  const btn = document.getElementById('exclusao-tentar');
  const erro = document.getElementById('exclusao-indisponivel');
  btn.disabled = true;
  limparExclusao();
  document.getElementById('exclusao-carregando').hidden = !erro.hidden;
  const { status, dados } = await chamarApi('/api/painel/exclusao', { method: 'GET' });
  if (geracao !== geracaoExclusao) return;
  consultandoExclusao = false;
  btn.disabled = false;
  document.getElementById('exclusao-carregando').hidden = true;
  if (status === 200 && pintarExclusao(dados)) {
    erro.hidden = true;
    return;
  }
  limparExclusao();
  if (contaSuspensa(status, dados)) return;
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  erro.hidden = false;
}

/* Diálogo de confirmação: foco no título, Tab preso nos controles visíveis, resto da página inerte. */
function dialogoExclusaoAberto() {
  return !document.getElementById('exclusao-fundo').hidden;
}

function controlesDialogoExclusao() {
  return [...document.getElementById('exclusao-dialogo').querySelectorAll('input, button, a[href]')]
    .filter(el => !el.disabled && el.getClientRects().length > 0);
}

// Aviso dentro do diálogo; o foco (perdido quando "Confirmar exclusão" ficou desabilitado no envio) volta a ele.
function avisoExclusao(texto, comSuporte) {
  document.getElementById('exclusao-aviso-texto').textContent = texto;
  document.getElementById('exclusao-aviso-suporte').hidden = !comSuporte;
  document.getElementById('exclusao-aviso').hidden = false;
  document.getElementById('exclusao-confirmar').focus();
}

// Elementos marcados `inert` ao abrir o diálogo; só eles são liberados ao fechar.
let elementosInertesExclusao = [];

function abrirDialogoExclusao() {
  document.getElementById('exclusao-ciente').checked = false;
  document.getElementById('exclusao-confirmar').disabled = true;
  document.getElementById('exclusao-aviso').hidden = true;
  elementosInertesExclusao = [...document.querySelectorAll('body > *:not(#exclusao-fundo):not(script)')];
  elementosInertesExclusao.forEach(el => { el.inert = true; });
  document.getElementById('exclusao-fundo').hidden = false;
  document.getElementById('exclusao-dialogo-titulo').focus();
}

// Fecha sem POST (Cancelar, Esc, clique fora) ou depois da resposta; `foco` recebe o foco (null: nenhum).
function fecharDialogoExclusao(foco) {
  if (!dialogoExclusaoAberto()) return;
  document.getElementById('exclusao-fundo').hidden = true;
  elementosInertesExclusao.forEach(el => { el.inert = false; });
  elementosInertesExclusao = [];
  if (foco && foco.getClientRects().length > 0) foco.focus();
}

function cancelarDialogoExclusao() {
  if (enviandoExclusao) return;
  fecharDialogoExclusao(document.getElementById('exclusao-solicitar'));
}

function teclaDialogoExclusao(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelarDialogoExclusao();
    return;
  }
  if (e.key !== 'Tab') return;
  const controles = controlesDialogoExclusao();
  if (controles.length === 0) {
    e.preventDefault();
    return;
  }
  const primeiro = controles[0];
  const ultimo = controles[controles.length - 1];
  const atual = document.activeElement;
  const fora = !controles.includes(atual);
  if (e.shiftKey && (atual === primeiro || fora)) {
    e.preventDefault();
    ultimo.focus();
  } else if (!e.shiftKey && (atual === ultimo || fora)) {
    e.preventDefault();
    primeiro.focus();
  }
}

// POST /api/painel/exclusao com { confirmacao: true }. Em falha o diálogo fica aberto com a caixa marcada.
async function confirmarExclusao() {
  if (enviandoExclusao || !document.getElementById('exclusao-ciente').checked) return;
  enviandoExclusao = true;
  const geracao = ++geracaoExclusao;
  consultandoExclusao = false;
  const btn = document.getElementById('exclusao-confirmar');
  btn.disabled = true;
  document.getElementById('exclusao-aviso').hidden = true;
  const { status, dados } = await chamarApi('/api/painel/exclusao', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmacao: true }),
  });
  // Envio tardio (depois do pagehide ou de outra carga) não altera a tela.
  if (geracao !== geracaoExclusao) return;
  enviandoExclusao = false;
  btn.disabled = !document.getElementById('exclusao-ciente').checked;
  const codigo = dados && typeof dados.erro === 'string' ? dados.erro : '';
  if (status === 201 || (status === 409 && codigo === 'exclusao_ja_solicitada')) {
    fecharDialogoExclusao(null);
    // Corpo fora do formato: o pedido existe; o GET o mostra.
    if (!pintarExclusaoAberta(dados)) {
      carregarExclusao();
      return;
    }
    document.getElementById('exclusao-aberto-titulo').focus();
    if (status === 201) showToast(`Pedido de exclusão registrado. Protocolo ${dados.protocolo}.`, 'success');
    return;
  }
  if (status === 409 && codigo === 'servico_ativo') {
    fecharDialogoExclusao(null);
    estadoExclusao('exclusao-servico-ativo');
    document.getElementById('exclusao-ir-cancelamento').focus();
    return;
  }
  if (status === 409 && codigo === 'pedido_em_aberto') {
    fecharDialogoExclusao(null);
    estadoExclusao('exclusao-pedido-em-aberto');
    document.getElementById('exclusao-pedido-em-aberto').focus();
    return;
  }
  if (contaSuspensa(status, dados)) {
    fecharDialogoExclusao(null);
    return;
  }
  if (status === 401) {
    fecharDialogoExclusao(null);
    ocultarPainel();
    irParaLogin();
    return;
  }
  if (status === 429) {
    avisoExclusao(mensagemLimite(dados?.esperaSegundos), false);
    return;
  }
  avisoExclusao(MSG_EXCLUSAO_FALHA, true);
}

/* ── CONTA SUSPENSA (CIT-355) ── */
const ROTULOS_TIPO_SUSPENSAO = Object.freeze({ contas: 'Contas de e-mail', dominios: 'Domínio' });
const MAX_FATURAS_SUSPENSAO = 10;

let geracaoSuspensao = 0;
let consultandoSuspensao = false;   // trava do duplo clique em "Tentar novamente"

// Apaga a lista e os estados: a cópia do bfcache e a próxima sessão não guardam faturas.
function limparSuspensao() {
  document.getElementById('suspensaoFaturas').textContent = '';
  ['suspensaoFaturas', 'suspensaoCarregando', 'suspensaoErro', 'suspensaoSemLink', 'suspensaoSemFaturas', 'btnSuspensaoTentar'].forEach(id => {
    document.getElementById(id).hidden = true;
  });
}

// Sessão 200 com modo restrito: menu oculto, só #sec-suspensao, sem hash, sem carga de outra seção.
function entrarModoRestrito() {
  document.body.classList.add('modo-restrito');
  // Respostas e timers pendentes das seções (releitura e 429 do DNS) são descartados, como em ocultarPainel.
  liberarVerificarDns();
  geracaoResumo++;
  geracaoCaixas++;
  geracaoFaturas++;
  geracaoDados++;
  geracaoCancelamento++;
  geracaoExclusao++;
  geracaoDns++;
  consultandoResumo = consultandoCaixas = consultandoFaturas = consultandoDados = consultandoCancelamento = consultandoExclusao = consultandoDns = false;
  enviandoDados = enviandoCancelamento = enviandoExclusao = false;
  fecharDialogoExclusao(null);
  // O hash fica na URL (reload depois da reativação abre a seção, CA3), mas o irParaLogin não o grava como destino.
  hashDoRestrito = true;
  document.querySelectorAll('.sidebar-nav .nav-item').forEach(n => {
    n.hidden = true;
    n.classList.remove('active');
  });
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  document.getElementById('sec-suspensao').classList.add('active');
  document.getElementById('topbarTitle').textContent = 'Conta suspensa';
  closeSidebar();
  carregarSuspensao();
}

function campoSuspensao(classe, texto) {
  const span = document.createElement('span');
  span.className = classe;
  span.textContent = texto;
  return span;
}

// Item fora do formato → null (ignorado). Tudo por textContent; link só em `aberta` e com URL aprovada.
function criarItemSuspensao(f) {
  if (!f || typeof f !== 'object' || !Object.prototype.hasOwnProperty.call(ROTULOS_TIPO_SUSPENSAO, f.tipo)
    || (f.situacao !== 'aberta' && f.situacao !== 'paga')) return null;
  const vencimento = formatarData(f.vencimento);
  if (!vencimento) return null;
  const li = document.createElement('li');
  li.className = 'suspensao-item';
  li.dataset.fatura = f.tipo;
  const dados = document.createElement('div');
  dados.className = 'suspensao-dados';
  dados.append(campoSuspensao('suspensao-tipo', ROTULOS_TIPO_SUSPENSAO[f.tipo]), campoSuspensao('suspensao-vencimento', `Vence em ${vencimento}`));
  if (f.situacao === 'aberta' && inteiroNaoNegativo(f.valor_centavos)) dados.appendChild(campoSuspensao('suspensao-valor', formatarReais(f.valor_centavos)));
  li.appendChild(dados);
  if (f.situacao === 'paga') {
    li.appendChild(campoSuspensao('suspensao-paga', 'Pagamento identificado.'));
    return li;
  }
  const url = urlFaturaSegura(f.pagar_url);
  if (url) {
    const a = document.createElement('a');
    a.className = 'btn btn-primary suspensao-pagar';
    a.setAttribute('href', url);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.textContent = 'Pagar a fatura';
    li.appendChild(a);
  }
  return li;
}

function pintarSuspensao(d) {
  const lista = document.getElementById('suspensaoFaturas');
  d.faturas.slice(0, MAX_FATURAS_SUSPENSAO).forEach(f => {
    const li = criarItemSuspensao(f);
    if (li) lista.appendChild(li);
  });
  const vazia = lista.children.length === 0;
  lista.hidden = vazia;
  document.getElementById('suspensaoSemFaturas').hidden = !vazia;
  const indisponivel = d.indisponivel === true;
  document.getElementById('suspensaoSemLink').hidden = !indisponivel;
  document.getElementById('btnSuspensaoTentar').hidden = !indisponivel;
}

// GET /api/painel/suspensao, ao entrar no modo restrito e em "Tentar novamente": 200 pinta a lista (ou o vazio); 401
// volta ao login; demais respostas, rede e corpo fora do formato, #suspensaoErro. Resposta de geração antiga é descartada.
async function carregarSuspensao() {
  if (consultandoSuspensao) return;
  consultandoSuspensao = true;
  const geracao = ++geracaoSuspensao;
  const btn = document.getElementById('btnSuspensaoTentar');
  btn.disabled = true;
  limparSuspensao();
  document.getElementById('suspensaoCarregando').hidden = false;
  const { status, dados } = await chamarApi('/api/painel/suspensao', { method: 'GET' });
  if (geracao !== geracaoSuspensao) return;
  consultandoSuspensao = false;
  btn.disabled = false;
  document.getElementById('suspensaoCarregando').hidden = true;
  if (status === 200 && dados && typeof dados === 'object' && Array.isArray(dados.faturas)) {
    pintarSuspensao(dados);
    return;
  }
  if (status === 401) {
    ocultarPainel();
    irParaLogin();
    return;
  }
  document.getElementById('suspensaoErro').hidden = false;
  btn.hidden = false;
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
    // Logout não é saída por 401: o próximo login começa no Dashboard (CIT-345).
    try { sessionStorage.removeItem(CHAVE_DESTINO); } catch { /* sem sessionStorage */ }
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
document.getElementById('btnPainelTentar').addEventListener('click', () => {
  reconsultaPorSuspensao = false;
  carregarSessao();
});
document.getElementById('btnResumoTentar').addEventListener('click', () => carregarResumo());
document.getElementById('btnTentarCaixas').addEventListener('click', () => carregarCaixas());
document.getElementById('btnAtualizarCaixas').addEventListener('click', () => carregarCaixas());
document.getElementById('btnCriarCaixa').addEventListener('click', () => abrirCriarCaixa());
document.getElementById('caixaCancelar').addEventListener('click', () => {
  fecharCriarCaixa();
  document.getElementById('btnCriarCaixa').focus();
});
document.querySelectorAll('input[name="caixaTamanho"]').forEach(el => {
  el.addEventListener('change', () => consultarPrevia(el.value));
});
document.getElementById('formCriarCaixa').addEventListener('submit', (e) => {
  e.preventDefault();
  confirmarCriarCaixa();
});
document.getElementById('senha-caixa-cancelar').addEventListener('click', () => cancelarSenhaCaixa());
document.getElementById('senha-caixa-form').addEventListener('submit', e => {
  e.preventDefault();
  confirmarSenhaCaixa();
});
document.getElementById('senha-caixa-fundo').addEventListener('click', e => {
  if (e.target === e.currentTarget) cancelarSenhaCaixa();
});
document.getElementById('btnCancelarExclusao').addEventListener('click', () => cancelarExcluirCaixa());
document.getElementById('fConfirmaEndereco').addEventListener('input', () => atualizarExcluirCaixa());
document.getElementById('formExcluirCaixa').addEventListener('submit', e => {
  e.preventDefault();
  confirmarExcluirCaixa();
});
document.getElementById('excluirCaixaFundo').addEventListener('click', e => {
  if (e.target === e.currentTarget) cancelarExcluirCaixa();
});
document.getElementById('faturasTentar').addEventListener('click', () => carregarFaturas());
document.getElementById('btnTentarDns').addEventListener('click', () => carregarDns());
document.getElementById('btnVerificarDns').addEventListener('click', () => verificarDns());
document.getElementById('dadosTentar').addEventListener('click', () => carregarDados());
document.getElementById('dadosTelefone').addEventListener('input', e => { e.target.value = maskPhone(e.target.value); });
document.getElementById('formDados').addEventListener('submit', e => {
  e.preventDefault();
  salvarDados();
});
document.getElementById('cancelamento-tentar').addEventListener('click', () => carregarCancelamento());
document.getElementById('cancelamento-comentario').addEventListener('input', () => atualizarContador());
document.getElementById('cancelamento-form').addEventListener('submit', e => {
  e.preventDefault();
  continuarCancelamento();
});
document.getElementById('cancelamento-voltar').addEventListener('click', () => voltarCancelamento());
document.getElementById('cancelamento-confirmar').addEventListener('click', () => confirmarCancelamento());
document.getElementById('btnSuspensaoTentar').addEventListener('click', () => carregarSuspensao());
document.getElementById('exclusao-tentar').addEventListener('click', () => carregarExclusao());
document.getElementById('exclusao-ir-cancelamento').addEventListener('click', () => navigate('cancelamento'));
document.getElementById('exclusao-solicitar').addEventListener('click', () => abrirDialogoExclusao());
document.getElementById('exclusao-ciente').addEventListener('change', e => {
  document.getElementById('exclusao-confirmar').disabled = enviandoExclusao || !e.target.checked;
});
document.getElementById('exclusao-cancelar').addEventListener('click', () => cancelarDialogoExclusao());
document.getElementById('exclusao-confirmar').addEventListener('click', () => confirmarExclusao());
// No documento (e não no diálogo): o foco pode cair no body quando o botão focado é desabilitado durante o envio.
document.addEventListener('keydown', e => {
  if (dialogoExclusaoAberto()) teclaDialogoExclusao(e);
  if (senhaCaixaAberta()) teclaDialogoCaixa(e, 'senha-caixa-dialogo', cancelarSenhaCaixa);
  if (excluirCaixaAberta()) teclaDialogoCaixa(e, 'dlgExcluirCaixa', cancelarExcluirCaixa);
});
document.getElementById('exclusao-fundo').addEventListener('click', e => {
  if (e.target === e.currentTarget) cancelarDialogoExclusao();
});

if (origem) {
  carregarSessao();
  // CIT-345: hash da URL abre a seção (desconhecido → Dashboard); com a sessão pendente, o 200 aplica o hash.
  window.addEventListener('hashchange', () => {
    if (document.body.classList.contains('sessao-pendente')) return;
    navigate(secaoDoHash() || 'dashboard');
  });
  // bfcache: a cópia guardada sai sem o e-mail, o resumo nem as faturas e, ao voltar, a sessão é consultada de novo.
  // (consultandoSessao volta a false para o pageshow reconsultar mesmo com o fetch da ida ainda pendente)
  window.addEventListener('pagehide', () => { consultandoSessao = false; ocultarPainel(); });
  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    saindo = false;
    document.getElementById('btnSair').disabled = false;
    reconsultaPorSuspensao = false;
    carregarSessao();
  });
}
