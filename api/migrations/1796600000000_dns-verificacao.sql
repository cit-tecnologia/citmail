-- Up Migration
-- Verificação do DNS do domínio principal (CIT-74): colunas do job `verificar_dns`, da rota "verificar
-- agora" e da deduplicação do alerta `dns` por estado, em `pedido_dominio` (mesmas listas de
-- `src/dns/verificacao.js` e `src/dns/alerta.js`).

-- `dns_verificado_em`: primeira verificação completa (MX, SPF e DKIM corretos); nunca volta a nulo (a
-- regressão não rebaixa). `dns_verificacao_iniciada_em`: primeira execução (base da agenda de 7 dias);
-- `_ultima_em`: início da última execução; `_proxima_em`: próxima execução agendada (nula na parada);
-- `_solicitada_em`: último "verificar agora" aceito (limite de 1 por minuto). `_resultado`: o da última
-- execução. `_registros`: `[{ tipo, nome, valor, status, obrigatorio }]` com o valor das instruções,
-- nunca o lido do DNS. `dns_alerta_estado`: último código de alerta `dns` enfileirado (nulo = nenhum).
ALTER TABLE pedido_dominio ADD COLUMN dns_verificado_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_iniciada_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_ultima_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_proxima_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_solicitada_em timestamptz;
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_resultado text
  CHECK (dns_verificacao_resultado IN ('pendente', 'verificado', 'regressao', 'indeterminado'));
ALTER TABLE pedido_dominio ADD COLUMN dns_verificacao_registros jsonb
  CHECK (jsonb_typeof(dns_verificacao_registros) = 'array' AND pg_column_size(dns_verificacao_registros) < 8192);
ALTER TABLE pedido_dominio ADD COLUMN dns_alerta_estado text
  CHECK (dns_alerta_estado IN ('dns_divergente', 'dns_regressao', 'dns_nao_verificado', 'verificacao_falha'));

-- Laço da verificação: vencidos por `dns_verificacao_proxima_em` (os ainda não iniciados entram pelo filtro
-- de elegível, com `NULLS FIRST`).
CREATE INDEX pedido_dominio_dns_verificacao_proxima_idx ON pedido_dominio (dns_verificacao_proxima_em)
  WHERE dns_verificacao_proxima_em IS NOT NULL;

-- UPDATE só nas colunas novas (API e worker usam o mesmo papel).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (dns_verificado_em, dns_verificacao_iniciada_em, dns_verificacao_ultima_em, '
    'dns_verificacao_proxima_em, dns_verificacao_solicitada_em, dns_verificacao_resultado, '
    'dns_verificacao_registros, dns_alerta_estado) ON pedido_dominio TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com coluna nova preenchida, o down é recusado (perderia o `dns_verificado_em`, que garante um único
-- `dominio_verificado`, e a deduplicação do alerta). O LOCK impede uma escrita entre a conferência e o ALTER.
LOCK TABLE pedido_dominio IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido_dominio
              WHERE dns_verificado_em IS NOT NULL OR dns_verificacao_iniciada_em IS NOT NULL
                 OR dns_verificacao_ultima_em IS NOT NULL OR dns_verificacao_proxima_em IS NOT NULL
                 OR dns_verificacao_solicitada_em IS NOT NULL OR dns_verificacao_resultado IS NOT NULL
                 OR dns_verificacao_registros IS NOT NULL OR dns_alerta_estado IS NOT NULL) THEN
    RAISE EXCEPTION 'dns_verificacao: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'REVOKE UPDATE (dns_verificado_em, dns_verificacao_iniciada_em, dns_verificacao_ultima_em, '
    'dns_verificacao_proxima_em, dns_verificacao_solicitada_em, dns_verificacao_resultado, '
    'dns_verificacao_registros, dns_alerta_estado) ON pedido_dominio FROM %I',
    papel
  );
END
$$;

DROP INDEX pedido_dominio_dns_verificacao_proxima_idx;
ALTER TABLE pedido_dominio DROP COLUMN dns_alerta_estado;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_registros;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_resultado;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_solicitada_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_proxima_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_ultima_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificacao_iniciada_em;
ALTER TABLE pedido_dominio DROP COLUMN dns_verificado_em;
