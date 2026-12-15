# Linha de base do teste de carga do painel (CIT-97)

Veredito: **APROVADO** na mediana de 3 rodadas (p95 abaixo de 2000 ms em todas as rotas e 0 erros). A rajada informativa de 100 logins simultâneos ficou **REPROVADA** (p95 do login 2170 ms).

## Contexto

- Data: 2026-12-15, sobre o commit `611ff1e` (`develop`) mais as mudanças da CIT-97. Local, sem homologação (a trava do painel em produção segue até a #405; repetir lá depois dela).
- Máquina: 1 CPU (Intel Xeon E-2388G, 3,2 GHz) e 6,9 GB de RAM. Gerador, API (Node), PostgreSQL 17 e Redis 7 (Docker, tmpfs) e stub do Asaas dividem essa CPU: a linha de base é conservadora. As rodadas rodaram sozinhas na máquina (fila de execução exclusiva).
- Parâmetros: 100 usuários, rampa de 30 s, regime de 120 s por usuário, pausa de 8 a 12 s por iteração, `sessao`+`resumo`+`caixas` a cada iteração e `faturas` a cada 2. Stub do Asaas com 150 ms de atraso. Orçamento do limitador: até 16 chamadas por conta em `resumo` e `caixas` e 8 em `faturas`. Entre rodadas, `cleanup --so-redis` zerou sessões e contadores (o limite de `faturas` é 15 por 15 min).
- Terceiros: Asaas só pelo stub (`ASAAS_BASE_URL` em 127.0.0.1); API com `--import ./test/sem-rede.js`: o log da API tem só o aviso "segredo do limitador aleatório", nenhum `sem-rede:`. Worker e Skymail não subiram.

## Resultados por rota (ms)

| Rota | Rodada | n | p50 | p95 | p99 | máx | erros |
|---|---|---|---|---|---|---|---|
| login | 1 | 100 | 69 | 186 | 298 | 468 | 0 |
| login | 2 | 100 | 15 | 45 | 86 | 88 | 0 |
| login | 3 | 100 | 17 | 71 | 98 | 184 | 0 |
| **login** | **mediana** | 100 | 17 | **71** | 98 | 184 | 0 |
| sessao | 1 | 1228 | 2 | 20 | 52 | 116 | 0 |
| sessao | 2 | 1210 | 2 | 25 | 64 | 130 | 0 |
| sessao | 3 | 1222 | 2 | 16 | 32 | 62 | 0 |
| **sessao** | **mediana** | 1222 | 2 | **20** | 52 | 116 | 0 |
| resumo | 1 | 1228 | 156 | 192 | 225 | 488 | 0 |
| resumo | 2 | 1210 | 157 | 197 | 247 | 355 | 0 |
| resumo | 3 | 1222 | 156 | 179 | 220 | 283 | 0 |
| **resumo** | **mediana** | 1222 | 156 | **192** | 225 | 355 | 0 |
| caixas | 1 | 1228 | 4 | 37 | 78 | 124 | 0 |
| caixas | 2 | 1210 | 4 | 37 | 98 | 296 | 0 |
| caixas | 3 | 1222 | 4 | 25 | 58 | 128 | 0 |
| **caixas** | **mediana** | 1222 | 4 | **37** | 78 | 128 | 0 |
| faturas | 1 | 628 | 155 | 193 | 224 | 263 | 0 |
| faturas | 2 | 617 | 156 | 195 | 262 | 330 | 0 |
| faturas | 3 | 626 | 156 | 177 | 224 | 285 | 0 |
| **faturas** | **mediana** | 626 | 156 | **193** | 224 | 285 | 0 |

Vazão: 28,0, 27,4 e 27,5 req/s (4412, 4347 e 4392 requisições em cerca de 158 s). Taxa de erro: 0,00% no total e em cada rota, nas 3 rodadas (nenhum 429, 5xx, timeout ou erro de rede). Mediana do p95 por rota (arquivo `carga mediana`): login 71, sessao 20, resumo 192, caixas 37, faturas 193.

Chamadas ao stub do Asaas (`GET /subscriptions/{id}/payments`): 6168, 6074 e 6140 nas rodadas 1 a 3 (cerca de 6 mil por rodada: 2 por `resumo` por assinatura e 1 por `faturas` por assinatura).

## Rajada (informativa)

100 logins no mesmo instante, sem regime: p50 1380 ms, p95 2170 ms, p99 2200 ms, máx 2203 ms, 0 erros, 42,4 req/s em 2,4 s. **REPROVADO** pela meta de p95 < 2000 ms, só no login.

## Gargalos

1. **Argon2id no login (CPU).** Na rampa (cerca de 3 logins/s) o login fica em p95 de 45 a 186 ms (a rodada 1 foi a mais lenta, com a API ainda fria). Na rajada, os 100 hashes disputam a única CPU: o último termina em 2203 ms, ou seja, cerca de 22 ms de CPU por login (m=19456 KiB, t=2), e a fila cresce linearmente com a rajada. Com 500 logins simultâneos, o mesmo cálculo dá cerca de 11 s.
2. **Chamadas ao Asaas.** `resumo` e `faturas` ficam em p50 de 156 ms: são os 150 ms do stub mais cerca de 6 ms. Com o Asaas real (latência de centenas de ms e cota por chave) essas rotas passam a ser dominadas por ele; as rotas locais (`sessao`, `caixas`) ficam abaixo de 40 ms no p95.
3. **Pool do PostgreSQL (`max: 5`, `query_timeout` de 2 s).** Não saturou: nenhum 503 e nenhum timeout nas 3 rodadas, e o p95 de `caixas` (rota que só lê o banco) ficou em 37 ms. É risco, não gargalo medido: a 28 req/s e consultas de poucos ms, 5 conexões bastam; ele aparece quando a vazão crescer várias vezes.
4. **CPU dividida com o gerador.** Não foi medida (amostragem de CPU ficou fora do escopo): o gerador, o stub e o banco rodam na mesma CPU da API, o que torna os números pessimistas em relação a uma VPS dedicada, mas sem garantia de que a CPU não passou a limitar perto do fim da rampa.

## Plano para 500+ usuários

1. **Tirar o Argon2 do caminho da requisição concorrente:** limitar a verificações simultâneas (fila interna com concorrência igual ao número de CPUs) para que a rajada não degrade as outras rotas, e subir a VPS para 2 ou mais vCPUs (o `@node-rs/argon2` roda fora da thread principal, então escala com os núcleos). Meta: p95 do login abaixo de 2 s numa rajada de 500.
2. **Cache curto do Asaas** em `resumo` e `faturas` (por conta, de 30 a 60 s, invalidado por webhook de pagamento) e chamadas às duas assinaturas e aos dois status em paralelo, para que a latência do Asaas real e a cota da chave não limitem o painel; revisar `LIMITES.resumo` e `LIMITES.faturas` junto.
3. **Aumentar o pool de `max: 5` para cerca de 10 a 15** (dentro do `max_connections` do banco de produção) e medir o tempo de espera do pool; manter o `query_timeout`.
4. **Repetir a medição com o gerador fora da máquina da API**, na homologação, depois da #405, e com amostragem de CPU, memória e do pool durante a rodada, para trocar a estimativa por evidência (itens 3 e 4 acima).
5. **Escalar horizontalmente (2 ou mais instâncias da API atrás do Caddy)**, com sessão e limitador já no Redis compartilhado, quando a CPU de uma instância passar de cerca de 70% no regime.
