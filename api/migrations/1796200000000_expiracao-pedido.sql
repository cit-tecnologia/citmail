-- Up Migration
-- Expiração do pedido não pago (CIT-291; ADRs 0008, 0013 e 0014): estado `expirado` no
-- pedido, colunas de controle da varredura do worker em `pedido` e `assinatura`, índice
-- parcial da varredura, UPDATE por coluna para o papel da aplicação e a ação
-- `pedido_expirado` no CHECK da auditoria (mesma lista de `src/auditoria/vocabulario.js`).

ALTER TABLE pedido DROP CONSTRAINT pedido_estado_check;
ALTER TABLE pedido ADD CONSTRAINT pedido_estado_check CHECK (estado IN (
  'criando', 'aguardando_pagamento', 'falhou_na_criacao', 'aguardando_pagamento_do_dominio',
  'aguardando_registro_de_dominio', 'pago', 'ativo', 'falha_no_provisionamento', 'cancelado', 'expirado'
));

-- `expiracao_tentada_em`: última tentativa da varredura (gravada antes do Asaas).
-- `expiracao_falha`: código da última falha (vocabulário fechado, nunca texto livre);
-- `expiracao_falhas`: ciclos seguidos com falha. `expiracao_alertada_em` e
-- `expiracao_parcial_alertada_em`: alertas da expiração (1 por dia) e do pagamento parcial
-- (1 por pedido). `expiracao_vencimento`: vencimento da cobrança removida (corte gravado antes
-- da remoção); `expiracao_cobrancas_removidas`: cobranças já removidas (limite inferior).
ALTER TABLE pedido ADD COLUMN expiracao_tentada_em timestamptz;
ALTER TABLE pedido ADD COLUMN expiracao_falhas integer NOT NULL DEFAULT 0 CHECK (expiracao_falhas >= 0);
ALTER TABLE pedido ADD COLUMN expiracao_falha text CHECK (expiracao_falha IS NULL OR expiracao_falha IN (
  'fatura_paga', 'em_analise_de_risco', 'status_desconhecido',
  'http_5xx', 'http_429', 'timeout', 'rede', 'resposta_invalida', 'banco', 'cobranca_restante',
  'assinatura_nao_removida', 'orcamento_esgotado',
  'sem_cobranca', 'faturas_demais', 'remocao_recusada', 'assinatura_removida_fora', 'conflito'
));
ALTER TABLE pedido ADD COLUMN expiracao_alertada_em timestamptz;
ALTER TABLE pedido ADD COLUMN expiracao_parcial_alertada_em timestamptz;
ALTER TABLE pedido ADD COLUMN expiracao_vencimento date;
ALTER TABLE pedido ADD COLUMN expiracao_cobrancas_removidas integer NOT NULL DEFAULT 0 CHECK (expiracao_cobrancas_removidas >= 0);

-- Ids das cobranças já vistas na assinatura (união entre ciclos), para remover de novo sem
-- depender da listagem do Asaas; `expiracao_cobrancas_confirmadas`: as já confirmadas removidas
-- na retomada (progresso entre ciclos, sem consultá-las de novo).
ALTER TABLE assinatura ADD COLUMN expiracao_cobrancas text[] NOT NULL DEFAULT '{}';
ALTER TABLE assinatura ADD COLUMN expiracao_cobrancas_confirmadas text[] NOT NULL DEFAULT '{}';

CREATE INDEX pedido_expiracao_varredura_idx ON pedido (expiracao_tentada_em NULLS FIRST, criado_em, id)
  WHERE estado = 'aguardando_pagamento';

-- Ação nova da auditoria: pedido expirado pela varredura do worker.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada', 'pedido_expirado'
));

-- UPDATE só nas colunas da expiração (`estado` já tem UPDATE desde `pedidos`). Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format(
    'GRANT UPDATE (expiracao_tentada_em, expiracao_falhas, expiracao_falha, expiracao_alertada_em, '
    'expiracao_parcial_alertada_em, expiracao_vencimento, expiracao_cobrancas_removidas) ON pedido TO %I',
    papel
  );
  EXECUTE format('GRANT UPDATE (expiracao_cobrancas, expiracao_cobrancas_confirmadas) ON assinatura TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com pedido `expirado`, corte gravado ou cobranças guardadas, o down é recusado (o
-- CHECK antigo e as colunas perderiam o rastro). O LOCK impede uma escrita entre a conferência
-- e o ALTER.
LOCK TABLE pedido, assinatura, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pedido WHERE estado = 'expirado' OR expiracao_vencimento IS NOT NULL)
     OR EXISTS (SELECT 1 FROM assinatura WHERE cardinality(expiracao_cobrancas) > 0
                                           OR cardinality(expiracao_cobrancas_confirmadas) > 0)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'pedido_expirado') THEN
    RAISE EXCEPTION 'pedidos expirados: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE UPDATE (expiracao_cobrancas, expiracao_cobrancas_confirmadas) ON assinatura FROM %I', papel);
  EXECUTE format(
    'REVOKE UPDATE (expiracao_tentada_em, expiracao_falhas, expiracao_falha, expiracao_alertada_em, '
    'expiracao_parcial_alertada_em, expiracao_vencimento, expiracao_cobrancas_removidas) ON pedido FROM %I',
    papel
  );
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada',
  'cancelamento_data_calculada'
));

DROP INDEX pedido_expiracao_varredura_idx;
ALTER TABLE assinatura DROP COLUMN expiracao_cobrancas_confirmadas;
ALTER TABLE assinatura DROP COLUMN expiracao_cobrancas;
ALTER TABLE pedido DROP COLUMN expiracao_cobrancas_removidas;
ALTER TABLE pedido DROP COLUMN expiracao_vencimento;
ALTER TABLE pedido DROP COLUMN expiracao_parcial_alertada_em;
ALTER TABLE pedido DROP COLUMN expiracao_alertada_em;
ALTER TABLE pedido DROP COLUMN expiracao_falha;
ALTER TABLE pedido DROP COLUMN expiracao_falhas;
ALTER TABLE pedido DROP COLUMN expiracao_tentada_em;

ALTER TABLE pedido DROP CONSTRAINT pedido_estado_check;
ALTER TABLE pedido ADD CONSTRAINT pedido_estado_check CHECK (estado IN (
  'criando', 'aguardando_pagamento', 'falhou_na_criacao', 'aguardando_pagamento_do_dominio',
  'aguardando_registro_de_dominio', 'pago', 'ativo', 'falha_no_provisionamento', 'cancelado'
));
