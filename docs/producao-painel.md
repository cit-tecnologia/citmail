# Painel em produção: roteiro de liberação

História CIT-405. Este roteiro é `[roteiro]`, executado pelo responsável: o agente não acessa a VPS. Placeholders (`<banco>`, `<login-app>`) em vez de valores reais; nunca copiar senha, host ou URL de conexão para PR ou Taiga.

## Regra no código

Com `NODE_ENV=production` e `PAINEL_HABILITADO=true`, a API e o worker só sobem com:

| Exigência | Onde |
|---|---|
| `REDIS_URL` | API e worker |
| `EMAIL_TRANSPORTE=smtp` (worker: com `SMTP_HOST`, `SMTP_USUARIO` e `SMTP_SENHA`, host fora do loopback) | API (só o valor) e worker |
| `PAINEL_PRODUCAO_LIBERADO=true` | API e worker |
| `PAINEL_LIMITE_SEGREDO`, `PAINEL_ORIGENS` contida em `CORS_ORIGENS`, `PAINEL_URL_BASE` https | já exigidos |

Faltando algo, a mensagem é `PAINEL_HABILITADO recusada em produção: falta REDIS_URL, EMAIL_TRANSPORTE=smtp, PAINEL_PRODUCAO_LIBERADO=true` (só os itens que faltam, nessa ordem, sem valores). A homologação também roda com `NODE_ENV=production`: a regra vale lá. `PAINEL_PRODUCAO_LIBERADO` é o portão humano: só se liga depois de cumprir os passos abaixo.

## (a) Ensaio na homologação (antes da produção)

Pré-requisito da liberação em produção e do mapeamento de `novo` para `apihomol`. Em `/etc/citmail-homolog/app.env`:

1. Redis próprio da homologação (loopback, com senha): `REDIS_URL`.
2. Papel de banco conferido (item b).
3. SMTP: `EMAIL_TRANSPORTE=smtp`, `SMTP_HOST`, `SMTP_PORTA`, `SMTP_USUARIO`, `SMTP_SENHA`.
4. `PAINEL_URL_BASE=https://novo.citmail.com.br/`, `PAINEL_LIMITE_SEGREDO`, `PAINEL_ORIGENS`.
5. `PAINEL_HABILITADO=true` e `PAINEL_PRODUCAO_LIBERADO=true`; reiniciar API e worker (o `warn` `painel liberado em produção pelo responsável` aparece nos dois logs).
6. Validar em `https://novo.citmail.com.br`: login e "esqueci a senha" (o e-mail chega e o link define a senha).

## (b) Conferência manual do papel de banco

Como `postgres`, conectado ao banco da aplicação, trocando `<banco>` e `<login-app>`. A consulta confere o papel antes porque `pg_has_role` com papel inexistente dá erro 42704:

```sql
SELECT
  CASE
    WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '<banco>_aplicacao')
      THEN 'FALHA: papel inexistente'
    WHEN (SELECT rolsuper FROM pg_roles WHERE rolname = '<login-app>')
      THEN 'FALHA: login é superusuário'
    WHEN NOT pg_has_role('<login-app>', '<banco>_aplicacao', 'MEMBER')
      THEN 'FALHA: login não é membro do papel'
    WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner = '<login-app>')
      THEN 'FALHA: login é dono de tabela'
    ELSE 'OK'
  END AS resultado;
```

Só segue com `OK` (ADR 0013, item 7). A conferência automática na partida é história futura.

## (c) SMTP de produção

Com `EMAIL_TRANSPORTE=smtp` e as variáveis `SMTP_*` em `/etc/citmail/app.env`, mas ainda sem `PAINEL_PRODUCAO_LIBERADO`, fazer um envio de teste (pelo "esqueci a senha" de uma conta de teste, ou pelo painel liberado só na homologação) e confirmar a chegada.

## (d) Liberação na produção

1. Itens (a), (b) e (c) concluídos.
2. Só por decisão do responsável: `PAINEL_HABILITADO=true` e `PAINEL_PRODUCAO_LIBERADO=true` em `/etc/citmail/app.env`; reiniciar API e worker.
3. Registrar em comentário na história a data, quem liberou e o commit implantado.
