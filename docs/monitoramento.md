# Monitoramento de disponibilidade (CIT-96)

SLA de 99,5% de disponibilidade mensal (cerca de 3,6 h de queda tolerada por mês; ADR 0006). A VPS é ponto único de falha, mitigado por dois observadores independentes:

| | Painel externo (Uptime Kuma da empresa) | Monitor no GitHub Actions |
|---|---|---|
| Papel | **Percentual oficial do SLA** e alerta pelo Telegram | Conferência interna e segundo alerta |
| Onde roda | Servidor da empresa, fora do GitHub e da VPS de produção | Workflow `.github/workflows/monitorar-disponibilidade.yml` |
| Frequência | Definida no painel | A cada 5 min (`cron` do Actions, que atrasa e às vezes pula execuções) |

O alerta do monitor segue o ADR 0011: direto ao Telegram, fora da fila, sem dado pessoal, URL nem corpo da resposta. Texto: `Disponibilidade: alvo=<api|landing> ambiente=<producao|homologacao> estado=<fora|normalizado> codigo=<codigo> minutos=<n>` (com ` (simulado)` no fim em queda simulada).

## Como o monitor decide

- Alvos (URLs fixas no código, `api/src/cli/monitor.js`): `api-homologacao` (`https://apihomol.citmail.com.br/api/health`, exige 200 e `status` e `banco` iguais a `ok`), `landing-homologacao` (`https://novo.citmail.com.br/`, exige 200 e HTML), `api-producao` e `landing-producao` (`https://api.citmail.com.br/api/health` e `https://citmail.com.br/`).
- Alvo **fora** = 2 checagens seguidas com falha na mesma execução, com 30 s entre elas e timeout de 10 s cada. Códigos: `http_<status>`, `timeout`, `rede`, `corpo_invalido`.
- Fora → fora não alerta de novo. Uma checagem boa fecha o incidente e alerta `estado=normalizado` com os minutos de duração.
- A execução sai vermelha (e o GitHub manda e-mail) enquanto algum alvo está fora.
- Histórico no branch órfão `monitoramento`: `estado.json` (incidentes abertos) e `historico/AAAA-MM.jsonl` (uma linha por transição, só nome do alvo, horário UTC, código, minutos e `simulado`). Sem transição, sem commit.
- Percentual do mês no resumo da execução: 1 − queda / tempo decorrido do mês (UTC). Incidente aberto conta até agora, incidente que cruza o mês conta só a parte do mês e incidente simulado fica de fora. Lacuna de medição (execução pulada) não é detectada.

## Roteiro do responsável

Nenhum item abaixo é feito por agente (exige conta, secret ou produção). Evidência: comentário na história #96, sem print com chat id ou token.

### Configuração (antes de 2026-12-18)

