# PoC da API Skymail (CIT-48)

Código **descartável** do spike CIT-48: mede, contra a conta real da revenda, o que a API da Skymail permite automatizar. **A #67 (adaptador da Skymail) não importa daqui**; nada em `api/src` usa esta pasta (há teste que confere), e o deploy da API deve excluir `api/poc/`.

Sem dependência nova: `fetch` nativo e `node:crypto`. Nunca roda no CI nem na VPS; no CI só rodam os testes de unidade (`api/test/poc-skymail.test.js`), com `fetch` simulado e sem rede.

## Arquivos

```
poc.js        ponto de entrada: instala a redação e só então carrega o resto (import dinâmico)
redacao.js    mascara Authorization, password, jti, token, senha, JWT e os valores das credenciais em stdout, stderr, console e erros não tratados
jwt.js        JWT HS256 (payload com o jti de POST /auth/login), só node:crypto
cliente.js    fetch com corpo x-www-form-urlencoded, fila de no máximo 1 req/s, 429 com X-RateLimit-Reset (até 3 tentativas), relogin uma vez
travas.js     domínio constante novo.citmail.com.br, caixas ^poc48-[a-z0-9-]+@novo\.citmail\.com\.br$, dono lido de GET /domain/{d}, lista branca por subcomando, recusa de confirm_purchase, trava de licença
comandos.js   subcomandos dry-run e check-secrets
```

## Credenciais

Três variáveis num arquivo **fora do repositório**, criado pelo responsável e lido só pelo processo do script (nenhum agente lê o arquivo; segredo nunca vai em argumento de linha de comando, que o script recusa):

```sh
mkdir -p ~/.config/citmail && chmod 700 ~/.config/citmail
install -m 600 /dev/null ~/.config/citmail/skymail-poc.env
# editar o arquivo num editor e preencher, uma por linha, sem aspas:
#   CITMAIL_ADMIN_USERNAME=<usuário do painel>
#   CITMAIL_ADMIN_PASSWORD=<senha do painel>
#   CITMAIL_PRIVATE_KEY=<chave privada da API>
```

Não usar `echo` nem `printf` com o valor (fica no histórico do shell).

## Uso

A partir da raiz do repositório:

```sh
node --env-file=$HOME/.config/citmail/skymail-poc.env api/poc/skymail/poc.js dry-run --revenda=<clientId da CIT>
node --env-file=$HOME/.config/citmail/skymail-poc.env api/poc/skymail/poc.js check-secrets [arquivo...]
```

- `dry-run`: só leituras. Login (descobre se a base responde com `/v1` ou sem), produtos e licenças da revenda (`GET /client/{id}/product`; `amount` e `total` para conferir com o painel), features da revenda, licenças do `poc48` e leituras do domínio de teste só se já estiverem no manifesto, extratos auxiliares (`/cloud/billing`, `/cloud/usage/client/{id}/open-period-statement`). Nunca lista clientes (`GET /client`). O id da revenda não tem endpoint próprio na spec: entra por `--revenda` ou pela variável `ID_CLIENTE` (no arquivo de credenciais) na primeira vez e fica no manifesto.
- `check-secrets`: procura os valores das três variáveis, os `jti` emitidos (e os JWT derivados) e as senhas de caixa do manifesto nos arquivos de `git diff --name-only origin/develop...HEAD` e nos arquivos passados; imprime só contagens e sai com código 1 se houver ocorrência.

Os subcomandos de escrita, `cleanup` e `password` são do passo 1c; até lá, qualquer outro subcomando é recusado.

## Estado

`~/.local/state/citmail/poc48/` (pasta 700, arquivos 600; `CITMAIL_POC_ESTADO` troca a pasta, usado nos testes): `manifesto.json` (ids reais, fotografias de licenças e extratos, `jti` emitidos) e `execucao-<instante>.log` (uma linha por chamada, já redigida, com ids trocados por marcadores como `<clientId-revenda>`). Nunca anexar a PR ou Taiga.

A flag `semanticaLicencaConfirmada: true` no manifesto é gravada **só pelo responsável**, depois da resposta escrita do suporte sobre `amount`/`total` e da conferência do `dry-run` contra o painel. Sem ela, toda licença conta como "sem licença".
