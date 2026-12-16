-- Up Migration
-- Aviso de fatura nova por e-mail (CIT-102): uma linha por cobrança já avisada (a varredura do worker
-- grava aqui e pede o e-mail na mesma transação) e a marca de rodízio da varredura por assinatura.
-- `lembrete_solicitado_em` fica reservada à história do lembrete de vencimento.
CREATE TABLE cobranca_aviso (
  cobranca_asaas_id text PRIMARY KEY CHECK (cobranca_asaas_id ~ '^[A-Za-z0-9_]{1,64}$'),
  assinatura_id uuid NOT NULL REFERENCES assinatura (id),
  vencimento date NOT NULL,
  criado_em timestamptz NOT NULL DEFAULT now(),
  lembrete_solicitado_em timestamptz
);

CREATE INDEX cobranca_aviso_assinatura_idx ON cobranca_aviso (assinatura_id);

-- Rodízio da varredura: as nulas primeiro, depois a leitura mais antiga.
ALTER TABLE assinatura ADD COLUMN faturas_varridas_em timestamptz;

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON cobranca_aviso FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON cobranca_aviso TO %I', papel);
  EXECUTE format('GRANT INSERT (cobranca_asaas_id, assinatura_id, vencimento) ON cobranca_aviso TO %I', papel);
  EXECUTE format('GRANT UPDATE (lembrete_solicitado_em) ON cobranca_aviso TO %I', papel);
  EXECUTE format('GRANT UPDATE (faturas_varridas_em) ON assinatura TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com linhas, o down é recusado (a varredura voltaria a avisar as faturas já avisadas). O LOCK
-- impede um INSERT entre a conferência e o DROP.
LOCK TABLE cobranca_aviso IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cobranca_aviso) THEN
    RAISE EXCEPTION 'cobranca_aviso com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE assinatura DROP COLUMN faturas_varridas_em;
DROP TABLE cobranca_aviso;
