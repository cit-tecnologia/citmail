-- Up Migration
-- Cupom de desconto na 1ª fatura (CIT-100): tabela `cupom` (cadastro por SQL com o papel de
-- migração, roteiro em docs/homologacao-api.md) e, no pedido, o cupom aplicado e o valor da 1ª
-- fatura da assinatura de contas. Nenhum código de cupom aqui: o repositório é público.
-- Usos de um cupom = pedidos com o `cupom_id` fora de `falhou_na_criacao` e `expirado`, e sem os que
-- estão em `aguardando_pagamento` há mais de 7 dias (contagem
-- sob `pg_advisory_xact_lock` na inserção do pedido; sem contador a devolver).

-- `codigo`: ao menos 8 caracteres, contra a tentativa de códigos.
-- `valor`: percentual (1 a 90) ou centavos (fixo). `valido_ate` nulo: sem validade.
-- `limite_usos` nulo: sem limite. Inativo responde como inexistente.
CREATE TABLE cupom (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo text NOT NULL UNIQUE CHECK (codigo ~ '^[A-Z0-9_-]{8,32}$'),
  tipo text NOT NULL CHECK (tipo IN ('percentual', 'fixo')),
  valor integer NOT NULL CHECK (valor > 0),
  valido_ate timestamptz,
  limite_usos integer CHECK (limite_usos > 0),
  ativo boolean NOT NULL DEFAULT true,
  criado_em timestamptz NOT NULL DEFAULT now(),
  CHECK (tipo <> 'percentual' OR valor BETWEEN 1 AND 90)
);

-- O valor da 1ª fatura de contas (com o piso de R$ 5,00 do Asaas) só existe com o cupom aplicado.
ALTER TABLE pedido
  ADD COLUMN cupom_id uuid REFERENCES cupom (id),
  ADD COLUMN primeira_fatura_contas_centavos integer CHECK (primeira_fatura_contas_centavos >= 500),
  ADD CONSTRAINT pedido_cupom_check CHECK ((cupom_id IS NULL) = (primeira_fatura_contas_centavos IS NULL));

-- Id no Asaas da cobrança de contas que nasceu com o valor do cupom: a única em que o webhook aceita
-- esse valor. Gravado só no INSERT, junto da assinatura.
ALTER TABLE assinatura
  ADD COLUMN cobranca_com_cupom_id text UNIQUE CHECK (cobranca_com_cupom_id ~ '^[A-Za-z0-9_]{1,64}$'),
  ADD CONSTRAINT assinatura_cobranca_cupom_check CHECK (cobranca_com_cupom_id IS NULL OR tipo = 'contas');

-- Contagem de usos e varredura `criacao-abandonada` (só pedidos com cupom).
CREATE INDEX pedido_cupom_idx ON pedido (cupom_id) WHERE cupom_id IS NOT NULL;

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. A aplicação só lê o
-- cupom (a trava do limite é consultiva, sem UPDATE na tabela) e grava as colunas novas só no INSERT
-- do pedido e da assinatura.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON cupom FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON cupom TO %I', papel);
  EXECUTE format('GRANT INSERT (cupom_id, primeira_fatura_contas_centavos) ON pedido TO %I', papel);
  EXECUTE format('GRANT INSERT (cobranca_com_cupom_id) ON assinatura TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com pedido que usou cupom, o down é recusado (perderia o valor da 1ª fatura que o
-- webhook aceita). O LOCK impede uma escrita entre a conferência e o DROP.
LOCK TABLE pedido, assinatura, cupom IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido WHERE cupom_id IS NOT NULL) THEN
    RAISE EXCEPTION 'pedidos com cupom: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DROP INDEX pedido_cupom_idx;
ALTER TABLE assinatura
  DROP CONSTRAINT assinatura_cobranca_cupom_check,
  DROP COLUMN cobranca_com_cupom_id;
ALTER TABLE pedido
  DROP CONSTRAINT pedido_cupom_check,
  DROP COLUMN primeira_fatura_contas_centavos,
  DROP COLUMN cupom_id;
DROP TABLE cupom;
