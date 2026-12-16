// Vocabulário fechado dos eventos de domínio (ADR 0005; anexo `eventos-de-dominio.md`;
// CIT-166). O CHECK de `evento.nome` só confere o formato: nome novo entra aqui e no
// anexo, sem migração. `cobranca_paga` é nome proposto (`assinatura_cancelada` confirmado na CIT-290),
// a confirmar antes do emissor (E3-H4). `dominio_registrado` (CIT-77): todos os
// domínios novos do pedido registrados pela equipe, consumido pelo provisionamento (CIT-472). `dns_processado` (CIT-333):
// primeiro desfecho do DNS do domínio principal; consumidor `email_dns_instrucoes` (CIT-75). `dominio_verificado`
// (CIT-74): produzido pelo job `verificar_dns` no primeiro "verificado" do domínio principal; consumidor
// `email_dominio_verificado` (CIT-75). `exclusao_dados_solicitada` (CIT-101): pedido de exclusão de dados do titular;
// consumidores `alerta_exclusao` e `email_exclusao_solicitada`. `exclusao_dados_aprovada` (CIT-382): gravado pelo
// trigger de `solicitacao_exclusao` em toda aprovação; consumidor `alerta_exclusao_aprovada`.
// `caixa_exclusao_solicitada` (CIT-85): pedido de exclusão de uma caixa adicional; consumidor `email_caixa_exclusao_solicitada`.
// `pedido_liberado` (CIT-481): a equipe liberou um pedido retido por estorno ou contestação; consumidor `provisionamento_liberado`.
// `estorno_sinalizado` (CIT-481): estorno ou contestação que a equipe precisa conferir; consumidor `alerta_estorno`.
export const NOMES_EVENTOS = Object.freeze([
  'pedido_pago', 'dominio_pago', 'dominio_registrado', 'conta_titular_criada', 'cobranca_vencida', 'cobranca_paga',
  'definicao_senha_solicitada', 'conta_ativada', 'dominio_verificado', 'conta_suspensa', 'conta_reativada',
  'cancelamento_solicitado', 'assinatura_cancelada', 'cancelamento_data_calculada', 'dns_processado',
  'exclusao_dados_solicitada', 'exclusao_dados_aprovada', 'caixa_exclusao_solicitada',
  'pedido_liberado', 'estorno_sinalizado'
])
