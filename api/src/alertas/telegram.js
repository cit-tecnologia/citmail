// Alertas pelo Telegram (ADR 0011): job esgotado (CIT-56), resultado do webhook do
// Asaas (`tipo: 'webhook'`, CIT-64), e-mail parado (`tipo: 'email_parado'`, CIT-65) e
// tarefa de domínio (`tipo: 'dominio'`, CIT-77) e cancelamento solicitado (`tipo:
// 'cancelamento'`, CIT-88) e alteração da quantidade de contas da assinatura (`tipo: 'assinatura'`,
// CIT-83) e cancelamento sem data de encerramento (`tipo: 'cancelamento_sem_data'`, CIT-289) e efetivação do
// cancelamento (`tipo: 'cancelamento_efetivacao'` e `'cancelamento_pendencia_financeira'`, CIT-290) e expiração
// do pedido não pago (`tipo: 'expiracao_pedido'`, `'expiracao_fatura_paga'` e `'expiracao_pagamento_parcial'`,
// CIT-291) e provisionamento parado (`tipo: 'provisionamento'`, CIT-68) e DNS do domínio (`tipo: 'dns'`, CIT-333) e inadimplência parada (`tipo: 'inadimplencia'`, CIT-79) e pedido de exclusão de dados (`tipo: 'exclusao'`, CIT-101) e aprovação dele (`tipo: 'exclusao_aprovada'`, CIT-382) e anonimização bloqueada ou com falha (`tipo: 'exclusao_execucao'`, CIT-382) e queda ou normalização de alvo monitorado (`tipo: 'disponibilidade'`, CIT-96, enviado direto pelo monitor, fora da fila). O texto leva só ids e códigos, nunca dado pessoal (nem o nome do
// domínio: o detalhe é pela CLI `npm run dominio`; nem o motivo ou o comentário do cancelamento).
// O token vai na URL: nunca entra em log nem no erro lançado (erro novo, sem `cause`,
// porque a `cause` do `fetch` pode repetir a URL).


const UUID_ESTRITO = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CODIGO = /^[a-z][a-z0-9_]{0,47}$/
const PROTOCOLO = /^CAN-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$/
const DATA = /^\d{4}-\d{2}-\d{2}$/
const LIMITE_MS = 10000

export class ErroTelegram extends Error {
  constructor(mensagem) {
    super(mensagem)
    this.name = 'ErroTelegram'
  }
}

// `pedidoId` fora do formato UUID estrito vira `-`: o campo não carrega texto livre.
export function pedidoSeguro(pedidoId) {
  return typeof pedidoId === 'string' && UUID_ESTRITO.test(pedidoId) ? pedidoId : '-'
}

// `codigo` fora do padrão de código vira `-`.
export function codigoSeguro(codigo) {
  return typeof codigo === 'string' && CODIGO.test(codigo) ? codigo : '-'
}

// Protocolo do cancelamento e data `AAAA-MM-DD` (CIT-88) ou o literal `pendente` (registro sem
// data, CIT-289); fora do formato viram `-`.
const protocoloSeguro = (protocolo) => typeof protocolo === 'string' && PROTOCOLO.test(protocolo) ? protocolo : '-'
// Protocolo do pedido de exclusão de dados (CIT-101); fora do formato vira `-`.
const PROTOCOLO_EXCLUSAO = /^EXC-[0-9]{8}-[0-9A-HJKMNP-TV-Z]{8}$/
const protocoloExclusaoSeguro = (protocolo) =>
  typeof protocolo === 'string' && PROTOCOLO_EXCLUSAO.test(protocolo) ? protocolo : '-'
// Códigos da anonimização não executada (CIT-382); outro vira `-`.
const CODIGOS_EXCLUSAO = new Set(['bloqueada', 'falha', 'pedido_parado'])
const codigoExclusaoSeguro = (codigo) => CODIGOS_EXCLUSAO.has(codigo) ? codigo : '-'

