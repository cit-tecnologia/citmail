# Varredura passiva com o OWASP ZAP (CIT-98)

## Escopo

- Baseline passivo (`zap-baseline.py -m 2`) contra a homologação, no job `zap` de `.github/workflows/publicar-homologacao.yml`, depois do `smoke`.
- Imagem: `ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c` (resolvida da tag `stable` no registro oficial em 2026-12-15; trocar o digest só com conferência na fonte).
- Critério de reprovação: alerta com `riskcode` 3 (High) no JSON, decidido por `scripts/zap/resumo.mjs`. O ZAP não tem nível "crítico"; aqui crítico ou alto é o riskcode 3. Medium vira `::warning::`.
- O job não desfaz a publicação e não guarda artefato: o repositório é público, então só o resumo (id, nome, risco, quantidade) vai ao step summary.

## Cloudflare Access

A homologação inteira está atrás do Cloudflare Access: sem credencial, toda requisição recebe 403 com uma página da Cloudflare, e o ZAP analisaria essa página (verde falso). O job `zap` usa o environment `homologacao` e o service token dos secrets `CF_ACCESS_CLIENT_ID` e `CF_ACCESS_CLIENT_SECRET` (o mesmo do `smoke`, issue #455), expostos só nos steps que o usam:

- Um step confere os secrets, o 200 da página inicial e que ela é igual à `index.html` do commit; senão o job falha antes da varredura.
- O ZAP envia `CF-Access-Client-Id` e `CF-Access-Client-Secret` por regras do add-on `replacer` (`-z "-config replacer.full_list(n)..."`, tipo `REQ_HEADER`), restritas por regex de URL ao host da homologação. Chaves conferidas no código do add-on (`ReplacerParam.java`).
- A saída do ZAP não vai ao log, o relatório bruto é apagado ao fim e `resumo.mjs` falha (saída 2) se o relatório não tiver nenhum site analisado do host da homologação.

## Regras aceitas

Lista em `scripts/zap/regras.tsv` (formato `-c` do ZAP). Nenhuma regra High é ignorada.

| id | nome | risco | justificativa |
|---|---|---|---|
| 10049 | Non-Storable Content | Informational | Respostas dinâmicas e da API não devem ser cacheadas; o alerta é informativo. |
| 10096 | Timestamp Disclosure | Low | Números em arquivos estáticos que parecem datas; não revelam dado do servidor. |

## Cabeçalhos

`api/deploy/comum/cabecalhos.caddy` manda HSTS (`max-age=86400`, sem `includeSubDomains` nem `preload`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` e remove `Server` (`header -Server`), sem `defer`, no site e na API. Pendência: subir o HSTS para `max-age=31536000` depois da estabilização da virada de DNS (ADR 0013, item 5).

## Limitações

- O ZAP roda com `-silent` (não baixa add-ons a cada execução): as regras em beta, que só chegam por download, não rodam.
- O job barra o falso verde: falha se o ZAP acusar URL do site com status diferente de 200 ou não registrar nenhuma página do site com 200. O log bruto do ZAP fica em arquivo do runner; o log do job mostra só o código de saída e a linha de contagem.
- `regras.tsv` com `IGNORE` não tira o alerta do JSON; o `resumo.mjs` lê o TSV e marca a regra como "aceito" (nunca High).
- O environment `homologacao` é compartilhado com a publicação; um environment separado só para a varredura fica como melhoria futura.
- Atrás da Cloudflare, o cabeçalho `Server` será `cloudflare` (conferência manual).
- No 404 e no 502 gerados pelo Caddy, o cabeçalho `Server: Caddy` continua (`header -Server` só vale nas respostas normais); aceito.
- Atrás do `reverse_proxy`, o Referrer-Policy sai duplicado com o mesmo valor (a API também o envia na consulta de pedido); aceito, a API não muda.
- Sem API scan, sem active scan, sem scan autenticado do painel e sem scan da produção (roteiro do go-live, CIT-99). HSTS provisório de 1 dia.

## 1º resultado real

A preencher pelo responsável depois do merge na `develop`: contagem por risco, decisão para cada Medium (bugfix ou aceite com justificativa) e link da execução. Sem dados da VPS.
