-- Up Migration
-- Caixas de e-mail adicionais (CIT-84; ADR 0014): `caixa_adicional` (uma linha por caixa criada pelo painel; o
-- titular `contato@` não entra, continua derivado do pedido) e `caixa_operacao` (a criação ou a exclusão de uma
-- caixa, com a intenção de cobrança `de`/`para` gravada, para o worker retomar do estado em que parou). Os
-- estados e a ação `excluir` da CIT-85 já estão nos CHECKs. Vocabulários: `src/caixas/vocabulario.js` (mudou
-- aqui, muda lá, numa nova migração).

-- `endereco` é dado pessoal (a anonimização da CIT-382 precisa incluí-lo). `encerrada_em`: `excluida` ou `falhou`.
CREATE TABLE caixa_adicional (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente_id uuid NOT NULL REFERENCES cliente (id),
  pedido_id uuid NOT NULL REFERENCES pedido (id),
  endereco text NOT NULL CHECK (endereco = lower(endereco) AND endereco ~ '^[^@[:space:]]{1,64}@[^@[:space:]]{1,253}$'),
  tamanho text NOT NULL CHECK (tamanho IN ('5gb', '25gb', '50gb')),
  estado text NOT NULL DEFAULT 'criando' CHECK (estado IN ('criando', 'ativa', 'excluindo', 'excluida', 'falhou')),
  criada_em timestamptz NOT NULL DEFAULT now(),
  encerrada_em timestamptz,
  CONSTRAINT caixa_adicional_encerrada_check CHECK ((estado IN ('excluida', 'falhou')) = (encerrada_em IS NOT NULL))
);

-- Um endereço vivo por vez (corrida: o 2º INSERT recebe 23505); `falhou` e `excluida` liberam o endereço.
CREATE UNIQUE INDEX caixa_adicional_endereco_vivo_idx ON caixa_adicional (endereco)
  WHERE estado IN ('criando', 'ativa', 'excluindo');
CREATE INDEX caixa_adicional_cliente_idx ON caixa_adicional (cliente_id, criada_em);

-- `de`/`para`: quantidade de contas pagas do `tipo` antes e depois (iguais: licença a nomear, sem cobrança).
-- `post_enviado_em`: gravado antes do POST na Skymail; daí em diante a caixa existente é desta operação.
-- `incerto_em`: último efeito incerto (30 s antes de nova chamada). `tentativas`: falhas seguidas no estado atual.
-- `baixa_em`: a equipe resolveu uma `cobranca_sem_caixa`; sem ela, o worker alerta todo dia (só o dono do banco grava).
-- `codigo`: motivo da falha (em aberto, o da última). `ip`: exigido pela auditoria do cliente; apagado ao fechar.
CREATE TABLE caixa_operacao (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente_id uuid NOT NULL REFERENCES cliente (id),
  pedido_id uuid NOT NULL REFERENCES pedido (id),
  assinatura_id uuid NOT NULL REFERENCES assinatura (id),
  caixa_id uuid NOT NULL REFERENCES caixa_adicional (id),
  acao text NOT NULL CHECK (acao IN ('criar', 'excluir')),
  estado text NOT NULL DEFAULT 'pendente' CHECK (estado IN (
    'pendente', 'cobrando', 'criando_caixa', 'desfazendo', 'excluindo', 'cobranca_pendente', 'concluida', 'falhou'
  )),
  tipo text NOT NULL CHECK (tipo IN ('5gb', '25gb', '50gb')),
  de integer NOT NULL CHECK (de BETWEEN 0 AND 500),
  para integer NOT NULL CHECK (para BETWEEN 0 AND 500),
  valor_esperado_centavos integer NOT NULL CHECK (valor_esperado_centavos > 0),
  post_enviado_em timestamptz,
  incerto_em timestamptz,
  tentativas integer NOT NULL DEFAULT 0 CHECK (tentativas >= 0),
  proxima_tentativa_em timestamptz NOT NULL DEFAULT now(),
  alertado_em timestamptz,
  codigo text CHECK (codigo ~ '^[a-z][a-z0-9_]{0,47}$'),
  autor_id uuid NOT NULL,
  ip inet,
  request_id text CHECK (char_length(request_id) BETWEEN 1 AND 128),
  criado_em timestamptz NOT NULL DEFAULT now(),
  concluida_em timestamptz,
  baixa_em timestamptz,
  CONSTRAINT caixa_operacao_concluida_check CHECK ((estado IN ('concluida', 'falhou')) = (concluida_em IS NOT NULL)),
  CONSTRAINT caixa_operacao_ip_check CHECK ((estado IN ('concluida', 'falhou')) = (ip IS NULL)),
  CONSTRAINT caixa_operacao_falha_check CHECK (estado <> 'falhou' OR codigo IS NOT NULL),
  CONSTRAINT caixa_operacao_baixa_check CHECK (
    baixa_em IS NULL OR (estado = 'falhou' AND codigo IS NOT DISTINCT FROM 'cobranca_sem_caixa')
  ),
  CONSTRAINT caixa_operacao_acao_estado_check CHECK (
    (acao = 'criar' AND estado NOT IN ('excluindo', 'cobranca_pendente'))
    OR (acao = 'excluir' AND estado NOT IN ('cobrando', 'criando_caixa', 'desfazendo'))
  ),
  CONSTRAINT caixa_operacao_sentido_check CHECK ((acao = 'criar' AND para >= de) OR (acao = 'excluir' AND para <= de))
);

