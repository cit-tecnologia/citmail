# CIT-48 — Spike: PoC da API Skymail

História #48 (épico #40). Relatório de 2026-12-09. Execuções em 2026-10-13, 2026-11-19 e 2026-12-09, contra a conta da revenda da CIT em produção, com o script descartável de `api/poc/skymail/` (modo de uso e travas no `README.md` da pasta). Horários em hora de Brasília. Ids reais, CNPJ, senhas e `jti` ficam só no manifesto local, fora do repositório: aqui aparecem marcadores (`<clientId-poc>`, `<clientId-revenda>`, `<productId-5gb>`, `<productId-25gb>`, `<productId-premium50>`) e, nas rotas, `{d}` (domínio), `{m}` (caixa) e `{id}` (entrada DNS).

## Resumo executivo

**Recomendação para o épico #42: GO condicional.** A API cria a caixa em cerca de 2 s, a caixa recebe e envia e-mail, aceita login no webmail, e troca de senha, suspensão, reativação e exclusão valem na hora. O provisionamento automático é viável.

Condições para o go (cada uma vira critério de aceite nas histórias da seção "Reestimativa"):

1. **DKIM antes de vender.** Sem DKIM, a mensagem enviada para fora caiu no SPAM. A configuração de DKIM por API não foi verificada: a #68 tem de prová-la (ou definir o caminho manual) antes da primeira venda.
2. **Não usar `default-entries` em zona hospedada sem tratar os NS.** A chamada trocou os 3 NS da zona para a marca branca `emailemnuvem.com.br`, e a API não consegue desfazer (não há tipo NS no `POST /dns/{d}/entry`). A #68 decide entre criar as entradas uma a uma ou aceitar a marca branca, e o painel (#74) mostra os NS esperados.
3. **Cobrança modelada por licença.** A caixa ocupa uma licença contratada do produto (`count`/`amount`); comprar licença é uma chamada de compra sem confirmação (`POST /client/{id}/product`), e criar domínio acrescenta contratos sozinho. O adaptador (#67) nunca repete POST de compra ou criação e reconcilia por `GET`.
4. **Domínio novo ainda não verificado.** O ciclo "criar domínio → publicar TXT → verificação de posse → caixa" não foi completado (o domínio de teste nunca foi verificado). A #68 começa por esse fluxo, com DNS externo e zona na Skymail.

O que fica de fora do go: add-ons (#76, nada exercitado), troca de cota (#107, não verificada) e expiração do `jti` (não medida).

Tempo até "e-mail ativo" (meta de 5 min): a parte da API é de cerca de 2 s (`POST /mailbox` 201). O primeiro login aceito veio 12 min 10 s depois da criação e o primeiro e-mail recebido, cerca de 13 min depois, mas esses intervalos medem a espera humana (obter a senha e abrir o webmail), não o sistema. A medição não prova nem contradiz a meta; nada indicou atraso do lado da Skymail.

## Critérios de aceite

| CA | Situação | Evidência | Data |
|---|---|---|---|
| CA1. Ciclo completo e latência | Parcial | Cliente dedicado, compra controlada (1× SkyMail 5GB e 1× 25GB), `POST /domain` 201 em 2,46 s com o TXT `sky-domain-verification` devolvido e `cleanup` no mesmo dia. A janela parou no `create-domain` (contratos acrescentados pela Skymail dispararam a limpeza automática); o domínio nunca foi verificado. Caixas criadas depois em domínio já verificado: `POST /mailbox` 201 em 2,03 s (2026-11-19) e 2,07 s (2026-12-09). Latência de posse (b): não medida. | 2026-10-13, 2026-11-19, 2026-12-09 |
| CA2. Senha nova vale na hora | Verificado | Troca 16:35:25; senha antiga recusada 16:38:10; nova aceita 16:38:26. As duas valeram já na primeira tentativa, cerca de 3 min depois da troca (o prazo de 60 s não foi testado no limite). Em 2026-11-19, a troca também respondeu 200. | 2026-12-09 |
| CA3. DNS | Parcial | Zona hospedada: `default-entries` criou MX, SPF, DMARC, CNAMEs e SRV, e trocou os NS (seção "DNS"). SPF próprio e DKIM: não verificados (o script parou antes). DNS externo: só o TXT de verificação foi devolvido; nada publicado nem validado. | 2026-10-13, 2026-12-09 |
| CA4. Suspensão e reativação | Parcial | Caixa: suspensão 16:38:48, login recusado "Conta desativada" 16:39:50; reativação 16:40:36, login aceito 16:43:07. Domínio (`status=blocked|active`): não verificado. Cliente: `block` e `unblock` 200. | 2026-10-13, 2026-11-05, 2026-12-09 |
| CA5. Add-ons | Parcial | Talk e Deck já vêm ligados numa caixa nova, sem cobrança; o `DELETE` do Deck na caixa não desliga (mini-spike da CIT-60, seção própria). Skybox, CitBackup e Grupo de E-mail não verificados (exigem compra). | 2026-12-14 |
| CA6. Cota | Não verificado | A janela com as duas licenças não chegou às caixas. | — |
| CA7. Fecho e go/no-go | Verificado | Este relatório. Custo da compra controlada: não conferido na fatura (pendência). | 2026-12-09 |
| CA8. Sem segredo | Verificado no PR | Gitleaks e `check-secrets` rodam no passo de revisão do PR; este relatório usa só marcadores. | 2026-12-09 |
| CA9. Sem órfãos | Parcial | Caixas excluídas em definitivo, licença Premium 50GB de volta (`count` igual ao de antes), 15 entradas DNS de teste removidas, domínio de teste removido, contratos 5GB/25GB sumidos. Restam: NS trocados no `citflow.com.br`, SPF registrado no backend da Skymail (sem `DELETE`), contratos Domínio/E-mail Quarentena a conferir e o cliente de teste **desbloqueado** desde 2026-11-05 (seção "Pendências"). | 2026-10-13, 2026-12-09 |
| CA10. ADRs | Verificado | Revisões de 2026-12-09 nos ADRs 0005, 0008 e 0009; nenhuma decisão substituída. | 2026-12-09 |

## Execuções

| Data | Alvo | O que foi feito |
|---|---|---|
| 2026-10-13 | `poc48.citmail.com.br` (DNS externo, Cloudflare) | `dry-run`, cliente dedicado, compra de 1× SkyMail 5GB e 1× SkyMail 25GB, `POST /domain` (201), `cleanup` (produtos, domínio, cliente bloqueado). |
| 2026-11-19 | `citmail.com.br` (domínio da revenda, licença Premium 50GB já contratada, sem compra) | Caixa criada, senha trocada, caixa suspensa. Ficou suspensa até 2026-12-09, quando foi excluída (lógica e definitiva, 200; `count` voltou). |
| 2026-12-09 | `citflow.com.br` (domínio da revenda, zona hospedada na Skymail, licença Premium 50GB, sem compra) | `default-entries`, caixa criada, webmail, e-mail de fora e para fora, troca de senha, suspensão, reativação, exclusão e `cleanup` do DNS. |

Evidências humanas de 2026-12-09 (transcritas da sessão): caixa criada 16:12:40; login no webmail aceito 16:24:50; e-mail de fora recebido 16:26; envio para fora entregue no SPAM; troca de senha 16:35:25; senha antiga recusada 16:38:10; nova aceita 16:38:26; suspensão 16:38:48; login recusado ("Conta desativada") 16:39:50; reativação 16:40:36; login aceito 16:43:07; exclusão e `cleanup` 16:43:36.

## Chamadas

Base `https://api.skymail.net.br/v1` (a do script; sem `/v1`, toda rota dá 404, conferido em 2026-12-23 na CIT-493), corpo `x-www-form-urlencoded`, `Authorization: bearer <JWT>`. Latência de uma amostra (ou faixa, quando houve várias), medida do script.

| Método | Rota | HTTP | Latência | Observação |
|---|---|---|---|---|
| POST | `/auth/login` | 200 | 0,40–1,62 s | Um login por execução; devolve o `jti`. |
| POST | `/client` | 201 | 2,13 s | Cliente dedicado da PoC. |
| POST | `/client/<clientId-poc>/product` | 200 | 0,90–1,11 s | É a compra (sem `confirm_purchase`). |
| DELETE | `/client/<clientId-poc>/product/<productId-5gb>` | 404 | 1,35 s | "WebHookClient not found", mas o contrato sumiu do `GET`. |
| DELETE | `/client/<clientId-poc>/product/<productId-25gb>` | 404 | 1,64 s | Idem. |
| PUT | `/client/<clientId-poc>/block` | 200 | 0,97 s | `reason=Outros motivos`. |
| PUT | `/client/<clientId-poc>/unblock` | 200 | 1,45 s | Retomada de 2026-11-05. |
| GET | `/domain/{d}` | 200/404 | 0,33–0,98 s | 404 "Item not found" quando não existe. |
| POST | `/domain` | 201 | 2,46 s | Com `clientId`; acrescentou ao cliente os contratos Domínio e E-mail Quarentena. |
| POST | `/domain/{d}/property?clientId=<clientId-poc>` | 200 | 0,54 s | Devolve o TXT `sky-domain-verification`. |
| DELETE | `/domain/{d}` | 200 | 1,13 s | Domínio não verificado, sem caixas. |
| GET | `/domain/{d}/mail-products` | 200 | 0,39 s | Produtos de caixa aceitos no domínio. |
| GET | `/client/<clientId-revenda>/product/<productId-premium50>` | 200 | 0,39–0,40 s | `amount` (contratado) e `count` (em uso). |
| GET | `/mailbox/{m}` e `/mailbox/deleted/{m}` | 404 | 0,36–0,40 s | Conferência de endereço livre antes de criar. |
| POST | `/mailbox` | 201 | 2,03–2,07 s | Consome uma licença (`count` + 1). |
| PUT | `/mailbox/{m}` | 200 | 0,71–1,17 s | Senha (`password`) e `accountstatus=disabled|active`. |
| DELETE | `/mailbox/{m}` | 200 | 1,60–1,65 s | Exclusão lógica. |
| DELETE | `/mailbox/deleted/{m}` | 200 | 0,45–0,47 s | Exclusão definitiva; libera a licença. |
| GET | `/dns/{d}/entry?page=1&per_page=500` | 200 | 0,36–0,69 s | Zona: 5 entradas antes, 20 depois do `default-entries`, 5 depois do `cleanup`. |
| POST | `/dns/{d}/entry/default-entries` | 201 | 8,86 s | `force=false`; detalhes em "DNS". |
| DELETE | `/dns/{d}/entry/{id}` | 200 | 0,65–1,07 s | 15 chamadas; `id` hexadecimal de 32 caracteres. |
| GET | `/smtp-out/{d}/spf` | 200 | 0,34 s | `success:true`. |
| GET | `/smtp-out/{d}/dkim` | 200 | 0,33 s | `{"success":false,"message":"DKIM configuration"}` (DKIM não configurado). |
| GET | `/smtp-out/dkim/{d}/skymail` | 404 | 0,33–0,39 s | "Not found record on redis" (seletor não configurado). |

Não observados: 429 (o script limita a 1 req/s), expiração do `jti` (cada execução fez login novo e durou segundos) e 5xx.

## DNS

Zona hospedada na Skymail: `citflow.com.br` (NS da Skymail, só um A na raiz antes do teste). DNS externo: `poc48.citmail.com.br` (zona na Cloudflare).

| Registro | Zona na Skymail | DNS externo |
|---|---|---|
| MX | Cria por API: `POST /dns/{d}/entry/default-entries` criou `mx-ha.emailemnuvem.com.br` (verificado). `POST /dns/{d}/entry` com tipo MX, documentado. | Só informa: o valor esperado sai da documentação e do painel; a API não publica em zona externa. Não verificado. |
| SPF | Cria por API: `default-entries` criou o TXT `v=spf1 include:spf.emailemnuvem.com.br -all` (verificado). `POST /smtp-out/spf/{d}` registra o SPF no backend (não exercido; a API não tem `DELETE` de SPF). | Só informa/valida: `GET /smtp-out/{d}/spf` (não verificado em zona externa). |
| DKIM | Cria por API, pela documentação: `POST /smtp-out/dkim/{d}/{seletor}/configuration`. Não verificado (o script parou antes). Antes do setup: `GET /smtp-out/{d}/dkim` = `success:false` e `GET /smtp-out/dkim/{d}/skymail` = 404. | Só informa/valida: `GET /smtp-out/{d}/dkim` e `GET /smtp-out/dkim/{d}/{seletor}`. Não verificado. |
| DMARC | Cria por API só pelo `default-entries`: criou `v=DMARC1; p=none;` mesmo sem DMARC anterior (verificado). Sem endpoint próprio. | Não suporta (sem endpoint). |
| TXT de verificação (`sky-domain-verification`) | Não exercido (o domínio da revenda já estava verificado). | Só informa: `POST /domain/{d}/property` devolveu o TXT (verificado); `GET /domain/{d}/property` confirma a posse (não verificado: o TXT nunca foi publicado). |

Outros efeitos do `default-entries` (verificado em 2026-12-09):

- 18 entradas criadas: MX, SPF, DMARC, 11 CNAME (`autoconfig`, `autodiscover`, `imap`, `mail`, `owa`, `painel`, `pop`, `pop3`, `smtp`, `webapp`, `webmail` → `*.emailemnuvem.com.br`), SRV `_caldavs._tcp` e os 3 NS.
- **Os 3 NS da zona mudaram** de `ns1-3.skymail.net.br` para `ns1-3.emailemnuvem.com.br` (mesmos IPs). A delegação no Registro.br continua em `skymail.net.br`. O `cleanup` removeu as 15 entradas novas; os NS ficaram na marca branca, porque o `POST /dns/{d}/entry` não aceita tipo NS (nem AAAA): a API não restaura.
- O A da raiz e o `www` ficaram intactos.

## Add-ons

Nada foi ligado nem consultado na API: tudo abaixo vem da OpenAPI e do catálogo de produtos lido no `dry-run`, e está **não verificado**.

| Add-on | Ativa | Desativa | Consulta | Gera cobrança? |
|---|---|---|---|---|
| Talk | `POST /mailbox/{m}/app-feature/skybox.enabletalk` (também por domínio e cliente) | `DELETE` na mesma rota | `GET` na mesma rota | Desconhecido: o catálogo tem o produto "Talk Add-on"; não se sabe se a feature exige o produto. |
| Deck | `POST .../app-feature/skybox.enabledeck` | `DELETE` na mesma rota | `GET` na mesma rota | Não, pela documentação (feature sem produto próprio). |
| Skybox 25/50/100GB | Contratação do produto (`POST /client/{id}/product`) | `DELETE /client/{id}/product/{productId}` | `GET /client/{id}/product` | Sim (produto no catálogo). A oferta da landing (50 GB, 100 GB, 1 TB) não casa com o catálogo. |
| CitBackup | `POST /backup/client` (`products[]`, `confirm_purchase`) | `/backup/client/{id}` | `GET /backup/client/{id}` | Sim (produto no catálogo). Não existe "Backup 90/365" com esse nome. |
| Grupo de E-mail | `POST /group` | `DELETE /group/{g}` | `GET /group/{g}` | Sim (produto no catálogo). |
| Domínio extra | `POST /domain` | `DELETE /domain/{d}` | `GET /domain/{d}` | Sim: o `POST /domain` acrescentou os contratos Domínio e E-mail Quarentena (verificado em 2026-10-13). |

## Mini-spike de add-ons (CIT-60, 2026-12-11)

Objetivo: verificar na API real o Deck (ativar e desativar) e só consultar o Talk, numa caixa de teste de `citflow.com.br`, sem compra. Ferramenta: `poc existing-domain addons <caixa> --confirm=<hoje>` (lista branca exata: Talk só `GET`; Deck `GET`, `POST` e `DELETE`; leituras de contratos e do período aberto da revenda antes e depois; `PARE` com saída 3 se aparecer contrato novo, se algum contrato mudar de `amount` ou se o total do período aberto subir).

Situação: **executado em 2026-12-14**, com autorização do responsável naquela execução (caixa de teste `poc48-2@citflow.com.br`, licença Premium 50GB livre, sem compra).

- Leitura prévia (`existing-domain status`, 2026-12-11 e 2026-12-14): `citflow.com.br` ativo, dono revenda; SkyMail Premium 50GB com `amount` 1 e `count` 0; `poc48-1` purgada. Em 2026-12-11 a criação da caixa foi bloqueada pela permissão do ambiente do agente; em 2026-12-14 o responsável autorizou explicitamente.
- `create-mailbox`: HTTP 201 em 2,29 s; Premium 50GB `count` 0 → 1 (`amount` 1, sem compra).
- `addons` (horários de Brasília, 2026-12-14):

| Chamada | HTTP | Latência | Resposta |
|---|---|---|---|
| `GET .../app-feature/skybox.enabletalk` | 200 | 436 ms | `isEnable: true` ("It has the skybox.enabletalk enabled.") |
| `GET .../app-feature/skybox.enabledeck` | 200 | 382 ms | `isEnable: true` |
| `POST .../app-feature/skybox.enabledeck` | 200 | 358 ms | corpo vazio |
| `GET .../app-feature/skybox.enabledeck` | 200 | 459 ms | `isEnable: true` |
| `DELETE .../app-feature/skybox.enabledeck` | 200 | 354 ms | corpo vazio |
| `GET .../app-feature/skybox.enabledeck` | 200 | 384 ms | `isEnable: true` (continua ligado) |

- Vigia de cobrança: contratos da revenda 27 → 27, período aberto total 0 → 0 (itens 0 → 0), Premium 50GB `count` 1 → 1. Saída 0 (sem `PARE`).
- `delete-mailbox`: exclusão lógica HTTP 200 e definitiva HTTP 200; Premium 50GB `count` de volta a 0. `cleanup`: 0 remoções de caixa; as 11 pendências listadas são todas de DNS de `citflow.com.br` e anteriores a esta execução (NS da marca `emailemnuvem` e MX/TXT do `default-entries`, aceitos pelo responsável em 2026-12-11); o subcomando `addons` não tem rota de DNS na lista branca.

Conclusão por add-on:

| Add-on | Situação |
|---|---|
| Talk | **Já vem ligado** numa caixa nova, sem compra nem contrato novo (`isEnable: true` no primeiro `GET`). Não foi ativado nem desativado (só consulta). Vendê-lo como adicional pago cobraria por algo que toda caixa já tem; não há como entregar "só para quem pagou" pela rota da caixa. |
| Deck | **Já vem ligado** e o `DELETE` na caixa responde 200 sem desligar (o `GET` seguinte continua `true`): a feature é herdada de nível acima (domínio ou cliente), e a rota da caixa não controla o estado efetivo. Sem cobrança observada. |
| Skybox, CitBackup e Grupo de E-mail | Exigem compra: não verificados, por decisão do responsável. Skybox e CitBackup não casam com o catálogo. |

Consequência para a #60: Talk não deve ser vendido como adicional pago (já incluso em toda caixa); Deck não é ofertado no checkout. Para a #76, ativar Talk/Deck por caixa não tem efeito observável; desligar exigiria investigar o nível de domínio/cliente (fora deste mini-spike, que não escreve nesses níveis).

## Riscos

- **Troca de NS para a marca branca.** `default-entries` reescreve os NS da zona para `emailemnuvem.com.br`, e a API não volta atrás. Enquanto a delegação no Registro.br apontar para `skymail.net.br`, os nomes divergem (os IPs são os mesmos). Em cliente real, isso muda o que o painel tem de mostrar e o que o suporte responde.
- **Spam sem DKIM.** Caixa sem DKIM entrega para fora no SPAM. Vender sem DKIM gera reclamação no primeiro dia.
- **SPF sem `DELETE`.** `POST /smtp-out/spf/{d}` não tem reversão pela API; desfazer exige o painel ou o suporte.
- **Ids hexadecimais vs. spec.** A OpenAPI declara o `id` de entrada DNS como inteiro; a API devolve e aceita hexadecimal de 32 caracteres. O adaptador valida pelo formato real, não pela spec, e trata a spec como aproximada em geral.
- **Cobrança por licença consumida na criação da caixa.** `POST /mailbox` ocupa uma licença do produto; sem licença livre, criar exige comprar (`POST /client/{id}/product` ou `confirm_purchase`). Nenhuma dessas chamadas tem idempotência: repetir depois de tempo-limite pode comprar duas vezes. `POST /domain` acrescenta contratos sozinho.
- **Respostas ambíguas.** `DELETE` de produto respondeu 404 e cancelou mesmo assim; `GET /smtp-out/{d}/dkim` responde 200 com `success:false`. O adaptador decide pelo estado lido depois (`GET`), não pelo código HTTP.
- **Expiração do `jti` desconhecida.** O adaptador faz relogin uma vez em 401 e mede.
- **Domínio real nos testes.** `citflow.com.br` e `citmail.com.br` são da CIT; as caixas de teste receberam e-mail real enquanto existiram.

## Implicações

- O adaptador (#67) precisa de: JWT HS256 com a chave privada decodificada de base64 (sem isso, 403), fila serial abaixo de 120 req/60 s, POST de compra e de criação nunca repetido (reconciliação por `GET`), decisão pelo estado lido e não pelo HTTP, validação de ids pelo formato real e mock com as respostas observadas aqui (404 com efeito, 200 com `success:false`).
- O deploy da API (#94 e afins) exclui `api/poc/`.
- Licença é a unidade de cobrança da Skymail: o modelo de dados do pedido e do ajuste de cobrança (#84, #85, #107) conta licenças por produto (`amount`/`count`), não caixas.

## Reestimativa proposta (papel Front)

| História | Hoje | Proposta | O que muda |
|---|---|---|---|
| #67 Integrar a API Skymail com mock de testes e log de auditoria | 3 | 5 | JWT com chave em base64, relogin, fila, POST nunca repetido com reconciliação por `GET`, respostas ambíguas no mock, ids pelo formato real. |
| #68 Provisionar domínio existente, DNS e caixas após o pagamento | 5 | 8 (ou dividir) | Dois caminhos de DNS (zona na Skymail e externo), NS da marca branca, DKIM ainda não provado, verificação de posse ainda não provada, contratos que o `POST /domain` acrescenta. Sugestão: separar "DNS e DKIM do domínio" numa história própria. |
| #74 Mostrar registros de DNS e status da verificação | 3 | 3 | Leituras existem (`GET /dns/{d}/entry`, `GET /smtp-out/{d}/spf|dkim`, `GET /domain/{d}/property`); acrescentar os NS esperados e o `success:false` do DKIM como "pendente". |
| #76 Ativar os add-ons contratados | 5 | 5, bloqueada | Nada verificado; antes, um mini-spike (Talk/deck numa caixa de teste, sem compra) e a decisão comercial sobre Skybox/CitBackup que não casam com a landing. |
| #79 Suspender por inadimplência e reativar após o pagamento | 3 | 3 | Suspensão e reativação de caixa verificadas e imediatas; bloqueio de domínio não verificado. Esforço dominado pelo fluxo de cobrança, não pela Skymail. |
| #84 Criar caixa escolhendo o tamanho, com ajuste da cobrança | 5 | 5 | Criação verificada (~2 s); o ajuste conta licenças por produto e pode exigir compra sem idempotência (trava de licença livre antes do `POST`). |
| #85 Excluir caixa de e-mail com ajuste da cobrança | 3 | 3 | Exclusão lógica + definitiva verificada e libera a licença; reduzir o contratado (`PUT /client/{id}/product/{productId}` `amount`) não verificado. |
| #107 Trocar o tamanho de uma caixa existente | 3 | 5 | Troca de cota não verificada; exige licença livre do produto de destino ou compra. |
| #112 Ver o uso de armazenamento por caixa | 3 | 3 | `GET /mailbox/{m}` com `mailBoxQuotaSize` documentado; leitura não exercida. |
| #227 Enviar ao titular o e-mail de conta ativada com webmail, caixas e link do painel | 2 | 2 | Webmail e login verificados; nada muda no esforço. |

Total das dez histórias: de 35 para 42 pontos (com #68 em 8).

## Pendências para o responsável

1. **NS do `citflow.com.br`**: decidir entre manter `ns1-3.emailemnuvem.com.br` na zona ou pedir ao suporte a volta para `ns1-3.skymail.net.br` (a API não restaura), e conferir que a delegação no Registro.br continua resolvendo.
2. **SPF no painel**: conferir no painel (ou com o suporte) se ficou SPF registrado do lado da Skymail para `citflow.com.br`; a TXT da zona já foi removida.
3. **Cliente de teste desbloqueado**: foi desbloqueado em 2026-11-05 para a retomada da janela e não voltou a ser bloqueado. Rodar `poc cleanup` (bloqueia no fim) ou `poc block-client --confirm=<hoje>`.
4. **Contratos Domínio e E-mail Quarentena** acrescentados ao cliente de teste em 2026-10-13: conferir no painel se saíram com o domínio.
5. **Custo da compra controlada**: conferir na fatura o valor cobrado pelas licenças de 2026-10-13 (teto de R$ 16,00) e a data efetiva do cancelamento.
6. **Mini-spike antes da #76 e da #107**: add-ons (Talk/deck) e troca de cota, numa caixa de teste e sem compra.