// Chave do add-on (CIT-76), com maiúsculas (`grupoEmail`); fora do formato vira `-`.
const CHAVE_ADDON = /^[a-zA-Z][a-zA-Z0-9]{1,31}$/
export const chaveAddonSegura = (chave) => typeof chave === 'string' && CHAVE_ADDON.test(chave) ? chave : '-'
const dataSegura = (data) => data === 'pendente' || (typeof data === 'string' && DATA.test(data)) ? data : '-'

// Códigos do alerta de tarefa de domínio (CIT-77); outro vira `-`.
const CODIGOS_DOMINIO = new Set([
  'tarefa_registro', 'tarefa_registro_contas_pendentes', 'lembrete_registro', 'renovacao_paga', 'renovacao_pendente'
])

function codigoDominioSeguro(codigo) {
  return CODIGOS_DOMINIO.has(codigo) ? codigo : '-'
}

// Códigos do alerta de alteração da assinatura (CIT-83); outro vira `-`.
const CODIGOS_ASSINATURA = new Set([
  'asaas_indisponivel', 'resposta_invalida', 'banco_apos_asaas', 'cas_apos_asaas', 'marca_falhou',
  'valor_desconhecido', 'assinatura_inativa', 'pendente_antiga'
])

function codigoAssinaturaSeguro(codigo) {
  return CODIGOS_ASSINATURA.has(codigo) ? codigo : '-'
}

// Pendências financeiras e tipo da assinatura do alerta de pendência (CIT-290); outro vira `-`.
const CODIGOS_PENDENCIA = new Set(['divida_em_aberto', 'paga_apos_encerramento', 'a_conferir'])
const TIPOS_ASSINATURA = new Set(['contas', 'dominios'])
const pendenciaSegura = (codigo) => CODIGOS_PENDENCIA.has(codigo) ? codigo : '-'
const tipoAssinaturaSeguro = (tipo) => TIPOS_ASSINATURA.has(tipo) ? tipo : '-'
// Contador de falhas: inteiro não negativo, senão `-`.
const contagemSegura = (n) => Number.isInteger(n) && n >= 0 ? String(n) : '-'

// Códigos da expiração do pedido (CIT-291); outro vira `-`.
const CODIGOS_EXPIRACAO = new Set([
  'http_5xx', 'http_429', 'timeout', 'rede', 'resposta_invalida', 'banco', 'cobranca_restante',
  'assinatura_nao_removida', 'orcamento_esgotado',
  'sem_cobranca', 'faturas_demais', 'remocao_recusada', 'assinatura_removida_fora', 'conflito'
])
const CODIGOS_FATURA_PAGA = new Set(['fatura_paga', 'em_analise_de_risco', 'status_desconhecido'])
const codigoExpiracaoSeguro = (codigo) => CODIGOS_EXPIRACAO.has(codigo) ? codigo : '-'
const codigoFaturaPagaSeguro = (codigo) => CODIGOS_FATURA_PAGA.has(codigo) ? codigo : '-'

// Códigos do alerta de provisionamento (CIT-68): os de `falha_motivo` em `falha_no_provisionamento`; outro
// vira `-`.
const CODIGOS_PROVISIONAMENTO = new Set([
  'sem_licenca', 'conflito_dominio', 'conflito_caixa', 'resposta_invalida', 'recusado', 'dados_invalidos',
  'esgotado', 'config_invalida'
])
const codigoProvisionamentoSeguro = (codigo) => CODIGOS_PROVISIONAMENTO.has(codigo) ? codigo : '-'

// Códigos do alerta de DNS (CIT-333): os de `dns_falha_motivo` mais os de `dns_alerta_estado` (CIT-74); outro vira `-`.
const CODIGOS_DNS = new Set([
  'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado', 'config_invalida', 'inelegivel', 'dns_divergente',
  'dns_regressao', 'dns_nao_verificado', 'verificacao_falha'
])
const codigoDnsSeguro = (codigo) => CODIGOS_DNS.has(codigo) ? codigo : '-'