-- Uma operação aberta por cliente (corrida: o 2º INSERT recebe 23505).
CREATE UNIQUE INDEX caixa_operacao_aberta_idx ON caixa_operacao (cliente_id)
  WHERE estado NOT IN ('concluida', 'falhou');
-- Laço do worker: abertas vencidas.
CREATE INDEX caixa_operacao_vencida_idx ON caixa_operacao (proxima_tentativa_em)
  WHERE estado NOT IN ('concluida', 'falhou');
-- Laço do worker: cobranças sem caixa à espera da equipe.
CREATE INDEX caixa_operacao_sem_caixa_idx ON caixa_operacao (concluida_em)
  WHERE estado = 'falhou' AND codigo = 'cobranca_sem_caixa' AND baixa_em IS NULL;
CREATE INDEX caixa_operacao_caixa_idx ON caixa_operacao (caixa_id, criado_em);

-- O REVOKE explícito ao papel anula um ALTER DEFAULT PRIVILEGES futuro. Nada de DELETE; a intenção (`de`, `para`,
-- valor, dono) nunca muda depois do INSERT.
DO $$
DECLARE
  papel text := current_database() || '_aplicacao';
BEGIN
  EXECUTE format('REVOKE ALL ON caixa_adicional, caixa_operacao FROM PUBLIC, %I', papel);
  EXECUTE format('GRANT SELECT ON caixa_adicional, caixa_operacao TO %I', papel);
  EXECUTE format('GRANT INSERT (cliente_id, pedido_id, endereco, tamanho) ON caixa_adicional TO %I', papel);
  EXECUTE format('GRANT UPDATE (estado, encerrada_em) ON caixa_adicional TO %I', papel);
  EXECUTE format(
    'GRANT INSERT (cliente_id, pedido_id, assinatura_id, caixa_id, acao, tipo, de, para, valor_esperado_centavos, '
    'autor_id, ip, request_id) ON caixa_operacao TO %I',
    papel
  );
  EXECUTE format(
    'GRANT UPDATE (estado, post_enviado_em, incerto_em, tentativas, proxima_tentativa_em, alertado_em, codigo, ip, '
    'concluida_em) ON caixa_operacao TO %I',
    papel
  );
END
$$;

-- Down Migration
-- Guarda: com linha em qualquer das duas tabelas, o down é recusado (perderia caixas pagas e cobranças em aberto). O
-- LOCK impede uma escrita entre a conferência e o DROP.
LOCK TABLE caixa_adicional, caixa_operacao IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM caixa_adicional) OR EXISTS (SELECT 1 FROM caixa_operacao) THEN
    RAISE EXCEPTION 'caixas adicionais com registros: down recusado' USING ERRCODE = 'P0001';
  END IF;
END
$$;

DROP TABLE caixa_operacao;
DROP TABLE caixa_adicional;
