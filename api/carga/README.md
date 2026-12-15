# Teste de carga do painel (CIT-97)

Roteiro de 100 usuários virtuais contra a API local: login, `sessao`, `resumo` (dashboard), `caixas` e `faturas`. O Asaas é trocado por um stub em 127.0.0.1; a Skymail e o worker não sobem. O resultado de referência está em [`linha-de-base.md`](linha-de-base.md). Fora do CI: nenhum workflow roda isto.

Só o loopback é aceito: `run` recusa `--base-url` e `seed`/`cleanup` recusam `DATABASE_URL` fora dele, com banco diferente de `citmail_carga` ou com `host`/`hostaddr` na query. Todos os subcomandos recusam `NODE_ENV=production`. O `cleanup` do Redis exige `FILA_PREFIXO` começando com `carga` (ex.: `FILA_PREFIXO=carga`, o mesmo valor da API durante a carga), para nunca apagar chaves de outro uso. A homologação fica para depois da #405 (a trava do painel em produção, `src/config.js`, ainda impede o painel lá).

## Ambiente (tudo na linha de comando, valores fictícios, sem `.env`)

Serviços: `npm --prefix api run servicos:teste` (PostgreSQL em 55433 e Redis em 56379). Banco dedicado:

```sh
docker exec citmail-api-banco-teste-1 psql -U postgres -c "CREATE DATABASE citmail_carga"
DATABASE_URL=postgres://postgres@127.0.0.1:55433/citmail_carga npm --prefix api run migrar
```

Variáveis do `seed`, do `cleanup` e da API (as mesmas):

```
DATABASE_URL=postgres://postgres@127.0.0.1:55433/citmail_carga
REDIS_URL=redis://127.0.0.1:56379
FILA_PREFIXO=carga
NODE_ENV=development  PORT=3200  HOST=127.0.0.1
CORS_ORIGENS=http://127.0.0.1:4200  PAINEL_ORIGENS=http://127.0.0.1:4200
PAINEL_HABILITADO=true
ASAAS_API_KEY=chave-ficticia-carga  ASAAS_BASE_URL=http://127.0.0.1:3299
WEBHOOK_ASAAS_HABILITADO=false  PEDIDOS_HABILITADO=false  DOMINIOS_HABILITADO=false
LOG_LEVEL=warn
```

Outras variáveis (`PAINEL_LIMITE_SEGREDO` etc.) ficam ausentes: fora de produção a API gera um segredo aleatório por partida.

## Ordem dos comandos (de `api/`)

```sh
npm run carga -- seed --usuarios 100            # 100 contas carga-NNN@exemplo.invalid; senha em .credenciais.json (chmod 600)
npm run carga -- stub-asaas                      # em segundo plano; guarde o PID
node --import ./test/sem-rede.js src/servidor.js # em segundo plano; guarde o PID; o log não pode ter "sem-rede:"
npm run carga -- run                             # uma rodada: rampa de 30 s, 120 s de regime
kill -USR2 <pid do stub>                         # imprime e zera as chamadas ao stub (uma linha por rodada)
npm run carga -- cleanup --so-redis              # zera sessões e contadores do limitador entre rodadas
npm run carga -- mediana carga/resultados/<r1>.json <r2>.json <r3>.json
npm run carga -- cleanup                         # fim: apaga as linhas carga-% e as chaves do Redis
kill <pid da API>; kill <pid do stub>            # o stub imprime o total ao receber SIGTERM
```

Entre rodadas é preciso o `cleanup --so-redis`: o limitador de `faturas` aceita 15 chamadas por conta em 15 min e cada rodada usa até 8. Isso não muda `LIMITES`: só zera os contadores de uma rodada independente da outra. No fim, apague o banco: `docker exec citmail-api-banco-teste-1 psql -U postgres -c "DROP DATABASE citmail_carga"`.

## Parâmetros de `run`

`--rampa 30` (s para os logins entrarem), `--duracao 120` (s de regime por usuário), `--pausa-min 8` e `--pausa-max 12` (s entre iterações), `--usuarios 100`, `--base-url http://127.0.0.1:3200`, `--origem http://127.0.0.1:4200`, `--rajada` (100 logins no mesmo instante; só informativa).

Cada usuário manda o próprio `X-Forwarded-For` (198.51.100.N, faixa de documentação RFC 5737) e o próprio e-mail, então ninguém divide contador por IP ou e-mail. Antes de rodar, `conferirOrcamento` recusa parâmetros que passariam de `LIMITES.<rota>.conta`: qualquer 429 conta como erro.

## Lendo os números

- Tabela por rota: `n`, `p50`, `p95`, `p99`, `max` (ms) e erros por tipo (`429`, `5xx`, `status_N`, `timeout` de 10 s, `rede`).
- `APROVADO` exige p95 < 2000 ms em cada rota e erros < 1% no total e por rota. A meta vale para a **mediana de 3 rodadas** (`mediana`).
- Gerador, API e bancos dividem a mesma CPU: a linha de base é conservadora.
- O JSON de cada rodada fica em `carga/resultados/` (ignorado pelo Git, junto de `.credenciais.json`).