// Códigos do alerta de inadimplência (CIT-79): os de `inadimplencia_conta.falha_codigo` (mesma lista de
// `CODIGOS_FALHA` em `inadimplencia/vocabulario.js`); outro vira `-`.
const CODIGOS_INADIMPLENCIA = new Set([
  'caixa_inexistente', 'config_invalida', 'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado'
])
const codigoInadimplenciaSeguro = (codigo) => CODIGOS_INADIMPLENCIA.has(codigo) ? codigo : '-'

// Códigos do alerta de operação de caixa (CIT-84); outro vira `-`.
// Cópia de `CODIGOS_ALERTA` de `caixas/vocabulario.js`: este arquivo só importa módulos node:, porque o monitor o usa
// sem instalar dependências. Um teste confere as duas listas.
export const CODIGOS_CAIXA = Object.freeze([
  'caixa_existente', 'sem_licenca', 'valor_mudou', 'conta_indisponivel', 'cobranca_recusada',
  'servico_recusou', 'servico_indisponivel', 'assinatura_encerrada', 'cobranca_sem_caixa', 'minimo_do_tipo',
  'limite_de_addons', 'cobranca_em_ajuste', 'cancelamento_solicitado', 'exclusao_indisponivel',
  'cobranca_divergente', 'posse_divergente', 'cobranca_pendente', 'cobranca_indisponivel', 'caixa_na_lixeira',
  'caixa_sem_leitura', 'skymail_indisponivel', 'trava_ocupada', 'aguardando_incerto', 'prazo', 'erro_interno'
])
const codigoCaixaSeguro = (codigo) => CODIGOS_CAIXA.includes(codigo) ? codigo : '-'

// Alerta de disponibilidade (CIT-96): listas fechadas; outro valor vira `-`. Nunca URL, IP nem corpo da resposta.
const ALVOS_DISPONIBILIDADE = new Set(['api', 'landing'])
const AMBIENTES_DISPONIBILIDADE = new Set(['producao', 'homologacao'])
const ESTADOS_DISPONIBILIDADE = new Set(['fora', 'normalizado'])
const CODIGO_DISPONIBILIDADE = /^(rede|timeout|corpo_invalido|http_[1-5][0-9]{2})$/
const daLista = (lista) => (valor) => lista.has(valor) ? valor : '-'
const alvoDisponibilidadeSeguro = daLista(ALVOS_DISPONIBILIDADE)
const ambienteDisponibilidadeSeguro = daLista(AMBIENTES_DISPONIBILIDADE)
const estadoDisponibilidadeSeguro = daLista(ESTADOS_DISPONIBILIDADE)
const codigoDisponibilidadeSeguro = (codigo) => typeof codigo === 'string' && CODIGO_DISPONIBILIDADE.test(codigo) ? codigo : '-'

// Alerta de backup (CIT-95, CIT-411): unidade de uma lista fechada; ausente = homologação; outro valor vira `-`.
export const UNIDADE_BACKUP_HOMOLOG = 'citmail-homolog-backup.service'
export const UNIDADES_BACKUP = Object.freeze([UNIDADE_BACKUP_HOMOLOG, 'citmail-backup.service'])
const unidadeBackupSegura = (unidade) =>
  unidade === undefined ? UNIDADE_BACKUP_HOMOLOG : UNIDADES_BACKUP.includes(unidade) ? unidade : '-'

