-- Up Migration
-- Log de chamadas à API da Skymail (CIT-67): uma linha por requisição HTTP, só inclusão
-- (molde da `auditoria`). Sem segredo, senha nem endereço de caixa em claro: o endereço
-- só aparece como HMAC-SHA256 (`caixa_hmac`). O papel `<banco>_aplicacao` já existe
-- (migração `auditoria`).

-- O vocabulário de `operacao` é o de `src/skymail/vocabulario.js`: mudou aqui, muda lá.
CREATE TABLE skymail_chamada (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- clock_timestamp(): instante do registro, não o início da transação do chamador.
  ocorrido_em timestamptz NOT NULL DEFAULT clock_timestamp(),
  operacao text NOT NULL CHECK (operacao IN ('login', 'obterDominio', 'criarDominio', 'consultarPropriedade', 'criarPropriedade', 'obterCaixa', 'obterCaixaExcluida', 'criarCaixa', 'trocarSenha', 'suspenderCaixa', 'reativarCaixa', 'excluirCaixa')),
  metodo text NOT NULL CHECK (char_length(metodo) BETWEEN 1 AND 10),
  rota_modelo text NOT NULL CHECK (char_length(rota_modelo) BETWEEN 1 AND 128),
  recurso_tipo text NOT NULL CHECK (recurso_tipo IN ('sessao', 'dominio', 'caixa')),
  recurso_ref text CHECK (char_length(recurso_ref) BETWEEN 1 AND 253),
  caixa_hmac char(64) CHECK (caixa_hmac ~ '^[0-9a-f]{64}$'),
  http_status int CHECK (http_status BETWEEN 100 AND 599),
  resultado text NOT NULL CHECK (resultado IN ('sucesso', 'falha')),
  erro_tipo text CHECK (char_length(erro_tipo) BETWEEN 1 AND 32),
  duracao_ms int NOT NULL CHECK (duracao_ms >= 0),
  tentativa smallint NOT NULL CHECK (tentativa >= 1),
  correlacao_id text CHECK (char_length(correlacao_id) <= 128)
);

CREATE INDEX skymail_chamada_ocorrido_em_idx ON skymail_chamada (ocorrido_em);
CREATE INDEX skymail_chamada_correlacao_idx ON skymail_chamada (correlacao_id);

-- Só inclusão, até para o dono, sem exceção (retenção futura: ADR 0017).
-- search_path fixo: um objeto em `public` não sombreia o do catálogo.
CREATE FUNCTION skymail_chamada_bloquear_alteracao() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'skymail_chamada só de inclusão: % bloqueado', TG_OP USING ERRCODE = 'P0001';
END;
$$;

CREATE TRIGGER skymail_chamada_bloquear_alteracao_linha
  BEFORE UPDATE OR DELETE ON skymail_chamada
  FOR EACH ROW EXECUTE FUNCTION skymail_chamada_bloquear_alteracao();

CREATE TRIGGER skymail_chamada_bloquear_truncate
  BEFORE TRUNCATE ON skymail_chamada
  FOR EACH STATEMENT EXECUTE FUNCTION skymail_chamada_bloquear_alteracao();

-- O instante é sempre o do banco, até para o dono ou superusuário que informe a coluna.
CREATE FUNCTION skymail_chamada_definir_ocorrido_em() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.ocorrido_em := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER skymail_chamada_definir_ocorrido_em_linha
  BEFORE INSERT ON skymail_chamada
  FOR EACH ROW EXECUTE FUNCTION skymail_chamada_definir_ocorrido_em();

-- ALWAYS: os triggers valem também com `session_replication_role = replica`.
ALTER TABLE skymail_chamada ENABLE ALWAYS TRIGGER skymail_chamada_bloquear_alteracao_linha;
ALTER TABLE skymail_chamada ENABLE ALWAYS TRIGGER skymail_chamada_bloquear_truncate;
ALTER TABLE skymail_chamada ENABLE ALWAYS TRIGGER skymail_chamada_definir_ocorrido_em_linha;

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. INSERT só nas
-- colunas do serviço: `id` e `ocorrido_em` ficam fora do alcance da aplicação (42501).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON skymail_chamada FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON skymail_chamada TO %I', papel);
  EXECUTE format(
    'GRANT INSERT (operacao, metodo, rota_modelo, recurso_tipo, recurso_ref, caixa_hmac, http_status, '
    'resultado, erro_tipo, duracao_ms, tentativa, correlacao_id) ON skymail_chamada TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com registros, o down é recusado (DROP TABLE não dispara trigger).
-- O LOCK impede um INSERT entre a conferência e o DROP.
LOCK TABLE skymail_chamada IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM skymail_chamada) THEN
    RAISE EXCEPTION 'skymail_chamada com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DROP TABLE skymail_chamada;
DROP FUNCTION skymail_chamada_bloquear_alteracao();
DROP FUNCTION skymail_chamada_definir_ocorrido_em();