- [ ] Criar o 2º bot no Telegram (BotFather) e adicioná-lo ao mesmo grupo de alertas. Ele só envia alerta de disponibilidade (exceção restrita do ADR 0011 à regra de token só no worker).
- [ ] No GitHub, criar o environment `monitoramento`, com deployment branches só `develop`. Valor esperado: Settings > Environments mostra a regra "Selected branches: develop".
- [ ] Secrets do environment: `TELEGRAM_BOT_TOKEN` (token do 2º bot) e `TELEGRAM_CHAT_ID` (id do grupo). Não repetir no repositório nem no worker.
- [ ] Variables do environment: `MONITOR_HOMOLOGACAO_HABILITADO` fica **desligada** enquanto `novo.citmail.com.br` estiver atrás do Cloudflare Access: o monitor não se identifica, recebe 403 e abriria um incidente falso (ela liga `landing-homologacao`); `MONITOR_API_HOMOLOGACAO_HABILITADO=true` só depois de `API_HOMOLOG_HABILITADA=true` (docs/homologacao-api.md), senão o health da API ainda não responde e o monitor abriria um incidente falso; `MONITOR_PRODUCAO_HABILITADO=true` só no go-live (#99).
- [ ] Conferir os rulesets da organização: o push do `GITHUB_TOKEN` no branch `monitoramento` precisa passar (o ruleset do repositório só exige checks em `main` e `develop`). Se a 1ª execução criar o branch sem erro, está certo; se o push for recusado, a execução fica vermelha e o alerta se repete a cada 5 min até a correção.
- [ ] Volume de deployments: o job usa `deployment: false` no `environment:` (documentação do GitHub, "Using environments without deployments"), então não há cerca de 288 deployments por dia. Conferir em Environments > monitoramento que o histórico de deployments não cresce. Se a chave não for aceita no plano da organização, o workflow deve ser ajustado e o volume aceito.
- [ ] "Run workflow" numa branch que não seja `develop` deve falhar antes do step Monitorar (confirma que `deployment: false` mantém a regra de branches do environment); se rodar, remover `deployment: false`.
- [ ] Rodar "Run workflow" na `develop` sem simulação. Valor esperado: execução verde, resumo com a tabela de percentuais, nenhum commit no branch `monitoramento` (sem transição).

### CA7: queda simulada em homologação

Só com o alvo habilitado: com `MONITOR_HOMOLOGACAO_HABILITADO` desligada, `landing-homologacao` é recusado. Em 2026-12-18, simular com `landing-producao` ([go-live.md](go-live.md), B10).

- [ ] "Run workflow" na `develop` com `simular_alvo` = `landing-homologacao` (ou `api-homologacao`, se `MONITOR_API_HOMOLOGACAO_HABILITADO=true`). Esperado: o grupo recebe `Disponibilidade: alvo=landing ambiente=homologacao estado=fora codigo=http_404 minutos=0 (simulado)`, a execução fica vermelha e o branch `monitoramento` ganha um commit com o incidente.
- [ ] A execução agendada seguinte (sem simulação) envia `estado=normalizado` e fecha o incidente (novo commit no branch). Evidência: horário e texto dos dois alertas.

### CA8: painel externo (Uptime Kuma da empresa)

- [ ] Homologação, depois de publicada a API e resolvido o acesso do monitor a `novo` (Cloudflare Access): monitores para `https://novo.citmail.com.br/` e `https://apihomol.citmail.com.br/api/health` (tipo "HTTP(s) - Palavra-chave", palavra-chave `"banco":"ok"`), alerta pelo Telegram e percentual do mês visível no painel.
- [ ] Go-live (#99): os mesmos monitores para `https://citmail.com.br/` e `https://api.citmail.com.br/api/health`, e `MONITOR_PRODUCAO_HABILITADO=true`.

## Runbook

- **Ler o resumo:** na execução, o resumo lista cada alvo (`no ar` ou `fora do ar (<código>)`) e a tabela `| alvo | percentual |`. O percentual é conferência; vale o do painel externo.
- **Alerta `fora`:** abrir o resumo da execução e o health do alvo. `http_503` ou `corpo_invalido` na API aponta para o banco; `rede` e `timeout` apontam para VPS, DNS ou proxy. Se o painel externo não confirma a queda, suspeitar de rede do runner e esperar o `normalizado`.
- **Fechar um incidente falso ou preso:** no branch `monitoramento`, editar `estado.json` removendo o alvo de `incidentes` (por PR ou commit direto no branch, com a conta do responsável) e, se for o caso, acrescentar em `historico/AAAA-MM.jsonl` a linha `normalizado` correspondente, com `"simulado": true` para não contar no percentual (basta o `simulado: true` na linha `normalizado`; o cálculo também o respeita, não só o da linha `fora`). Sem isso, o monitor fecha sozinho na primeira checagem boa.
- **Alerta repetido a cada 5 min:** o push do histórico está falhando (ruleset da organização, conflito ou permissão). Ver o step "Grava o histórico" da execução.
- **Alerta não chegou:** o log do step "Monitorar" mostra `envio ao telegram falhou` com o status, nunca o token. O alvo mantém o estado e o monitor tenta de novo na próxima execução.
- **Regra de 60 dias:** o GitHub desativa workflows agendados de repositório público depois de 60 dias sem atividade. Conferir em Actions que o workflow aparece ativo e reativar se preciso; commits do bot no branch `monitoramento` podem não contar como atividade. O painel externo cobre a falha.
- **Desligar um alvo com incidente aberto:** colocar a variable do alvo diferente de `true` deixa o incidente preso em `estado.json`, sem fechar nem alertar `normalizado`, e ao religar o incidente conta o tempo todo desligado. Antes de desligar, ou depois, limpar como em "Fechar um incidente falso ou preso", com a linha `normalizado` marcada `"simulado": true`.
- **Duração subestimada:** o incidente começa na 2ª checagem com falha, então cerca de 30 s (o intervalo entre as duas) ficam de fora de cada incidente.
- **Desligar:** remover ou colocar diferente de `true` as variables `MONITOR_*_HABILITADO`; o job termina verde com aviso no resumo.
