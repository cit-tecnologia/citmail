-- Up Migration
-- Quantidade de contas por assinatura e alteração do valor no Asaas (E3-H6; CIT-83; ADRs 0012 e
-- 0014): tabela `assinatura_quantidade` (quantidade atual por tipo; sem linha, vale o retrato do
-- pedido), tabela `assinatura_alteracao` (cada mudança de quantidade, com o estado da escrita no
-- Asaas: `pendente`, `aplicada` ou `falhou`), UPDATE de `assinatura.valor_centavos` para o papel
-- da aplicação e a ação `assinatura_alterada` no CHECK da auditoria (mesma lista de
-- `src/auditoria/vocabulario.js`). O nome das tabelas evita `conta` (teste de nomes do pedido).

-- Sem backfill: a 1ª alteração materializa os tipos do retrato e o tipo alterado.
CREATE TABLE assinatura_quantidade (
  assinatura_id uuid NOT NULL REFERENCES assinatura (id),
  tipo text NOT NULL CHECK (tipo IN ('5gb', '25gb', '50gb')),
  quantidade integer NOT NULL CHECK (quantidade BETWEEN 0 AND 500),
  PRIMARY KEY (assinatura_id, tipo)
);

-- `versao_tabela`: versão da tabela de preços do recálculo. `geracao` e `alertado_em`: alerta da
-- alerta da alteração, no máximo um a cada 24 h (uma geração por alerta). `tentado_em`: última
-- reconciliação pela varredura do worker (as tentadas há pouco saem do lote). `concluida_em` nula
-- só em `pendente`.
CREATE TABLE assinatura_alteracao (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assinatura_id uuid NOT NULL REFERENCES assinatura (id),
  tipo text NOT NULL CHECK (tipo IN ('5gb', '25gb', '50gb')),
  de integer NOT NULL CHECK (de BETWEEN 0 AND 500),
  para integer NOT NULL CHECK (para BETWEEN 0 AND 500),
  valor_anterior_centavos integer NOT NULL CHECK (valor_anterior_centavos > 0),
  valor_novo_centavos integer NOT NULL CHECK (valor_novo_centavos > 0),
  versao_tabela text NOT NULL CHECK (char_length(versao_tabela) BETWEEN 1 AND 32),
  autor_tipo text NOT NULL CHECK (autor_tipo IN ('cliente', 'sistema', 'equipe')),
  autor_id uuid NOT NULL,
  estado text NOT NULL DEFAULT 'pendente' CHECK (estado IN ('pendente', 'aplicada', 'falhou')),
  falha_motivo text CHECK (falha_motivo ~ '^[a-z][a-z0-9_]{0,47}$'),
  criado_em timestamptz NOT NULL DEFAULT now(),
  concluida_em timestamptz,
  alertado_em timestamptz,
  tentado_em timestamptz,
  geracao integer NOT NULL DEFAULT 0 CHECK (geracao >= 0),
  CHECK (de <> para),
  CHECK ((estado = 'pendente') = (concluida_em IS NULL))
);

-- Uma pendente por assinatura (corrida: o 2º INSERT recebe 23505).
CREATE UNIQUE INDEX assinatura_alteracao_pendente_idx ON assinatura_alteracao (assinatura_id)
  WHERE estado = 'pendente';
-- Valores anteriores aceitos pelo webhook na janela de um ciclo.
CREATE INDEX assinatura_alteracao_aplicada_idx ON assinatura_alteracao (assinatura_id, concluida_em)
  WHERE estado = 'aplicada';

-- Ação nova da auditoria: quantidade de contas (e valor) da assinatura alterada.
ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado', 'assinatura_alterada'
));

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. Nada de DELETE. Em
-- `assinatura`, UPDATE também do valor (o compare-and-set fica no `WHERE` do serviço).
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON assinatura_quantidade, assinatura_alteracao FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON assinatura_quantidade, assinatura_alteracao TO %I', papel);
  EXECUTE format('GRANT INSERT (assinatura_id, tipo, quantidade) ON assinatura_quantidade TO %I', papel);
  EXECUTE format('GRANT UPDATE (quantidade) ON assinatura_quantidade TO %I', papel);
  EXECUTE format(
    'GRANT INSERT (assinatura_id, tipo, de, para, valor_anterior_centavos, valor_novo_centavos, versao_tabela, '
    'autor_tipo, autor_id) ON assinatura_alteracao TO %I',
    papel
  );
  EXECUTE format(
    'GRANT UPDATE (estado, falha_motivo, concluida_em, alertado_em, geracao, tentado_em) ON assinatura_alteracao TO %I',
    papel
  );
  EXECUTE format('GRANT UPDATE (valor_centavos) ON assinatura TO %I', papel);
END
$$;

-- Down Migration
-- Guarda: com alteração ou auditoria da ação nova, o down é recusado (o valor da assinatura
-- já pode ter mudado). `assinatura_quantidade` sai sem guarda: sem alteração, é igual ao
-- retrato. O LOCK impede uma escrita entre a conferência e o DROP.
LOCK TABLE assinatura_alteracao, assinatura_quantidade, auditoria IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM assinatura_alteracao)
     OR EXISTS (SELECT 1 FROM auditoria WHERE acao = 'assinatura_alterada') THEN
    RAISE EXCEPTION 'alterações de assinatura com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

ALTER TABLE auditoria DROP CONSTRAINT auditoria_acao_check;
ALTER TABLE auditoria ADD CONSTRAINT auditoria_acao_check CHECK (acao IN (
  'login', 'login_falhou', 'conta_bloqueada', 'caixa_criada', 'caixa_excluida', 'senha_trocada',
  'cadastro_alterado', 'assinatura_cancelada', 'dados_excluidos', 'conta_suspensa', 'conta_reativada',
  'dominio_registrado_manualmente', 'dados_titular_consultados', 'cancelamento_solicitado'
));

DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE UPDATE (valor_centavos) ON assinatura FROM %I', papel);
END
$$;

DROP TABLE assinatura_alteracao;
DROP TABLE assinatura_quantidade;
