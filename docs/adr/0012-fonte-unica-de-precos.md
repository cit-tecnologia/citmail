# 0012. Fonte única de preços com o servidor como autoridade

Status: aceito
Data: 2026-09-25

## Contexto

Hoje o preço é calculado só no navegador. `assets/precos.js` é a fonte única do site: valores em centavos inteiros, desconto de contratação de 15% embutido no preço atual, 20% no anual (sem volume) e 5% de volume a partir de 5 contas do mesmo tipo, só no mensal. A função `cascataCentavos` monta a cascata de tabela até cobrado. O arquivo é um script clássico, sem `export`.

Um total vindo do navegador pode ser manipulado (issue #33). A E3-H1 leva o cálculo ao servidor (`POST /api/orcamento`), com teste de paridade contra `precos.js`, e fecha #31 e #33.

## Opções consideradas

### Opção 1: Servidor como autoridade, `precos.js` manual com teste de paridade no CI
A tabela do servidor manda. `precos.js` continua escrito à mão para a landing e o checkout exibirem preços sem chamar a API. Um teste no CI falha se os dois divergirem.

### Opção 2: `precos.js` gerado a partir da tabela do servidor
Um passo no deploy gera o arquivo. Elimina a divergência, mas cria um passo de build num site publicado sem build e amarra o deploy do site ao da API.

### Opção 3: Landing lê os preços da API em tempo real
Sem cópia no front. Em troca, landing e checkout dependem da API no ar para mostrar qualquer preço.

## Decisão

Proposto: Opção 1.

1. **Autoridade:** a tabela de preços do servidor (módulo de preços da API, ADR 0002) é a única que vale para cobrança. A API recalcula todo total a partir dos itens (tipo e quantidade de contas, ciclo, add-ons, domínio). Nenhum valor monetário enviado pelo cliente é usado no cálculo.
2. **Total divergente:** o `POST /api/pedidos` recebe o total que o cliente exibiu (`total_exibido_centavos`) e a versão da tabela que ele usou. Se o total recalculado for diferente, a API rejeita o pedido com **HTTP 409** e o código `total_divergente`, devolvendo o total correto e a versão atual. O checkout mostra o novo total e pede nova confirmação. Quantidade fora dos limites continua 400 (E3-H1).
3. **Paridade no CI:** um teste carrega `assets/precos.js` (com `node:vm`, por ser script sem `export`) e a tabela do servidor, e compara a versão da tabela, os preços unitários, os percentuais e o resultado de `cascataCentavos` numa tabela de casos: cada tipo de conta com 4 e 5 contas, mensal e anual; cada add-on; domínio principal e extra.
4. **`precos.js` manual no mvp:** mudar preço exige mudar os dois arquivos no mesmo PR, e o teste de paridade garante isso. Gerar o arquivo (Opção 2) fica como opção futura.
5. **Versão da tabela:** fica em `PRECOS.versao` em `assets/precos.js` (campo novo, criado na E3-H1) e no campo equivalente da tabela do servidor (módulo `precos`), no formato `AAAA-MM-DD.N`. Muda a cada alteração de preço ou desconto, nos dois arquivos no mesmo PR; o teste de paridade falha se diferirem. O checkout envia `PRECOS.versao` no pedido.
6. **Registro no pedido:** o pedido guarda o total calculado, os itens com preço unitário e a versão da tabela usada.
7. **Quantidade de contas alterada (CIT-83, E3-H6):** o valor da assinatura `contas` é recalculado pela tabela atual do servidor (`calcularOrcamento` com o ciclo do pedido, as quantidades novas e os add-ons do retrato do pedido; `extraDom` fica fora, é avulso). Volume por assinatura e por tipo, como no checkout (5% a partir de 5 contas do tipo, só no mensal); no anual, só os 20%, sem volume. Sem pro-rata: no anual, o valor novo vale a partir do próximo ciclo anual (pendência do PO, a decidir antes da #84: recusar aumento no anual?). Coerência antes de qualquer escrita: o recálculo com as quantidades atuais tem de dar o `valor_centavos` gravado; senão 409 `valor_divergente`, sem Asaas. A `VERSAO` usada vai para a alteração (`assinatura_alteracao.versao_tabela`), sem recusa por versão. Consequência: uma tabela nova com **preço** diferente faz as assinaturas antigas caírem em `valor_divergente` até haver regra de migração de preço; mudar só a `VERSAO` com os mesmos valores não trava.

```json
{ "erro": "total_divergente", "total_centavos": 7640, "versao_tabela": "2026-09-25.1" }
```

## Justificativa

- Fecha a manipulação de valor no navegador (#33) sem tirar do site a exibição instantânea de preços.
- 409 indica conflito entre o que o cliente viu e o estado atual do servidor (tabela mudou entre a exibição e o envio). 400 fica para entrada inválida.
- O teste de paridade custa pouco e pega a divergência antes do merge.
- A Opção 2 adiciona build ao site; a Opção 3 torna a landing dependente da API.

## Consequências

- Toda mudança de preço toca dois arquivos, a versão nos dois e o teste de paridade.
- O CI (#54) ganha um passo de teste da API além do `npm test`.
- Guardar a versão da tabela permite explicar um pedido antigo depois de um reajuste. A assinatura no Asaas segue o valor do pedido.
- Cupom (E1-H3) e pro-rata (E3-H6) entram no cálculo do servidor, não em `precos.js`.

## Revisões

- 2026-09-25: criação (CIT-47).
- 2026-09-25: ajustes da revisão (CIT-47).
- 2026-09-26: aceito pelo responsável (CIT-47). Itens em "Decisões em aberto" do README e revisões previstas pela #48 continuam valendo.
- 2026-11-07: versão da tabela, limites e `tetoAddon` criados (CIT-59). `PRECOS.versao` e `VERSAO` de `api/src/precos/tabela.js` começam em `2026-11-07.1`. `PRECOS.limites` e `LIMITES` têm a mesma forma: até 500 contas por tipo, mínimo por tipo com quantidade > 0 (5 GB = 2, 25 GB = 1, 50 GB = 1), add-ons por conta (talk, backup90, backup365, grupoEmail) até o total de contas e nunca acima de 500, Skybox até 50 e domínio extra até 20. `tetoAddon(chave, totalContas)` existe igual nos dois lados: sem contas, devolve 0 para qualquer add-on (add-on exige ao menos uma conta); chave desconhecida, 0. A paridade fica em `api/test/precos-paridade.test.js` e compara versão, preços, percentuais, limites, `tetoAddon` e `cascataCentavos`, com mutação do texto-fonte de `precos.js` provando que cada comparação falha. Preço, desconto ou limite muda nos dois arquivos e na versão, no mesmo PR.
- 2026-11-20: domínio principal no orçamento (CIT-183). `POST /api/orcamento` aceita `dominio: { tipo: 'novo' | 'existente' }` e, com `novo`, inclui o avulso `dominio_principal` (R$ 79,00 por ano, `DOMINIO`, sem cascata de desconto) antes do `dominio_extra`. `VERSAO` continua `2026-11-07.1`: nenhum preço, desconto ou limite mudou, só o contrato da rota, e o item 5 liga a versão a alteração de preço ou desconto.
- 2026-11-23: item 2 implementado em `POST /api/pedidos` (CIT-61, [ADR 0014](0014-criacao-do-pedido-no-asaas.md)). O total comparado é `recorrente_ciclo_centavos + avulso_centavos` (o 1º pagamento das assinaturas de contas e de domínios); `total_exibido_centavos` diferente ou `versao_tabela` diferente de `VERSAO` respondem 409 `{ "erro": "total_divergente", "total_centavos", "versao_tabela" }`, antes de qualquer gravação ou chamada ao Asaas. O reenvio de um pedido já gravado (mesma `chave_idempotencia` e mesmo corpo) devolve a resposta gravada, mesmo que a tabela tenha mudado depois.
- 2026-11-23: checkout consulta `POST /api/orcamento` (CIT-176). Quando `location.origin` está no mapa `ORIGENS_API` de `assets/checkout.js`, o resumo, as parcelas e o Pix/boleto mostram o valor confirmado pelo servidor (total = `recorrente_ciclo_centavos + avulso_centavos`, a mesma conta do item 2), com debounce de 300 ms, timeout de 8 s e avanço bloqueado enquanto o valor não é confirmado; `versao_tabela` diferente de `PRECOS.versao` não bloqueia (vale o servidor). Fora do mapa (homologação até a #57), o checkout segue no cálculo local de `precos.js`, sem requisição à API.
- 2026-12-05: item 7 (CIT-83): recálculo do valor da assinatura quando a quantidade de contas muda (`api/src/assinaturas/quantidade.js`), pela tabela atual, com volume por tipo só no mensal, anual sem volume e sem pro-rata, add-ons do retrato e conferência de coerência (`valor_divergente`); preço novo na tabela trava as assinaturas antigas até uma regra de migração.
- 2026-12-15: lista à venda separada da tabela cobrável (CIT-60). `LIMITES.addonsAVenda = ['grupoEmail']` (nos dois lados, `api/src/precos/tabela.js` e `assets/precos.js`) define as chaves aceitas na entrada nova (schema de `POST /api/orcamento` e `POST /api/pedidos`, com `extraDom`) e as vendidas no checkout; `ADDONS` e `LIMITES.addonsPorConta` mantêm `talk`, `backup90`, `backup365` e `skybox` com os preços de antes, só para recalcular assinaturas antigas (item 7). `LIMITES.skybox` foi removido (só o schema o usava) e `tetoAddon('skybox', n)` passa a 0. `VERSAO` sobe para `2026-12-15.1` porque um limite mudou (item 5). Os preços legados ficam congelados: reajustá-los derruba assinaturas antigas em `valor_divergente` sem uma regra de migração.
- 2026-12-15: cupom no cálculo do servidor (CIT-100, `api/src/precos/cupom.js`, atrás de `CUPOM_HABILITADO`). Vale só na 1ª fatura de contas e não acumula: o valor com cupom parte da tabela do ciclo, com piso de R$ 5,00, e só é aplicado se for menor que o valor normal. `totais` e `total_exibido_centavos` não mudam.