// Sete formatos: `{ jobId, job, pedidoId }` (job esgotado),
// `{ tipo: 'webhook', codigo, brutoId, pedidoId }` (webhook do Asaas),
// `{ tipo: 'email_parado', envioId }` (e-mail pendente há mais de `EMAIL_PARADO_HORAS`),
// `{ tipo: 'dominio', codigo, tarefaId, pedidoId }` (tarefa de registro ou renovação) e
// `{ tipo: 'cancelamento', solicitacaoId, contaId, protocolo, encerraEm }` (cancelamento
// solicitado pelo titular; `encerraEm` `pendente` quando registrado sem data, CIT-289) e `{ tipo: 'assinatura', codigo, alteracaoId, assinaturaId }` (alteração
// da quantidade de contas pendente ou falha, CIT-83), com os ids validados.
export function montarTextoAlerta(dados = {}) {
  // `{ tipo: 'backup', unidade }` (CIT-95, CIT-411): falha da unidade de backup do banco; só a unidade, da lista.
  if (dados.tipo === 'backup') return `Backup do banco falhou: unidade=${unidadeBackupSegura(dados.unidade)}`
  // `{ tipo: 'disponibilidade', alvo, ambiente, estado, codigo, minutos, simulado }` (CIT-96): queda ou normalização.
  if (dados.tipo === 'disponibilidade') {
    return `Disponibilidade: alvo=${alvoDisponibilidadeSeguro(dados.alvo)} ` +
      `ambiente=${ambienteDisponibilidadeSeguro(dados.ambiente)} estado=${estadoDisponibilidadeSeguro(dados.estado)} ` +
      `codigo=${codigoDisponibilidadeSeguro(dados.codigo)} minutos=${contagemSegura(dados.minutos)}` +
      (dados.simulado === true ? ' (simulado)' : '')
  }
  // `{ tipo: 'dns', pedidoId, codigo }` (CIT-333): DNS do domínio parado em `falha` ou zona divergente.
  if (dados.tipo === 'dns') {
    return `DNS do domínio: pedido=${pedidoSeguro(dados.pedidoId)} codigo=${codigoDnsSeguro(dados.codigo)}`
  }
  // `{ tipo: 'inadimplencia', contaId, codigo }` (CIT-79): suspensão ou reativação da conta parada.
  if (dados.tipo === 'inadimplencia') {
    return `Inadimplência parada: conta=${pedidoSeguro(dados.contaId)} codigo=${codigoInadimplenciaSeguro(dados.codigo)}`
  }
  // `{ tipo: 'caixa_operacao', operacaoId, codigo }` (CIT-84, CIT-85): criação ou exclusão de caixa que precisa da equipe.
  if (dados.tipo === 'caixa_operacao') {
    return `Operação de caixa: operacao=${pedidoSeguro(dados.operacaoId)} codigo=${codigoCaixaSeguro(dados.codigo)}`
  }
  // `{ tipo: 'contas_divergentes', contaId }` (CIT-85): mais caixas do que contas pagas; a exclusão fica bloqueada.
  if (dados.tipo === 'contas_divergentes') return `Mais caixas do que contas pagas: conta=${pedidoSeguro(dados.contaId)}`
  // `{ tipo: 'provisionamento', pedidoId, codigo }` (CIT-68): pedido em `falha_no_provisionamento`.
  if (dados.tipo === 'provisionamento') {
    return `Provisionamento parado: pedido=${pedidoSeguro(dados.pedidoId)} codigo=${codigoProvisionamentoSeguro(dados.codigo)}`
  }
  // `{ tipo: 'expiracao_pedido', codigo, pedidoId, falhas, cobrancasRemovidas }` (CIT-291). Em `conflito`, a
  // remoção já tinha começado: o texto avisa que cobranças podem já ter sido removidas.
  if (dados.tipo === 'expiracao_pedido') {
    const codigo = codigoExpiracaoSeguro(dados.codigo)
    return `Expiração do pedido não concluída: pedido=${pedidoSeguro(dados.pedidoId)} codigo=${codigo} ` +
      `falhas=${contagemSegura(dados.falhas)} cobrancasRemovidas=${contagemSegura(dados.cobrancasRemovidas)}` +
      (codigo === 'conflito'
        ? ' (pagamento depois de iniciada a remoção: cobranças do pedido podem já ter sido removidas; conferir no Asaas)'
        : '')
  }
  // `{ tipo: 'expiracao_fatura_paga', codigo, pedidoId }` (CIT-291): expiração abortada sem remoção.
  if (dados.tipo === 'expiracao_fatura_paga') {
    return `Expiração do pedido abortada (fatura paga ou em análise): pedido=${pedidoSeguro(dados.pedidoId)} ` +
      `codigo=${codigoFaturaPagaSeguro(dados.codigo)}`
  }
  // `{ tipo: 'expiracao_pagamento_parcial', pedidoId }` (CIT-291): domínio pago, contas não; não expira.
  if (dados.tipo === 'expiracao_pagamento_parcial') {
    return `Pedido pago em parte não expira: pedido=${pedidoSeguro(dados.pedidoId)}`
  }
  // `{ tipo: 'cancelamento_efetivacao', codigo, solicitacaoId, contaId, protocolo, falhas }` (CIT-290).
  if (dados.tipo === 'cancelamento_efetivacao') {
    return `Cancelamento não efetivado: protocolo=${protocoloSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} conta=${pedidoSeguro(dados.contaId)} ` +
      `codigo=${codigoSeguro(dados.codigo)} falhas=${contagemSegura(dados.falhas)}`
  }
  // `{ tipo: 'cancelamento_pendencia_financeira', codigo, assinaturaId, assinaturaTipo, solicitacaoId,
  // protocolo }` (CIT-290).
  if (dados.tipo === 'cancelamento_pendencia_financeira') {
    return `Cancelamento com pendência financeira: protocolo=${protocoloSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} assinatura=${pedidoSeguro(dados.assinaturaId)} ` +
      `tipo=${tipoAssinaturaSeguro(dados.assinaturaTipo)} codigo=${pendenciaSegura(dados.codigo)}`
  }
  // `{ tipo: 'cancelamento_sem_data', codigo, solicitacaoId, contaId, protocolo }` (CIT-289).
  if (dados.tipo === 'cancelamento_sem_data') {
    return `Cancelamento sem data de encerramento: protocolo=${protocoloSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} conta=${pedidoSeguro(dados.contaId)} ` +
      `codigo=${codigoSeguro(dados.codigo)}`
  }
  if (dados.tipo === 'assinatura') {
    return `Assinatura: codigo=${codigoAssinaturaSeguro(dados.codigo)} alteracao=${pedidoSeguro(dados.alteracaoId)} ` +
      `assinatura=${pedidoSeguro(dados.assinaturaId)}`
  }
  // `{ tipo: 'exclusao', solicitacaoId, contaId, protocolo }` (CIT-101): pedido de exclusão de dados do titular.
  if (dados.tipo === 'exclusao') {
    return `Exclusão de dados solicitada: protocolo=${protocoloExclusaoSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} conta=${pedidoSeguro(dados.contaId)}`
  }
  // `{ tipo: 'exclusao_aprovada', solicitacaoId, contaId, protocolo }` (CIT-382): toda aprovação, pela CLI ou por SQL.
  if (dados.tipo === 'exclusao_aprovada') {
    return `Exclusão de dados aprovada (recusar desfaz, antes do prazo): protocolo=${protocoloExclusaoSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} conta=${pedidoSeguro(dados.contaId)}`
  }
  // `{ tipo: 'exclusao_execucao', codigo, solicitacaoId, protocolo }` (CIT-382): anonimização não executada.
  if (dados.tipo === 'exclusao_execucao') {
    return `Exclusão de dados aprovada e não executada: protocolo=${protocoloExclusaoSeguro(dados.protocolo)} ` +
      `codigo=${codigoExclusaoSeguro(dados.codigo)}`
  }
  // `{ tipo: 'addon', pedidoId, chave, quantidade }` (CIT-76): add-on a ativar pela equipe no portal da Skymail.
  if (dados.tipo === 'addon') {
    return `Add-on para ativar: pedido=${pedidoSeguro(dados.pedidoId)} chave=${chaveAddonSegura(dados.chave)} ` +
      `quantidade=${contagemSegura(dados.quantidade)}`
  }
  if (dados.tipo === 'cancelamento') {
    return `Cancelamento solicitado: protocolo=${protocoloSeguro(dados.protocolo)} ` +
      `solicitacao=${pedidoSeguro(dados.solicitacaoId)} conta=${pedidoSeguro(dados.contaId)} ` +
      `encerra=${dataSegura(dados.encerraEm)}`
  }
  if (dados.tipo === 'dominio') {
    return `Domínio: codigo=${codigoDominioSeguro(dados.codigo)} tarefa=${pedidoSeguro(dados.tarefaId)} ` +
      `pedido=${pedidoSeguro(dados.pedidoId)}`
  }
  if (dados.tipo === 'email_parado') {
    return `E-mail parado: envio=${pedidoSeguro(dados.envioId)}`
  }
  if (dados.tipo === 'webhook') {
    return `Webhook do Asaas: codigo=${codigoSeguro(dados.codigo)} bruto=${pedidoSeguro(dados.brutoId)} ` +
      `pedido=${pedidoSeguro(dados.pedidoId)}`
  }
  const { jobId, job, pedidoId } = dados
  return `Job falhou: job=${jobId} tipo=${job} pedido=${pedidoSeguro(pedidoId)}`
}

