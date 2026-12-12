-- Up Migration
-- Provisionamento do domínio existente e da caixa do titular (CIT-68): colunas de controle do
-- job em `pedido`, vocabulário fechado de `falha_motivo` no estado `falha_no_provisionamento` (o
-- estado já existe desde `pedidos`), a reserva durável dos recursos da Skymail por pedido
-- (`provisionamento_recurso`) e a operação `consultarLicenca` (recurso `licenca`) no log de
-- chamadas (mesmas listas de `src/skymail/vocabulario.js` e `src/provisionamento/erros.js`).

-- `provisionamento_tentado_em`: última reserva do job (gravada antes da Skymail).
-- `provisionamento_incerto_em`/`_recurso`: erro com efeito incerto num POST de criação; o job só
-- volta a esse recurso 30 s depois (ADR 0017, requisitos da #68), consultando antes de recriar.
ALTER TABLE pedido ADD COLUMN provisionamento_tentado_em timestamptz;
ALTER TABLE pedido ADD COLUMN provisionamento_incerto_em timestamptz;
ALTER TABLE pedido ADD COLUMN provisionamento_incerto_recurso text
  CHECK (provisionamento_incerto_recurso IN ('dominio', 'caixa'));
ALTER TABLE pedido ADD CONSTRAINT pedido_provisionamento_incerto_check
  CHECK ((provisionamento_incerto_em IS NULL) = (provisionamento_incerto_recurso IS NULL));

-- Em `falha_no_provisionamento`, só os códigos do job (sem texto da Skymail nem dado pessoal).
ALTER TABLE pedido ADD CONSTRAINT pedido_falha_provisionamento_check CHECK (
  estado <> 'falha_no_provisionamento' OR falha_motivo IS NULL OR falha_motivo IN (
    'sem_licenca', 'conflito_dominio', 'conflito_caixa', 'resposta_invalida', 'recusado', 'dados_invalidos',
    'esgotado', 'config_invalida'
  )
);

-- Dono de cada recurso da Skymail: o `clientId` da revenda é o mesmo em todo pedido, então só a
-- reserva distingue o pedido que criou o domínio ou a caixa. `recurso_hmac`: HMAC-SHA256 (hex) do
-- nome normalizado (minúsculas, sem ponto final) com `CITMAIL_SERVICO_EMAIL_LOG_SEGREDO`, como o
-- `caixa_hmac` do log: nada de domínio ou endereço em claro. `post_enviado_em`: gravado antes do
-- POST de criação; com ele, o recurso já existente na Skymail é deste pedido (`jaExistia` aceito).
CREATE TABLE provisionamento_recurso (
  recurso_hmac char(64) PRIMARY KEY CHECK (recurso_hmac ~ '^[0-9a-f]{64}$'),
  tipo text NOT NULL CHECK (tipo IN ('dominio', 'caixa')),
  pedido_id uuid NOT NULL REFERENCES pedido (id),
  post_enviado_em timestamptz,
  criado_em timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX provisionamento_recurso_pedido_idx ON provisionamento_recurso (pedido_id);

-- Log de chamadas: a consulta de licença (`GET /client/{id}/product/{p}`, só leitura).
ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_operacao_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_operacao_check CHECK (operacao IN (
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa',
  'consultarLicenca'
));
ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_recurso_tipo_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_recurso_tipo_check
  CHECK (recurso_tipo IN ('sessao', 'dominio', 'caixa', 'licenca'));

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. UPDATE só nas colunas do
-- job (`estado` e `falha_motivo` já têm UPDATE desde `pedidos`); na reserva, INSERT sem
-- `post_enviado_em` (nasce nulo) e UPDATE só nele. Nada de DELETE: liberar ou transferir reserva é intervenção manual.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (provisionamento_tentado_em, provisionamento_incerto_em, provisionamento_incerto_recurso) '
    'ON pedido TO %I',
    papel
  );
  EXECUTE format('REVOKE ALL ON provisionamento_recurso FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON provisionamento_recurso TO %I', papel);
  EXECUTE format('GRANT INSERT (recurso_hmac, tipo, pedido_id) ON provisionamento_recurso TO %I', papel);
  EXECUTE format('GRANT UPDATE (post_enviado_em) ON provisionamento_recurso TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com reserva gravada, coluna nova preenchida ou linha do log com a operação nova, o down
-- é recusado (perderia o dono dos recursos já criados na Skymail). O LOCK impede uma escrita
-- entre a conferência e o ALTER.
LOCK TABLE pedido, provisionamento_recurso, skymail_chamada IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM provisionamento_recurso)
     OR EXISTS (SELECT 1 FROM pedido WHERE provisionamento_tentado_em IS NOT NULL
                                       OR provisionamento_incerto_em IS NOT NULL
                                       OR provisionamento_incerto_recurso IS NOT NULL)
     OR EXISTS (SELECT 1 FROM skymail_chamada WHERE operacao = 'consultarLicenca' OR recurso_tipo = 'licenca') THEN
    RAISE EXCEPTION 'provisionamento: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DROP TABLE provisionamento_recurso;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'REVOKE UPDATE (provisionamento_tentado_em, provisionamento_incerto_em, provisionamento_incerto_recurso) '
    'ON pedido FROM %I',
    papel
  );
END
$$;

ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_recurso_tipo_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_recurso_tipo_check
  CHECK (recurso_tipo IN ('sessao', 'dominio', 'caixa'));
ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_operacao_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_operacao_check CHECK (operacao IN (
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa'
));

ALTER TABLE pedido DROP CONSTRAINT pedido_falha_provisionamento_check;
ALTER TABLE pedido DROP CONSTRAINT pedido_provisionamento_incerto_check;
ALTER TABLE pedido DROP COLUMN provisionamento_incerto_recurso;
ALTER TABLE pedido DROP COLUMN provisionamento_incerto_em;
ALTER TABLE pedido DROP COLUMN provisionamento_tentado_em;
