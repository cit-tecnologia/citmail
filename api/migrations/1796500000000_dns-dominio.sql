-- Up Migration
-- DNS e DKIM do domínio principal provisionado (CIT-333): colunas de controle do job `configurar_dns`
-- em `pedido_dominio` e as 4 operações de DNS/DKIM no log de chamadas da Skymail (mesmas listas de
-- `src/dns/erros.js` e `src/skymail/vocabulario.js`).

-- `dns_estado`: desfecho do job (`pendente` durante a execução; `falha` só com `dns_falha_motivo`).
-- `dkim_estado`: lido do GET final do DKIM. `dns_instrucoes`: registros a publicar (lidos da zona ou os
-- esperados), nunca a chave privada do DKIM. `dns_tentado_em`: última execução; `dns_configurado_em`:
-- gravação do desfecho. `dns_incerto_em`/`_recurso`: erro com efeito incerto num POST; o job só volta
-- 30 s depois (ADR 0017, requisitos da #68). `dns_post_entradas_em`/`dns_post_dkim_em`: gravadas antes
-- do POST do `default-entries` e do DKIM; com elas, o POST nunca se repete (só o GET decide).
ALTER TABLE pedido_dominio ADD COLUMN dns_estado text
  CHECK (dns_estado IN ('pendente', 'configurado', 'aguardando_dns_externo', 'divergente', 'falha'));
ALTER TABLE pedido_dominio ADD COLUMN dns_falha_motivo text
  CHECK (dns_falha_motivo IN ('resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado', 'config_invalida', 'inelegivel'));
ALTER TABLE pedido_dominio ADD CONSTRAINT pedido_dominio_dns_falha_check
  CHECK ((dns_estado IS NOT DISTINCT FROM 'falha') = (dns_falha_motivo IS NOT NULL));
ALTER TABLE pedido_dominio ADD COLUMN dkim_estado text CHECK (dkim_estado IN ('pendente', 'configurado'));
ALTER TABLE pedido_dominio ADD COLUMN dns_instrucoes jsonb
  CHECK (jsonb_typeof(dns_instrucoes) = 'object' AND pg_column_size(dns_instrucoes) < 16384);
ALTER TABLE pedido_dominio ADD COLUMN dns_tentado_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_configurado_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_incerto_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_incerto_recurso text
  CHECK (dns_incerto_recurso IN ('entradas_padrao', 'propriedade', 'dkim'));
ALTER TABLE pedido_dominio ADD CONSTRAINT pedido_dominio_dns_incerto_check
  CHECK ((dns_incerto_em IS NULL) = (dns_incerto_recurso IS NULL));
ALTER TABLE pedido_dominio ADD COLUMN dns_post_entradas_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_post_dkim_em timestamptz;

-- Log de chamadas: leitura das entradas DNS, `default-entries`, leitura e configuração do DKIM
-- (recurso `dominio`, já aceito).
ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_operacao_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_operacao_check CHECK (operacao IN (
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa',
  'consultarLicenca', 'consultarEntradasDns', 'criarEntradasPadrao', 'consultarDkim', 'configurarDkim'
));

-- UPDATE só nas colunas do job (o nome, o tipo e o papel do domínio não mudam).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (dns_estado, dns_falha_motivo, dkim_estado, dns_instrucoes, dns_tentado_em, dns_configurado_em, '
    'dns_incerto_em, dns_incerto_recurso, dns_post_entradas_em, dns_post_dkim_em) ON pedido_dominio TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com coluna nova preenchida ou linha do log com operação nova, o down é recusado (perderia
-- as marcas que impedem repetir o POST na Skymail). O LOCK impede uma escrita entre a conferência e o ALTER.
LOCK TABLE pedido_dominio, skymail_chamada IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido_dominio
              WHERE dns_estado IS NOT NULL OR dns_falha_motivo IS NOT NULL OR dkim_estado IS NOT NULL
                 OR dns_instrucoes IS NOT NULL OR dns_tentado_em IS NOT NULL OR dns_configurado_em IS NOT NULL
                 OR dns_incerto_em IS NOT NULL OR dns_incerto_recurso IS NOT NULL
                 OR dns_post_entradas_em IS NOT NULL OR dns_post_dkim_em IS NOT NULL)
     OR EXISTS (SELECT 1 FROM skymail_chamada
                 WHERE operacao IN ('consultarEntradasDns', 'criarEntradasPadrao', 'consultarDkim', 'configurarDkim')) THEN
    RAISE EXCEPTION 'dns: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'REVOKE UPDATE (dns_estado, dns_falha_motivo, dkim_estado, dns_instrucoes, dns_tentado_em, dns_configurado_em, '
    'dns_incerto_em, dns_incerto_recurso, dns_post_entradas_em, dns_post_dkim_em) ON pedido_dominio FROM %I',
    papel
  );
END
$$;

ALTER TABLE skymail_chamada DROP CONSTRAINT skymail_chamada_operacao_check;
ALTER TABLE skymail_chamada ADD CONSTRAINT skymail_chamada_operacao_check CHECK (operacao IN (
  'login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa',
  'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa',
  'consultarLicenca'
));

ALTER TABLE pedido_dominio DROP CONSTRAINT pedido_dominio_dns_incerto_check;
ALTER TABLE pedido_dominio DROP CONSTRAINT pedido_dominio_dns_falha_check;
ALTER TABLE pedido_dominio DROP COLUMN dns_post_dkim_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_post_entradas_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_incerto_recurso;
ALTER TABLE pedido_dominio DROP COLUMN dns_incerto_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_configurado_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_tentado_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_instrucoes;
ALTER TABLE pedido_dominio DROP COLUMN dkim_estado;
ALTER TABLE pedido_dominio DROP COLUMN dns_falha_motivo;
ALTER TABLE pedido_dominio DROP COLUMN dns_estado;