// Campos do log sem Telegram, com os mesmos ids validados do texto.
function camposDoLog(dados) {
  if (dados.tipo === 'backup') return { tipo: 'backup', unidade: unidadeBackupSegura(dados.unidade) }
  if (dados.tipo === 'disponibilidade') {
    return {
      tipo: 'disponibilidade',
      alvo: alvoDisponibilidadeSeguro(dados.alvo),
      ambiente: ambienteDisponibilidadeSeguro(dados.ambiente),
      estado: estadoDisponibilidadeSeguro(dados.estado),
      codigo: codigoDisponibilidadeSeguro(dados.codigo)
    }
  }
  if (dados.tipo === 'dns') {
    return { tipo: 'dns', codigo: codigoDnsSeguro(dados.codigo), pedido: pedidoSeguro(dados.pedidoId) }
  }
  if (dados.tipo === 'caixa_operacao') {
    return { tipo: 'caixa_operacao', codigo: codigoCaixaSeguro(dados.codigo), operacao: pedidoSeguro(dados.operacaoId) }
  }
  if (dados.tipo === 'contas_divergentes') return { tipo: 'contas_divergentes', conta: pedidoSeguro(dados.contaId) }
  if (dados.tipo === 'provisionamento') {
    return { tipo: 'provisionamento', codigo: codigoProvisionamentoSeguro(dados.codigo), pedido: pedidoSeguro(dados.pedidoId) }
  }
  if (dados.tipo === 'expiracao_pedido') {
    return {
      tipo: 'expiracao_pedido',
      codigo: codigoExpiracaoSeguro(dados.codigo),
      pedido: pedidoSeguro(dados.pedidoId),
      falhas: contagemSegura(dados.falhas),
      cobrancasRemovidas: contagemSegura(dados.cobrancasRemovidas)
    }
  }
  if (dados.tipo === 'expiracao_fatura_paga') {
    return { tipo: 'expiracao_fatura_paga', codigo: codigoFaturaPagaSeguro(dados.codigo), pedido: pedidoSeguro(dados.pedidoId) }
  }
  if (dados.tipo === 'expiracao_pagamento_parcial') {
    return { tipo: 'expiracao_pagamento_parcial', pedido: pedidoSeguro(dados.pedidoId) }
  }
  if (dados.tipo === 'cancelamento_efetivacao') {
    return {
      tipo: 'cancelamento_efetivacao',
      codigo: codigoSeguro(dados.codigo),
      protocolo: protocoloSeguro(dados.protocolo),
      solicitacao: pedidoSeguro(dados.solicitacaoId),
      conta: pedidoSeguro(dados.contaId),
      falhas: contagemSegura(dados.falhas)
    }
  }
  if (dados.tipo === 'cancelamento_pendencia_financeira') {
    return {
      tipo: 'cancelamento_pendencia_financeira',
      codigo: pendenciaSegura(dados.codigo),
      protocolo: protocoloSeguro(dados.protocolo),
      solicitacao: pedidoSeguro(dados.solicitacaoId),
      assinatura: pedidoSeguro(dados.assinaturaId),
      assinaturaTipo: tipoAssinaturaSeguro(dados.assinaturaTipo)
    }
  }
  if (dados.tipo === 'cancelamento_sem_data') {
    return {
      tipo: 'cancelamento_sem_data',
      codigo: codigoSeguro(dados.codigo),
      protocolo: protocoloSeguro(dados.protocolo),
      solicitacao: pedidoSeguro(dados.solicitacaoId),
      conta: pedidoSeguro(dados.contaId)
    }
  }
  if (dados.tipo === 'assinatura') {
    return {
      tipo: 'assinatura',
      codigo: codigoAssinaturaSeguro(dados.codigo),
      alteracao: pedidoSeguro(dados.alteracaoId),
      assinatura: pedidoSeguro(dados.assinaturaId)
    }
  }
  if (dados.tipo === 'exclusao' || dados.tipo === 'exclusao_aprovada') {
    return {
      tipo: dados.tipo,
      protocolo: protocoloExclusaoSeguro(dados.protocolo),
      solicitacao: pedidoSeguro(dados.solicitacaoId),
      conta: pedidoSeguro(dados.contaId)
    }
  }
  if (dados.tipo === 'exclusao_execucao') {
    return {
      tipo: 'exclusao_execucao',
      codigo: codigoExclusaoSeguro(dados.codigo),
      protocolo: protocoloExclusaoSeguro(dados.protocolo)
    }
  }
  if (dados.tipo === 'addon') {
    return { tipo: 'addon', pedido: pedidoSeguro(dados.pedidoId), chave: chaveAddonSegura(dados.chave), quantidade: contagemSegura(dados.quantidade) }
  }
  if (dados.tipo === 'cancelamento') {
    return {
      tipo: 'cancelamento',
      protocolo: protocoloSeguro(dados.protocolo),
      solicitacao: pedidoSeguro(dados.solicitacaoId),
      conta: pedidoSeguro(dados.contaId),
      encerra: dataSegura(dados.encerraEm)
    }
  }
  if (dados.tipo === 'dominio') {
    return {
      tipo: 'dominio',
      codigo: codigoDominioSeguro(dados.codigo),
      tarefa: pedidoSeguro(dados.tarefaId),
      pedido: pedidoSeguro(dados.pedidoId)
    }
  }
  if (dados.tipo === 'email_parado') {
    return { tipo: 'email_parado', envio: pedidoSeguro(dados.envioId) }
  }
  if (dados.tipo === 'webhook') {
    return {
      tipo: 'webhook',
      codigo: codigoSeguro(dados.codigo),
      bruto: pedidoSeguro(dados.brutoId),
      pedido: pedidoSeguro(dados.pedidoId)
    }
  }
  return { jobId: dados.jobId, job: dados.job, pedido: pedidoSeguro(dados.pedidoId) }
}

