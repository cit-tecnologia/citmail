// Estados pagos e rótulos dos itens do pedido (CIT-73), compartilhados pelo e-mail de compra
// confirmada (CIT-66) e pelo resumo do painel. `assets/painel.js` guarda uma cópia dos
// rótulos (`ROTULOS_PAINEL`), conferida por teste de paridade.

// Rótulos por chave do snapshot do pedido (chaves de `api/src/precos/tabela.js`; nomes de
// exibição de `assets/checkout.js`). Chave sem rótulo: item omitido, nunca a chave crua.
export const ROTULOS_CONTAS = Object.freeze({ '5gb': 'Conta 5 GB', '25gb': 'Conta 25 GB', '50gb': 'Conta 50 GB' })
export const ROTULOS_ADDONS = Object.freeze({
  talk: 'Talk',
  backup90: 'Backup 90 dias',
  backup365: 'Backup 365 dias',
  grupoEmail: 'Grupo de E-mail'
})
export const ROTULOS_SKYBOX = Object.freeze({ '50gb': 'Skybox 50 GB', '100gb': 'Skybox 100 GB', '1tb': 'Skybox 1 TB' })

// Depois do pagamento das contas. `falha_no_provisionamento` também: o pagamento foi feito.
export const ESTADOS_PAGOS = new Set([
  'aguardando_pagamento_do_dominio', 'aguardando_registro_de_dominio', 'pago', 'ativo', 'falha_no_provisionamento'
])
