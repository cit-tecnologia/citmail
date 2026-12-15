# Varredura passiva com o OWASP ZAP (CIT-98)

## Escopo

- Baseline passivo (`zap-baseline.py -m 2`) contra a homologação, no job `zap` de `.github/workflows/publicar-homologacao.yml`, depois do `smoke`.
- Imagem: `ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c` (resolvida da tag `stable` no registro oficial em 2026-12-15; trocar o digest só com conferência na fonte).
- Critério de reprovação: alerta com `riskcode` 3 (High) no JSON, decidido por `scripts/zap/resumo.mjs`. O ZAP não tem nível "crítico"; aqui crítico ou alto é o riskcode 3. Medium vira `::warning::`.
- O job não desfaz a publicação e não guarda artefato: o repositório é público, então só o resumo (id, nome, risco, quantidade) vai ao step summary.

## Regras aceitas

Lista em `scripts/zap/regras.tsv` (formato `-c` do ZAP). Nenhuma regra High é ignorada.

| id | nome | risco | justificativa |
|---|---|---|---|
| 10049 | Non-Storable Content | Informational | Respostas dinâmicas e da API não devem ser cacheadas; o alerta é informativo. |
| 10096 | Timestamp Disclosure | Low | Números em arquivos estáticos que parecem datas; não revelam dado do servidor. |

## Cabeçalhos

`api/deploy/comum/cabecalhos.caddy` manda HSTS (`max-age=86400`, sem `includeSubDomains` nem `preload`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` e remove `Server` (`header -Server`), sem `defer`, no site e na API. Pendência: subir o HSTS para `max-age=31536000` depois da estabilização da virada de DNS (ADR 0013, item 5).

## Limitações

Sem API scan, sem active scan, sem scan autenticado do painel e sem scan da produção (roteiro do go-live, CIT-99). HSTS provisório de 1 dia.

## 1º resultado real

A preencher pelo responsável depois do merge na `develop`: contagem por risco, decisão para cada Medium (bugfix ou aceite com justificativa) e link da execução. Sem dados da VPS.