/**
 * Devolve `enviarAlerta(dados)`, com `dados` num dos formatos de `montarTextoAlerta`.
 * Sem token ou chat id (só fora de produção; o worker exige os dois em produção), o
 * alerta sai só no log.
 * Erro de rede ou status não 2xx: `warn` só com o nome do erro ou o status e lança
 * `ErroTelegram` (a fila de alertas tenta de novo com backoff).
 */
export function criarEnvioTelegram({ token, chatId, fetch = globalThis.fetch, log }) {
  return async function enviarAlerta(dados = {}) {
    if (!token || !chatId) {
      log.warn(camposDoLog(dados), 'alerta sem telegram')
      return
    }
    let resposta
    try {
      resposta = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: montarTextoAlerta(dados) }),
        signal: AbortSignal.timeout(LIMITE_MS)
      })
    } catch (err) {
      log.warn({ erro: err?.name }, 'envio ao telegram falhou')
      throw new ErroTelegram('telegram indisponível (rede)')
    }
    // Corpo descartado: só o status interessa.
    resposta.body?.cancel?.().catch(() => {})
    if (!resposta.ok) {
      log.warn({ status: resposta.status }, 'envio ao telegram falhou')
      throw new ErroTelegram(`telegram respondeu ${resposta.status}`)
    }
  }
}
