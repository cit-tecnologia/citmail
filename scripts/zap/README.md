# Varredura ZAP (CIT-98)

- `resumo.mjs`: lê o JSON do `zap-baseline.py` e escreve só id, nome, risco e contagem. Sai 1 com High, 2 com JSON ausente ou inválido, 0 nos demais casos.
- `regras.tsv`: regras aceitas (`<id>\t<IGNORE|WARN|FAIL>\t<comentário>`), cada uma justificada em `docs/seguranca/zap-CIT-98.md`.

## Cloudflare Access

A homologação está atrás do Cloudflare Access. O job `zap` usa o environment `homologacao` e os secrets `CF_ACCESS_CLIENT_ID` e `CF_ACCESS_CLIENT_SECRET` (service token), enviados ao ZAP só para o host da homologação. O responsável cria o service token no painel da Cloudflare (é o mesmo do `smoke`, issue #455). Sem secret, com 403 ou com página diferente da do commit, o job falha antes da varredura; relatório sem site analisado também falha.

## Ler o resumo e aceitar um alerta

O resumo fica no step summary do job `zap`. Para aceitar um alerta, acrescente a linha em `regras.tsv` e a justificativa no documento (o teste confere os dois). High não se aceita: vira issue `bugfix`.

## Execução local (opcional)

Só contra um alvo seu, nunca contra a VPS sem o responsável. O container usa o uid 1000: use `-u $(id -u)` ou `chmod 777` na pasta montada em `/zap/wrk` (`zap-wrk/` está no `.gitignore`).

## Roteiro do responsável

1. Conferir o 1º resultado do job `zap` na `develop` e registrá-lo no documento.
2. Conferir os cabeçalhos: `curl -sI` com o service token (`-H "CF-Access-Client-Id: …" -H "CF-Access-Client-Secret: …"`, valores do gerenciador de senhas, nunca colados em PR) na página inicial e em `/api/health` da homologação devem mostrar HSTS, nosniff e Referrer-Policy; atrás da Cloudflare o `Server` será `cloudflare`, não ausente. O `http://` redireciona.
3. Abrir `bugfix` para cada High ou Medium e marcar o item na CIT-99.
