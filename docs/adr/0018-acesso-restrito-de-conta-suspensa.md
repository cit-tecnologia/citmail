# 0018. Acesso restrito de conta suspensa por inadimplência

Status: proposto
Data: 2026-12-13

## Contexto

A suspensão por inadimplência (#79) põe a conta do titular em `suspensa`, com `motivo_suspensao = 'inadimplencia'`, e o e-mail da #80 avisa o titular. Até a #355, o painel recusava qualquer conta fora de `ativa`:

- O login exigia `estado = 'ativa'` (401 `credenciais_invalidas`).
- `exigirSessao` respondia 401 e apagava a sessão de conta fora de `ativa`. Quem era suspenso no meio da sessão caía no login.

O titular suspenso não tinha onde ver as faturas que mantêm a suspensão nem o link para pagá-las. A tela precisa mostrar só isso, sem abrir o resto do painel.

Fatos que limitam a decisão:

- Pendências ficam em `inadimplencia_cobranca` (`situacao = 'aberta'`, `tipo` `contas` ou `dominios`, `vencimento`), **sem valor**. Valor, status e link vêm do Asaas (`buscarPagamento`).
- O job da inadimplência é o único que reativa (CAS `reativarConta`). Ele só olha pendências `contas`, até `MAX_PENDENCIAS = 10`, e só reativa sem nenhuma `contas` vencida e com a assinatura vigente.
- Todas as seções do painel tratam 401 com a volta ao login.

## Opções consideradas

### Opção 1: Allowlist por instância do `exigirSessao`, 403 `conta_suspensa`

`criarExigirSessao({ permitirSuspensa })` gera duas instâncias. A padrão (`exigirSessao`) recusa a conta suspensa por inadimplência com 403. A restrita (`exigirSessaoRestrita`) aceita, e só as rotas da allowlist a usam.

### Opção 2: Denylist de rotas bloqueadas

Uma lista de rotas que recusam a conta suspensa. Descartada: rota nova nasceria liberada.

### Opção 3: 401 em vez de 403

Descartada: toda seção trata 401 com a volta ao login, e o login aceita a conta suspensa. Daria o laço login → painel → login.

## Decisão

Proposto (#355), na posição recomendada; validar a posteriori com o responsável. Opção 1.

1. **Login.** Entra a conta com `senha_hash` e em `ativa` **ou** em `suspensa` com `motivo_suspensao = 'inadimplencia'`. O hash é sempre verificado, com o mesmo tempo de resposta; senha errada continua 401 `credenciais_invalidas`. O sucesso em modo restrito é auditado como `login`, com `detalhes: { modo: 'restrito' }`. A conta `sem_senha` suspensa define a senha pelo link (sem sessão) e depois faz o login.
2. **Sessão e allowlist.** `exigirSessao` confere, nesta ordem:
   - Conta fora de `ativa` e fora de `suspensa` por inadimplência, ou `senhaEm` divergente: 401 e sessão apagada, como antes. Inclui a `suspensa` com motivo NULL.
   - Renovação da sessão.
   - Conta suspensa por inadimplência em rota fora da allowlist: **403 `{ erro: 'conta_suspensa' }`**, sem apagar a sessão e antes do limitador, do banco de negócio e do Asaas.
   A allowlist é `GET /api/painel/sessao` e `GET /api/painel/suspensao`; o logout não usa sessão. Toda rota autenticada declara `403` no `response`. **Rota nova nasce bloqueada**: usa `exigirSessao`, e o teste de enumeração das rotas `/api/*` falha se ela aceitar a conta suspensa sem entrar na allowlist.
3. **Contrato `modo`.** `GET /api/painel/sessao` → `{ email, modo }`, os dois obrigatórios, `modo` `completo` ou `restrito`, schema fechado. Sem data nem motivo da suspensão.
4. **`GET /api/painel/suspensao`**, sempre registrada, sem flag e sem parâmetro (query → 400). Ordem: sessão restrita → `LIMITES.suspensao = { conta: 10 }` (429 sem banco) → banco → Asaas.
   - Banco: só pendências `aberta` da conta da sessão, `ORDER BY (tipo = 'contas') DESC, vencimento, id LIMIT 10`. As `contas`, que mantêm a suspensão, vêm primeiro, até o mesmo `MAX_PENDENCIAS` do job. Banco fora → 503 `suspensao_indisponivel`. Conta `ativa` → `{ faturas: [] }`.
   - Asaas: um `buscarPagamento` por item, **sem cache**, com `Promise.allSettled`, sinal de cancelamento comum e prazo `faturaTimeoutMs`. Falha parcial: cada item tem o seu desfecho.
   - Resposta: `{ faturas: [{ tipo, vencimento, situacao, valor_centavos?, pagar_url? }], indisponivel?: true }`, schema fechado, `maxItems: 10`, sem ids internos nem do Asaas.
   - Paga (`CONFIRMED`, `RECEIVED`, `RECEIVED_IN_CASH`) → `situacao: 'paga'`, sem link. A rota nunca reativa nem grava.
   - Removida (`DELETED`) ou 404 → item omitido.
   - `PENDING`/`OVERDUE` → `aberta` com valor e `pagar_url` só se `urlFaturaDoAmbiente(invoiceUrl, asaasBaseUrl)` aprovar (host exato do ambiente, falha fechada).
   - Outro status, URL recusada, falha, prazo ou adaptador ausente → `aberta` sem link (sem valor, se o Asaas falhou) e `indisponivel: true` no corpo.
5. **Reativação só pelo job.** O titular volta ao modo completo no próximo carregamento: a mesma sessão passa a `modo: 'completo'` assim que o CAS `reativarConta` grava.
6. **Fora do escopo.** Suspensão por outro motivo (motivo NULL fica como antes, 401); reativação pela rota ou pelo front; pagamento embutido; prazo de reativação na tela.

Sem migração.

## Justificativa

- A allowlist por instância concentra a decisão no `preHandler`, sem `if` espalhado pelas rotas, e a rota nova nasce bloqueada.
- O 403 distingue a suspensão da sessão inválida e não provoca o laço com o login.
- A rota própria, sem cache e com falha parcial, mostra o que o Asaas diz agora e degrada item a item, sem derrubar a tela. As `contas` vêm primeiro porque só elas reativam.

**A tela não promete prazo de reativação**, porque a conta pode seguir suspensa sem prazo nestes casos:

- Só pendências `contas` reativam: pagar uma `dominios` não reativa.
- Assinatura não vigente (`job.js`): o job não reativa, e a lista pode vir vazia.
- `releitura_incompleta`: o job adia a reativação.
- Falha da Skymail no `restaurar`: o job adia a reativação.
- Boleto só vira `CONFIRMED`/`RECEIVED` depois da compensação.
- O intervalo do job é configurável até 24 h (`INADIMPLENCIA_INTERVALO_MS`).

## Consequências

- A sessão de conta suspensa amplia a superfície autenticada. Mitigação: allowlist por instância, teste de enumeração de todas as rotas `/api/*` e `security-reviewer` na revisão. TTL, renovação e `senhaEm` não mudam.
- Custo do Asaas: até 10 chamadas por carga e 10 cargas por janela de 15 min por conta, no máximo 100 chamadas por janela ([ADR 0013](0013-seguranca-transversal-e-observabilidade.md), item 4).
- Publicação fora de ordem: o front trata `modo` ausente como completo. API nova com front antigo leva o titular suspenso à tela de erro das seções, sem laço.

## Revisões

- 2026-12-13: criado (#355).
