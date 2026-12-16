-- Up Migration
-- Suspensão e reativação por inadimplência (CIT-79): pendência por cobrança vencida, estado operacional da
-- Skymail por conta, GRANT de escrita em `suspensa_em`/`motivo_suspensao` e CHECK de coerência da suspensão.
-- Vocabulários (`motivo_resolucao`, `falha_codigo`): mesmas listas de `src/inadimplencia/vocabulario.js`
-- (mudou aqui, muda lá, numa nova migração).

-- CHECK de um sentido: data ou motivo da suspensão só em conta `suspensa`. `suspensa` sem data continua
-- aceita (estado semeado pelos testes do painel). A transição `suspensa → cancelada` (#85) precisa zerar as
-- duas colunas no mesmo UPDATE.
ALTER TABLE conta_titular ADD CONSTRAINT conta_titular_suspensao_coerente
  CHECK (estado = 'suspensa' OR (suspensa_em IS NULL AND motivo_suspensao IS NULL));

-- Uma linha por cobrança vencida de assinatura com pedido `ativo` (consumidor `inadimplencia_vencida`).
-- `conferida_em`: última releitura no Asaas pelo job (ordem `NULLS FIRST` e janela de 24 h de "tudo relido").
CREATE TABLE inadimplencia_cobranca (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cobranca_asaas_id text NOT NULL UNIQUE CHECK (cobranca_asaas_id ~ '^[A-Za-z0-9_]{1,64}$'),
  assinatura_id uuid NOT NULL REFERENCES assinatura (id),
  conta_titular_id uuid NOT NULL REFERENCES conta_titular (id),
  tipo text NOT NULL CHECK (tipo IN ('contas', 'dominios')),
  vencimento date NOT NULL,
  situacao text NOT NULL DEFAULT 'aberta' CHECK (situacao IN ('aberta', 'quitada', 'descartada')),
  motivo_resolucao text
    CHECK (motivo_resolucao IN ('paga', 'removida', 'assinatura_cancelada', 'conta_cancelada', 'pedido_inativo')),
  resolvida_em timestamptz,
  conferida_em timestamptz,
  criado_em timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inadimplencia_cobranca_resolvida_check CHECK ((situacao = 'aberta') = (resolvida_em IS NULL)),
  CONSTRAINT inadimplencia_cobranca_motivo_check CHECK ((situacao = 'aberta') = (motivo_resolucao IS NULL))
);

CREATE INDEX inadimplencia_cobranca_aberta_idx ON inadimplencia_cobranca (conta_titular_id, conferida_em NULLS FIRST, vencimento)
  WHERE situacao = 'aberta';
CREATE INDEX inadimplencia_cobranca_resolvida_idx ON inadimplencia_cobranca (conta_titular_id, resolvida_em)
  WHERE situacao <> 'aberta';

-- Estado operacional da Skymail por conta. Invariante: `caixa_alvo IS NULL` ⇒ as caixas conhecidas batem com
-- `conta_titular.estado`. `cobranca_suspensao`: a cobrança que suspendeu (payload de `conta_reativada`).
-- `put_enviado_em`: instante da execução dona da marca (limpeza por CAS). `incerto_em`: último efeito incerto
-- (30 s antes de novo PUT). `conferida_em`: última execução do job que releu a conta (rodízio da varredura).
-- `falha_codigo`/`falha_em`: última parada com alerta (o alerta só sai se o CAS gravou).
CREATE TABLE inadimplencia_conta (
  conta_titular_id uuid PRIMARY KEY REFERENCES conta_titular (id),
  cobranca_suspensao text CHECK (cobranca_suspensao ~ '^[A-Za-z0-9_]{1,64}$'),
  caixa_alvo text CHECK (caixa_alvo IN ('disabled', 'active')),
  put_enviado_em timestamptz,
  incerto_em timestamptz,
  tentada_em timestamptz,
  conferida_em timestamptz,
  falha_codigo text CHECK (falha_codigo IN (
    'caixa_inexistente', 'config_invalida', 'resposta_invalida', 'recusado', 'dados_invalidos', 'esgotado'
  )),
  falha_em timestamptz,
  CONSTRAINT inadimplencia_conta_marca_check CHECK ((caixa_alvo IS NULL) = (put_enviado_em IS NULL)),
  CONSTRAINT inadimplencia_conta_falha_check CHECK ((falha_codigo IS NULL) = (falha_em IS NULL))
);

CREATE INDEX inadimplencia_conta_marca_idx ON inadimplencia_conta (conta_titular_id) WHERE caixa_alvo IS NOT NULL;
CREATE INDEX inadimplencia_conta_conferida_idx ON inadimplencia_conta (conferida_em NULLS FIRST);

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. Nada de DELETE.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('GRANT UPDATE (suspensa_em, motivo_suspensao) ON conta_titular TO %I', papel);
  EXECUTE format('REVOKE ALL ON inadimplencia_cobranca FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON inadimplencia_cobranca TO %I', papel);
  EXECUTE format(
    'GRANT INSERT (cobranca_asaas_id, assinatura_id, conta_titular_id, tipo, vencimento) ON inadimplencia_cobranca TO %I',
    papel
  );
  EXECUTE format(
    'GRANT UPDATE (situacao, motivo_resolucao, resolvida_em, conferida_em, vencimento) ON inadimplencia_cobranca TO %I',
    papel
  );
  EXECUTE format('REVOKE ALL ON inadimplencia_conta FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON inadimplencia_conta TO %I', papel);
  EXECUTE format('GRANT INSERT (conta_titular_id) ON inadimplencia_conta TO %I', papel);
  EXECUTE format(
    'GRANT UPDATE (cobranca_suspensao, caixa_alvo, put_enviado_em, incerto_em, tentada_em, conferida_em, '
    'falha_codigo, falha_em) ON inadimplencia_conta TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com linha em qualquer das duas tabelas ou conta com `suspensa_em` preenchido, o down é recusado
-- (perderia a cobrança que suspendeu e a marca das caixas possivelmente fora do estado da conta). O LOCK
-- impede uma escrita entre a conferência e o DROP.
LOCK TABLE conta_titular, inadimplencia_cobranca, inadimplencia_conta IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM inadimplencia_cobranca)
     OR EXISTS (SELECT 1 FROM inadimplencia_conta)
     OR EXISTS (SELECT 1 FROM conta_titular WHERE suspensa_em IS NOT NULL) THEN
    RAISE EXCEPTION 'inadimplencia: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE conta_titular DROP CONSTRAINT conta_titular_suspensao_coerente;

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE UPDATE (suspensa_em, motivo_suspensao) ON conta_titular FROM %I', papel);
END
$$;

DROP TABLE inadimplencia_conta;
DROP TABLE inadimplencia_cobranca;
