-- ============================================================================
-- PASSO 2: MIGRAÇÃO DE IDEMPOTÊNCIA, SEGURANÇA E ESTOQUE TRANSACIONAL (v2)
-- TRAILER SUSHI JAPA
-- ============================================================================
-- REGRAS OBRIGATÓRIAS:
-- 1. Execute SOMENTE durante uma PAUSA NAS VENDAS após executar o Passo 1.
-- 2. NÃO executa DROP TABLE nem TRUNCATE.
-- 3. Preserva 100% dos registros e datas históricas originais (America/Sao_Paulo).
-- 4. Revoga PUBLIC e anon das RPCs críticas; exige Supabase Auth (authenticated)
--    e usa identidade confiável do JWT (auth.uid() / email), ignorando p_usuario.
-- 5. Bloqueia escrita direta via RLS nas tabelas transacionais (impedindo bypass
--    por abas antigas em cache ou clientes não autorizados).
-- 6. Utiliza pg_catalog.sha256 nativo do PostgreSQL (sem risco de schema do pgcrypto).
-- 7. Captura saldo de referência da migração sem inventar movimentações históricas.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. VALIDAÇÕES PRÉ-VOO (ESTRUTURA, CHAVES E DUPLICADOS EM estoque_dia)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_missing TEXT;
  v_dup_count INTEGER;
  v_has_unique BOOLEAN;
BEGIN
  -- Verifica se todas as tabelas base existem
  SELECT STRING_AGG(t, ', ') INTO v_missing
  FROM UNNEST(ARRAY['categorias', 'produtos', 'estoque_dia', 'pedidos', 'pedido_itens', 'vendas_diarias']) AS t
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = t
  );

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_MISSING_TABLES: Tabelas obrigatórias ausentes: %', v_missing;
  END IF;

  -- Verifica duplicados em estoque_dia (produto_id, data) — NUNCA apaga automaticamente
  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT produto_id, data
    FROM public.estoque_dia
    GROUP BY produto_id, data
    HAVING COUNT(*) > 1
  ) dups;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'DUPLICATE_STOCK_ROWS: Existem % pares (produto_id, data) duplicados em estoque_dia. Execute auditoria_somente_leitura.sql e resolva manualmente antes de migrar.', v_dup_count;
  END IF;

  -- Verifica se já existe restrição/índice UNIQUE em estoque_dia(produto_id, data)
  SELECT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'estoque_dia'
      AND i.indisunique = true
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
        FROM pg_attribute a
        WHERE a.attrelid = c.oid
          AND a.attnum = ANY(i.indkey)
      ) = ARRAY['data', 'produto_id']
  ) INTO v_has_unique;

  IF NOT v_has_unique THEN
    ALTER TABLE public.estoque_dia
      ADD CONSTRAINT estoque_dia_produto_id_data_unique UNIQUE (produto_id, data);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. EVOLUÇÃO SEGURA DAS TABELAS EXISTENTES PRESERVANDO DATAS HISTÓRICAS
-- ----------------------------------------------------------------------------

-- 1.1 Colunas de pedidos: criar SEM DEFAULT nas colunas que exigem backfill histórico!
ALTER TABLE public.pedidos
  ADD COLUMN IF NOT EXISTS data_operacional DATE,
  ADD COLUMN IF NOT EXISTS numero_pedido BIGINT,
  ADD COLUMN IF NOT EXISTS origem_estoque TEXT,
  ADD COLUMN IF NOT EXISTS baixa_estoque_confirmada BOOLEAN,
  ADD COLUMN IF NOT EXISTS client_order_id UUID,
  ADD COLUMN IF NOT EXISTS payload_hash TEXT,
  ADD COLUMN IF NOT EXISTS motivo_cancelamento TEXT,
  ADD COLUMN IF NOT EXISTS tipo_cancelamento TEXT,
  ADD COLUMN IF NOT EXISTS cancelado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelado_por TEXT,
  ADD COLUMN IF NOT EXISTS devolucao_financeira_pendente BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS devolucao_financeira_status TEXT NOT NULL DEFAULT 'nao_aplicavel',
  ADD COLUMN IF NOT EXISTS devolucao_financeira_obs TEXT,
  ADD COLUMN IF NOT EXISTS versao INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS criado_por TEXT,
  ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS atualizado_por TEXT;

-- Backfill seguro de data_operacional respeitando o tipo REAL de pedidos.data
-- e preservando qualquer data_operacional já preenchida anteriormente.
DO $$
DECLARE
  v_data_type TEXT;
  v_invalid_nulls INTEGER;
  v_mismatches INTEGER;
BEGIN
  SELECT data_type INTO v_data_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'pedidos'
    AND column_name = 'data';

  IF v_data_type = 'timestamp with time zone' THEN
    UPDATE public.pedidos
    SET data_operacional = DATE(data AT TIME ZONE 'America/Sao_Paulo')
    WHERE data_operacional IS NULL AND data IS NOT NULL;

    SELECT COUNT(*) INTO v_mismatches
    FROM public.pedidos
    WHERE data IS NOT NULL
      AND data_operacional IS DISTINCT FROM DATE(data AT TIME ZONE 'America/Sao_Paulo')
      AND origem_estoque IS NULL; -- registros legados recém-backfilled devem bater 100%

  ELSIF v_data_type = 'timestamp without time zone' THEN
    -- Caso raro: timestamp sem timezone; trata como UTC se gerado por NOW() ou converte diretamente
    UPDATE public.pedidos
    SET data_operacional = DATE((data AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')
    WHERE data_operacional IS NULL AND data IS NOT NULL;
    v_mismatches := 0;

  ELSIF v_data_type = 'date' THEN
    UPDATE public.pedidos
    SET data_operacional = data
    WHERE data_operacional IS NULL AND data IS NOT NULL;
    v_mismatches := 0;

  ELSE
    RAISE EXCEPTION 'UNSUPPORTED_DATA_TYPE: Tipo inesperado para pedidos.data: %', COALESCE(v_data_type, 'NULL');
  END IF;

  -- Fallback apenas se existir pedido sem timestamp data (usa created_at)
  UPDATE public.pedidos
  SET data_operacional = DATE(created_at AT TIME ZONE 'America/Sao_Paulo')
  WHERE data_operacional IS NULL AND created_at IS NOT NULL;

  SELECT COUNT(*) INTO v_invalid_nulls
  FROM public.pedidos
  WHERE data_operacional IS NULL;

  IF v_invalid_nulls > 0 THEN
    RAISE EXCEPTION 'BACKFILL_ERROR: % pedido(s) permaneceram com data_operacional NULL.', v_invalid_nulls;
  END IF;

  IF v_mismatches > 0 THEN
    RAISE EXCEPTION 'BACKFILL_MISMATCH: % pedido(s) apresentaram divergência de data_operacional após backfill.', v_mismatches;
  END IF;
END $$;

-- Somente DEPOIS do backfill histórico, define o DEFAULT para NOVOS pedidos!
ALTER TABLE public.pedidos
  ALTER COLUMN data_operacional SET DEFAULT (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE;

-- Classificação de pedidos legados vs novos (SOMENTE onde NULL, sem sobrescrever existentes)
UPDATE public.pedidos
SET origem_estoque = 'legado'
WHERE origem_estoque IS NULL;

UPDATE public.pedidos
SET baixa_estoque_confirmada = FALSE
WHERE baixa_estoque_confirmada IS NULL AND origem_estoque = 'legado';

UPDATE public.pedidos
SET baixa_estoque_confirmada = TRUE
WHERE baixa_estoque_confirmada IS NULL AND origem_estoque = 'rpc_transacional';

ALTER TABLE public.pedidos
  ALTER COLUMN origem_estoque SET DEFAULT 'rpc_transacional',
  ALTER COLUMN origem_estoque SET NOT NULL,
  ALTER COLUMN baixa_estoque_confirmada SET DEFAULT FALSE,
  ALTER COLUMN baixa_estoque_confirmada SET NOT NULL;

-- Numeração segura de pedidos (sem colisões com números existentes e em ordem cronológica)
DO $$
DECLARE
  v_max_num BIGINT;
  v_dup_num INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relkind = 'S' AND relname = 'pedidos_numero_pedido_seq') THEN
    CREATE SEQUENCE public.pedidos_numero_pedido_seq;
  END IF;

  -- Verifica se já existem números duplicados antes de preencher
  SELECT COUNT(*) INTO v_dup_num
  FROM (
    SELECT numero_pedido FROM public.pedidos
    WHERE numero_pedido IS NOT NULL
    GROUP BY numero_pedido HAVING COUNT(*) > 1
  ) d;

  IF v_dup_num > 0 THEN
    RAISE EXCEPTION 'DUPLICATE_ORDER_NUMBER: Encontrados % números de pedido duplicados em public.pedidos.', v_dup_num;
  END IF;

  SELECT COALESCE(MAX(numero_pedido), 0) INTO v_max_num FROM public.pedidos;

  -- Preenche apenas registros sem numero_pedido em ordem cronológica determinística
  WITH numerados AS (
    SELECT
      id,
      v_max_num + ROW_NUMBER() OVER (ORDER BY data ASC NULLS LAST, created_at ASC NULLS LAST, id ASC) AS novo_num
    FROM public.pedidos
    WHERE numero_pedido IS NULL
  )
  UPDATE public.pedidos p
  SET numero_pedido = n.novo_num
  FROM numerados n
  WHERE p.id = n.id;

  SELECT COALESCE(MAX(numero_pedido), 0) INTO v_max_num FROM public.pedidos;

  IF v_max_num > 0 THEN
    PERFORM setval('public.pedidos_numero_pedido_seq', v_max_num, true);
  ELSE
    PERFORM setval('public.pedidos_numero_pedido_seq', 1, false);
  END IF;
END $$;

ALTER TABLE public.pedidos
  ALTER COLUMN numero_pedido SET DEFAULT nextval('public.pedidos_numero_pedido_seq');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pedidos_numero_pedido_unique') THEN
    ALTER TABLE public.pedidos
      ADD CONSTRAINT pedidos_numero_pedido_unique UNIQUE (numero_pedido);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pedidos_client_order_id_unique') THEN
    ALTER TABLE public.pedidos
      ADD CONSTRAINT pedidos_client_order_id_unique UNIQUE (client_order_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pedidos_origem_estoque_check') THEN
    ALTER TABLE public.pedidos
      ADD CONSTRAINT pedidos_origem_estoque_check
      CHECK (origem_estoque IN ('legado', 'rpc_transacional'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pedidos_devolucao_financeira_status_check') THEN
    ALTER TABLE public.pedidos
      ADD CONSTRAINT pedidos_devolucao_financeira_status_check
      CHECK (devolucao_financeira_status IN ('nao_aplicavel', 'pendente', 'devolvido'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pedidos_tipo_cancelamento_check') THEN
    ALTER TABLE public.pedidos
      ADD CONSTRAINT pedidos_tipo_cancelamento_check
      CHECK (tipo_cancelamento IS NULL OR tipo_cancelamento IN ('devolucao_estoque', 'perda', 'misto', 'sem_baixa_legado'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_pedidos_data_operacional_status
  ON public.pedidos (data_operacional, status);

CREATE INDEX IF NOT EXISTS idx_pedidos_client_order_id
  ON public.pedidos (client_order_id)
  WHERE client_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pedido_itens_pedido_id
  ON public.pedido_itens (pedido_id);

-- 1.2 Tabela estoque_dia: controle de versão e proteção contra saldo negativo
ALTER TABLE public.estoque_dia
  ADD COLUMN IF NOT EXISTS versao INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

UPDATE public.estoque_dia
SET updated_at = COALESCE(created_at, NOW())
WHERE updated_at IS NULL;

ALTER TABLE public.estoque_dia
  ALTER COLUMN updated_at SET DEFAULT NOW();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'estoque_dia_quantidade_atual_nao_negativa') THEN
    ALTER TABLE public.estoque_dia
      ADD CONSTRAINT estoque_dia_quantidade_atual_nao_negativa
      CHECK (quantidade_atual >= 0) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'estoque_dia_quantidade_inicial_nao_negativa') THEN
    ALTER TABLE public.estoque_dia
      ADD CONSTRAINT estoque_dia_quantidade_inicial_nao_negativa
      CHECK (quantidade_inicial >= 0) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_estoque_dia_data_produto
  ON public.estoque_dia (data, produto_id);

-- 1.3 Tabela vendas_diarias: SEM atribuir horário fictício a caixas encerrados antigos!
ALTER TABLE public.vendas_diarias
  ADD COLUMN IF NOT EXISTS fechado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fechado_por TEXT;

-- Usa o created_at real original do registro de fechamento antigo (nunca NOW())
UPDATE public.vendas_diarias
SET fechado_em = created_at
WHERE fechado_em IS NULL AND created_at IS NOT NULL;

-- Somente DEPOIS do backfill configura DEFAULT NOW() para novos fechamentos
ALTER TABLE public.vendas_diarias
  ALTER COLUMN fechado_em SET DEFAULT NOW();

-- ----------------------------------------------------------------------------
-- 2. NOVAS TABELAS DE AUDITORIA, SALDO DE REFERÊNCIA E CONTROLE DE VERSÃO
-- ----------------------------------------------------------------------------

-- 2.1 Controle de versão e janela de manutenção (protege contra abas antigas em cache)
CREATE TABLE IF NOT EXISTS public.sistema_controle (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_versao INTEGER NOT NULL DEFAULT 2,
  min_frontend_versao TEXT NOT NULL DEFAULT '2.0.0',
  manutencao_ativa BOOLEAN NOT NULL DEFAULT FALSE,
  mensagem TEXT,
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.sistema_controle (id, schema_versao, min_frontend_versao, manutencao_ativa, mensagem)
VALUES (1, 2, '2.0.0', FALSE, 'Sistema atualizado com estoque transacional e idempotência.')
ON CONFLICT (id) DO UPDATE
SET schema_versao = EXCLUDED.schema_versao,
    min_frontend_versao = EXCLUDED.min_frontend_versao,
    atualizado_em = NOW();

-- 2.2 Saldo de referência capturado no momento da migração (SEM inventar movimentações!)
--     Garante conferência exata mesmo se a migração ocorrer no meio de um expediente.
CREATE TABLE IF NOT EXISTS public.estoque_saldos_referencia (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  produto_id UUID NOT NULL REFERENCES public.produtos(id) ON DELETE RESTRICT,
  data DATE NOT NULL,
  quantidade_inicial_original INTEGER NOT NULL,
  saldo_referencia_migracao INTEGER NOT NULL,
  vendas_pre_migracao INTEGER NOT NULL DEFAULT 0,
  capturado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (produto_id, data)
);

-- Captura o saldo real atual de todos os registros existentes em estoque_dia (idempotente)
INSERT INTO public.estoque_saldos_referencia (
  produto_id,
  data,
  quantidade_inicial_original,
  saldo_referencia_migracao,
  vendas_pre_migracao,
  capturado_em
)
SELECT
  ed.produto_id,
  ed.data,
  ed.quantidade_inicial,
  ed.quantidade_atual,
  COALESCE(vl.qtd_vendida, 0)::INTEGER,
  NOW()
FROM public.estoque_dia ed
LEFT JOIN (
  SELECT
    p.data_operacional AS data_op,
    pi.produto_id,
    SUM(pi.quantidade) AS qtd_vendida
  FROM public.pedidos p
  JOIN public.pedido_itens pi ON pi.pedido_id = p.id
  WHERE p.status = 'finalizado'
    AND p.origem_estoque = 'legado'
  GROUP BY p.data_operacional, pi.produto_id
) vl ON vl.data_op = ed.data AND vl.produto_id = ed.produto_id
ON CONFLICT (produto_id, data) DO NOTHING;

-- 2.3 Histórico imutável de movimentações de estoque
CREATE TABLE IF NOT EXISTS public.estoque_movimentacoes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_hora TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data_operacional DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE,
  produto_id UUID NOT NULL REFERENCES public.produtos(id) ON DELETE RESTRICT,
  produto_nome TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (
    tipo IN (
      'estoque_inicial',
      'entrada',
      'venda',
      'cancelamento',
      'devolucao',
      'edicao',
      'perda',
      'ajuste_manual'
    )
  ),
  saldo_anterior INTEGER NOT NULL,
  quantidade_movimentada INTEGER NOT NULL,
  saldo_posterior INTEGER NOT NULL,
  pedido_id UUID REFERENCES public.pedidos(id) ON DELETE RESTRICT,
  pedido_numero BIGINT,
  usuario_responsavel TEXT NOT NULL,
  motivo TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_estoque_mov_data_prod
  ON public.estoque_movimentacoes (data_operacional DESC, produto_id, data_hora DESC);

CREATE INDEX IF NOT EXISTS idx_estoque_mov_pedido
  ON public.estoque_movimentacoes (pedido_id)
  WHERE pedido_id IS NOT NULL;

-- 2.4 Log idempotente de operações de estoque (entradas, perdas, ajustes, estoque inicial, conferências)
CREATE TABLE IF NOT EXISTS public.estoque_operacoes_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL UNIQUE,
  produto_id UUID NOT NULL REFERENCES public.produtos(id) ON DELETE RESTRICT,
  data_operacional DATE NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('estoque_inicial', 'entrada', 'perda', 'ajuste_manual')),
  payload_hash TEXT NOT NULL,
  saldo_anterior INTEGER NOT NULL,
  quantidade_movimentada INTEGER NOT NULL,
  saldo_posterior INTEGER NOT NULL,
  versao_anterior INTEGER NOT NULL,
  versao_nova INTEGER NOT NULL,
  usuario_responsavel TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2.5 Log idempotente de edições de pedidos (com payload_hash para validar integridade)
CREATE TABLE IF NOT EXISTS public.pedido_edicoes_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  edit_request_id UUID NOT NULL UNIQUE,
  pedido_id UUID NOT NULL REFERENCES public.pedidos(id) ON DELETE RESTRICT,
  payload_hash TEXT,
  versao_anterior INTEGER NOT NULL,
  versao_nova INTEGER NOT NULL,
  total_anterior NUMERIC(10, 2) NOT NULL,
  total_novo NUMERIC(10, 2) NOT NULL,
  diferenca_financeira NUMERIC(10, 2) NOT NULL,
  motivo TEXT NOT NULL,
  usuario_responsavel TEXT NOT NULL,
  alteracoes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.pedido_edicoes_log
  ADD COLUMN IF NOT EXISTS payload_hash TEXT;

-- 2.6 Registro imutável de conferências físicas de estoque
CREATE TABLE IF NOT EXISTS public.estoque_conferencias (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID UNIQUE,
  data_hora TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data_operacional DATE NOT NULL DEFAULT (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE,
  produto_id UUID NOT NULL REFERENCES public.produtos(id) ON DELETE RESTRICT,
  produto_nome TEXT NOT NULL,
  estoque_calculado INTEGER NOT NULL,
  estoque_fisico INTEGER NOT NULL,
  divergencia INTEGER NOT NULL,
  ajuste_aplicado BOOLEAN NOT NULL DEFAULT FALSE,
  motivo TEXT,
  usuario_responsavel TEXT NOT NULL
);

ALTER TABLE public.estoque_conferencias
  ADD COLUMN IF NOT EXISTS operation_id UUID;

-- 2.7 Registro imutável de ajustes/estornos financeiros ocorridos após fechamento de caixa
--     (Preserva vendas_diarias intacto e audita qualquer alteração posterior!)
CREATE TABLE IF NOT EXISTS public.financeiro_ajustes_pos_fechamento (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_caixa_original DATE NOT NULL,
  data_registro TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pedido_id UUID NOT NULL REFERENCES public.pedidos(id) ON DELETE RESTRICT,
  pedido_numero BIGINT,
  tipo TEXT NOT NULL CHECK (tipo IN ('cancelamento_pos_fechamento', 'edicao_pos_fechamento')),
  valor_anterior NUMERIC(10, 2) NOT NULL,
  valor_novo NUMERIC(10, 2) NOT NULL,
  diferenca_financeira NUMERIC(10, 2) NOT NULL,
  forma_pagamento TEXT,
  motivo TEXT NOT NULL,
  usuario_responsavel TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fin_ajustes_data_caixa
  ON public.financeiro_ajustes_pos_fechamento (data_caixa_original DESC);

-- ----------------------------------------------------------------------------
-- 3. TRIGGERS DE IMUTABILIDADE, PROTEÇÃO CONTRA DELETE E REATIVAÇÃO INDEVIDA
-- ----------------------------------------------------------------------------

-- Desativar triggers legados (UTC, sem lock, causariam baixa duplicada)
DROP TRIGGER IF EXISTS trg_baixar_estoque ON public.pedido_itens;
DROP TRIGGER IF EXISTS trg_devolver_estoque ON public.pedidos;

-- Imutabilidade de tabelas de auditoria
CREATE OR REPLACE FUNCTION public.fn_bloquear_alteracao_auditoria()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_LEDGER: Registros de auditoria em % não podem ser alterados ou excluídos. Registre uma movimentação compensatória.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_bloquear_alteracao_movimentacoes ON public.estoque_movimentacoes;
CREATE TRIGGER trg_bloquear_alteracao_movimentacoes
  BEFORE UPDATE OR DELETE ON public.estoque_movimentacoes
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_alteracao_auditoria();

DROP TRIGGER IF EXISTS trg_bloquear_alteracao_operacoes_log ON public.estoque_operacoes_log;
CREATE TRIGGER trg_bloquear_alteracao_operacoes_log
  BEFORE UPDATE OR DELETE ON public.estoque_operacoes_log
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_alteracao_auditoria();

DROP TRIGGER IF EXISTS trg_bloquear_alteracao_saldos_ref ON public.estoque_saldos_referencia;
CREATE TRIGGER trg_bloquear_alteracao_saldos_ref
  BEFORE UPDATE OR DELETE ON public.estoque_saldos_referencia
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_alteracao_auditoria();

DROP TRIGGER IF EXISTS trg_bloquear_alteracao_fin_ajustes ON public.financeiro_ajustes_pos_fechamento;
CREATE TRIGGER trg_bloquear_alteracao_fin_ajustes
  BEFORE UPDATE OR DELETE ON public.financeiro_ajustes_pos_fechamento
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_alteracao_auditoria();

-- Bloqueio de exclusão física em pedidos
CREATE OR REPLACE FUNCTION public.fn_bloquear_delete_pedido()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'PHYSICAL_DELETE_FORBIDDEN: Não é permitido excluir pedidos fisicamente. Utilize o cancelamento transacional (rpc_cancelar_pedido_atomico).';
END;
$$;

DROP TRIGGER IF EXISTS trg_bloquear_delete_pedido ON public.pedidos;
CREATE TRIGGER trg_bloquear_delete_pedido
  BEFORE DELETE ON public.pedidos
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_delete_pedido();

-- Bloqueio de reativação indevida de pedido já cancelado
CREATE OR REPLACE FUNCTION public.fn_bloquear_reativacao_pedido_cancelado()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status = 'cancelado' AND NEW.status <> 'cancelado' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: Não é permitido reativar um pedido já cancelado.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bloquear_reativacao_pedido_cancelado ON public.pedidos;
CREATE TRIGGER trg_bloquear_reativacao_pedido_cancelado
  BEFORE UPDATE ON public.pedidos
  FOR EACH ROW EXECUTE FUNCTION public.fn_bloquear_reativacao_pedido_cancelado();

-- ----------------------------------------------------------------------------
-- 4. POLÍTICAS RLS RESTRITIVAS (REMOVE USING(true) E BLOQUEIA BYPASS DIRETO)
-- ----------------------------------------------------------------------------
-- O sistema utiliza Supabase Auth (Login.tsx + AuthContext.tsx + ProtectedRoute.tsx).
-- Usuários anônimos (anon) não possuem acesso a nenhuma tabela operacional.
-- Tabelas transacionais aceitam SELECT para authenticated, mas TODA escrita passa
-- obrigatoriamente pelas RPCs SECURITY DEFINER (impedindo inserções falsas no
-- histórico e impedindo que abas antigas em cache gravem pedidos sem baixa).

ALTER TABLE public.categorias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.produtos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.estoque_dia ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedido_itens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vendas_diarias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.estoque_movimentacoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.estoque_operacoes_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedido_edicoes_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.estoque_conferencias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.estoque_saldos_referencia ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.financeiro_ajustes_pos_fechamento ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sistema_controle ENABLE ROW LEVEL SECURITY;

-- Remove políticas permissivas antigas (USING true / WITH CHECK true)
DROP POLICY IF EXISTS "Allow all on categorias" ON public.categorias;
DROP POLICY IF EXISTS "Allow all on produtos" ON public.produtos;
DROP POLICY IF EXISTS "Allow all on estoque_dia" ON public.estoque_dia;
DROP POLICY IF EXISTS "Allow all on pedidos" ON public.pedidos;
DROP POLICY IF EXISTS "Allow all on pedido_itens" ON public.pedido_itens;
DROP POLICY IF EXISTS "Allow all on vendas_diarias" ON public.vendas_diarias;
DROP POLICY IF EXISTS "Select estoque_movimentacoes" ON public.estoque_movimentacoes;
DROP POLICY IF EXISTS "Insert estoque_movimentacoes" ON public.estoque_movimentacoes;
DROP POLICY IF EXISTS "Select pedido_edicoes_log" ON public.pedido_edicoes_log;
DROP POLICY IF EXISTS "Insert pedido_edicoes_log" ON public.pedido_edicoes_log;
DROP POLICY IF EXISTS "Select estoque_conferencias" ON public.estoque_conferencias;
DROP POLICY IF EXISTS "Insert estoque_conferencias" ON public.estoque_conferencias;

-- Remove versões anteriores das políticas restritas para idempotência
DROP POLICY IF EXISTS "Auth manage categorias" ON public.categorias;
DROP POLICY IF EXISTS "Auth manage produtos" ON public.produtos;
DROP POLICY IF EXISTS "Auth select estoque_dia" ON public.estoque_dia;
DROP POLICY IF EXISTS "Auth select pedidos" ON public.pedidos;
DROP POLICY IF EXISTS "Auth select pedido_itens" ON public.pedido_itens;
DROP POLICY IF EXISTS "Auth select vendas_diarias" ON public.vendas_diarias;
DROP POLICY IF EXISTS "Auth select estoque_movimentacoes" ON public.estoque_movimentacoes;
DROP POLICY IF EXISTS "Auth select estoque_operacoes_log" ON public.estoque_operacoes_log;
DROP POLICY IF EXISTS "Auth select pedido_edicoes_log" ON public.pedido_edicoes_log;
DROP POLICY IF EXISTS "Auth select estoque_conferencias" ON public.estoque_conferencias;
DROP POLICY IF EXISTS "Auth select estoque_saldos_referencia" ON public.estoque_saldos_referencia;
DROP POLICY IF EXISTS "Auth select financeiro_ajustes_pos_fechamento" ON public.financeiro_ajustes_pos_fechamento;
DROP POLICY IF EXISTS "Auth select sistema_controle" ON public.sistema_controle;

-- Catálogo (categorias e produtos): gerenciamento apenas por usuários autenticados
CREATE POLICY "Auth manage categorias" ON public.categorias
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

CREATE POLICY "Auth manage produtos" ON public.produtos
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

-- Tabelas transacionais e auditoria: SOMENTE LEITURA direta via RLS (escrita exclusiva pelas RPCs!)
CREATE POLICY "Auth select estoque_dia" ON public.estoque_dia
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select pedidos" ON public.pedidos
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select pedido_itens" ON public.pedido_itens
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select vendas_diarias" ON public.vendas_diarias
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select estoque_movimentacoes" ON public.estoque_movimentacoes
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select estoque_operacoes_log" ON public.estoque_operacoes_log
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select pedido_edicoes_log" ON public.pedido_edicoes_log
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select estoque_conferencias" ON public.estoque_conferencias
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select estoque_saldos_referencia" ON public.estoque_saldos_referencia
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select financeiro_ajustes_pos_fechamento" ON public.financeiro_ajustes_pos_fechamento
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

CREATE POLICY "Auth select sistema_controle" ON public.sistema_controle
  FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);

-- Revoga privilégios de escrita direta de anon em todas as tabelas
REVOKE ALL ON TABLE
  public.categorias,
  public.produtos,
  public.estoque_dia,
  public.pedidos,
  public.pedido_itens,
  public.vendas_diarias,
  public.estoque_movimentacoes,
  public.estoque_operacoes_log,
  public.pedido_edicoes_log,
  public.estoque_conferencias,
  public.estoque_saldos_referencia,
  public.financeiro_ajustes_pos_fechamento,
  public.sistema_controle
FROM anon;

-- ----------------------------------------------------------------------------
-- 5. FUNÇÕES AUXILIARES SEGURAS (AUTENTICAÇÃO, HASH SHA-256 NATIVO E FUSO)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fn_hoje_sao_paulo()
RETURNS DATE
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE;
END;
$$;

-- Hash SHA-256 usando pg_catalog.sha256 nativo do PostgreSQL (zero dependência de schema do pgcrypto)
CREATE OR REPLACE FUNCTION public.fn_sha256_hex(p_raw TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(p_raw, ''), 'UTF8')), 'hex');
$$;

-- Validação obrigatória de autenticação e derivação confiável do ator a partir do JWT
CREATE OR REPLACE FUNCTION public.fn_require_authenticated_actor()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID;
  v_role TEXT;
  v_email TEXT;
  v_manutencao BOOLEAN;
BEGIN
  v_uid := auth.uid();
  v_role := COALESCE(auth.role(), current_setting('request.jwt.claim.role', true), '');

  IF v_uid IS NULL OR v_role <> 'authenticated' THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Autenticação obrigatória para executar esta operação.';
  END IF;

  SELECT manutencao_ativa INTO v_manutencao
  FROM public.sistema_controle
  WHERE id = 1;

  IF COALESCE(v_manutencao, FALSE) THEN
    RAISE EXCEPTION 'MAINTENANCE_MODE: O sistema está em pausa para manutenção. Aguarde a liberação.';
  END IF;

  v_email := NULLIF(TRIM(COALESCE(auth.jwt() ->> 'email', '')), '');
  RETURN COALESCE(v_email, 'uid:' || v_uid::TEXT);
END;
$$;

-- Remove sobrecargas de rascunhos anteriores apenas de nossas funções RPC (sem tocar tabelas/dados)
DROP FUNCTION IF EXISTS public.fn_calcular_payload_hash_pedido(TEXT, TEXT, TEXT, JSONB);
DROP FUNCTION IF EXISTS public.rpc_cancelar_pedido_atomico(UUID, TEXT, TEXT, JSONB, BOOLEAN, TEXT);
DROP FUNCTION IF EXISTS public.rpc_editar_pedido_atomico(UUID, UUID, INTEGER, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.rpc_ajustar_estoque_atomico(UUID, TEXT, INTEGER, TEXT, TEXT, DATE, BOOLEAN, INTEGER);
DROP FUNCTION IF EXISTS public.rpc_conferencia_estoque(DATE);

-- Hash completo de criação de pedido (inclui data_operacional + todos os campos relevantes)
CREATE OR REPLACE FUNCTION public.fn_calcular_payload_hash_pedido(
  p_cliente_nome TEXT,
  p_forma_pagamento TEXT,
  p_observacao TEXT,
  p_data_operacional DATE,
  p_itens JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_itens_canonico TEXT;
  v_raw TEXT;
BEGIN
  SELECT COALESCE(
    STRING_AGG(
      (elem->>'produto_id') || ':' || ((elem->>'quantidade')::INTEGER)::TEXT,
      '|' ORDER BY (elem->>'produto_id')
    ),
    ''
  )
  INTO v_itens_canonico
  FROM jsonb_array_elements(COALESCE(p_itens, '[]'::jsonb)) AS elem;

  v_raw := 'CREATE_ORDER'
    || '||' || COALESCE(p_data_operacional::TEXT, '')
    || '||' || LOWER(TRIM(COALESCE(p_cliente_nome, '')))
    || '||' || LOWER(TRIM(COALESCE(p_forma_pagamento, '')))
    || '||' || LOWER(TRIM(COALESCE(p_observacao, '')))
    || '||' || v_itens_canonico;

  RETURN public.fn_sha256_hex(v_raw);
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. RPC 0: STATUS E VERSÃO DO SISTEMA (COMPATIBILIDADE FRONTEND x BANCO)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_status_sistema()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_ctrl public.sistema_controle%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR COALESCE(auth.role(), '') <> 'authenticated' THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Autenticação obrigatória.';
  END IF;

  SELECT * INTO v_ctrl FROM public.sistema_controle WHERE id = 1;

  RETURN jsonb_build_object(
    'schema_versao', COALESCE(v_ctrl.schema_versao, 2),
    'min_frontend_versao', COALESCE(v_ctrl.min_frontend_versao, '2.0.0'),
    'manutencao_ativa', COALESCE(v_ctrl.manutencao_ativa, FALSE),
    'mensagem', v_ctrl.mensagem,
    'hoje_sao_paulo', public.fn_hoje_sao_paulo()
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. RPC 1: CONSULTA DE PEDIDO POR CLIENT_ORDER_ID (VERIFICAÇÃO PÓS-QUEDA)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_consultar_pedido_por_client_id(
  p_client_order_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_pedido public.pedidos%ROWTYPE;
  v_itens JSONB;
BEGIN
  PERFORM public.fn_require_authenticated_actor();

  IF p_client_order_id IS NULL THEN
    RETURN jsonb_build_object('encontrado', false);
  END IF;

  SELECT * INTO v_pedido
  FROM public.pedidos
  WHERE client_order_id = p_client_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('encontrado', false);
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.produto_nome), '[]'::jsonb)
  INTO v_itens
  FROM public.pedido_itens pi
  WHERE pi.pedido_id = v_pedido.id;

  RETURN jsonb_build_object(
    'encontrado', true,
    'pedido', to_jsonb(v_pedido),
    'itens', v_itens
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. RPC 2: CRIAÇÃO ATÔMICA E IDEMPOTENTE DE PEDIDO + BAIXA DE ESTOQUE
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_criar_pedido_atomico(
  p_client_order_id UUID,
  p_cliente_nome TEXT,
  p_forma_pagamento TEXT,
  p_itens JSONB,
  p_usuario TEXT DEFAULT NULL, -- ignorado por segurança; usa identidade do JWT
  p_observacao TEXT DEFAULT NULL,
  p_data_operacional DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_data DATE := COALESCE(p_data_operacional, public.fn_hoje_sao_paulo());
  v_cliente TEXT := TRIM(COALESCE(p_cliente_nome, ''));
  v_forma TEXT := COALESCE(NULLIF(TRIM(p_forma_pagamento), ''), 'Dinheiro');
  v_obs TEXT := NULLIF(TRIM(COALESCE(p_observacao, '')), '');
  v_payload_hash TEXT;
  v_existente public.pedidos%ROWTYPE;
  v_itens_existentes JSONB;
  v_pedido public.pedidos%ROWTYPE;
  v_total NUMERIC(10, 2) := 0;
  v_rec RECORD;
  v_prod public.produtos%ROWTYPE;
  v_est public.estoque_dia%ROWTYPE;
  v_saldo_anterior INTEGER;
  v_saldo_posterior INTEGER;
  v_itens_agregados JSONB;
BEGIN
  v_actor := public.fn_require_authenticated_actor();
  -- Flag transacional para impedir baixa duplicada caso triggers legados sejam reativados em rollback
  PERFORM set_config('app.sushi_japa_rpc_active', 'true', true);

  IF p_client_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_CLIENT_ORDER_ID: UUID exclusivo do pedido é obrigatório.';
  END IF;

  IF v_cliente = '' THEN
    RAISE EXCEPTION 'INVALID_CLIENT_NAME: Nome do cliente é obrigatório.';
  END IF;

  IF p_itens IS NULL OR jsonb_typeof(p_itens) <> 'array' OR jsonb_array_length(p_itens) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS: O pedido deve conter ao menos um item.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_itens) AS elem
    WHERE (elem->>'produto_id') IS NULL
       OR (elem->>'quantidade') IS NULL
       OR (elem->>'quantidade') !~ '^[0-9]+$'
       OR (elem->>'quantidade')::INTEGER <= 0
  ) THEN
    RAISE EXCEPTION 'INVALID_ITEM_QUANTITY: Todos os itens devem possuir produto válido e quantidade inteira maior que zero.';
  END IF;

  SELECT jsonb_agg(
    jsonb_build_object(
      'produto_id', produto_id::TEXT,
      'quantidade', qtd_total
    )
    ORDER BY produto_id
  )
  INTO v_itens_agregados
  FROM (
    SELECT
      (elem->>'produto_id')::UUID AS produto_id,
      SUM((elem->>'quantidade')::INTEGER) AS qtd_total
    FROM jsonb_array_elements(p_itens) AS elem
    GROUP BY (elem->>'produto_id')::UUID
  ) t;

  v_payload_hash := public.fn_calcular_payload_hash_pedido(v_cliente, v_forma, v_obs, v_data, v_itens_agregados);

  PERFORM pg_advisory_xact_lock(hashtext('pedido:' || p_client_order_id::TEXT));

  SELECT * INTO v_existente
  FROM public.pedidos
  WHERE client_order_id = p_client_order_id;

  IF FOUND THEN
    IF v_existente.payload_hash IS NOT NULL AND v_existente.payload_hash <> v_payload_hash THEN
      RAISE EXCEPTION 'CONFLICT_IDEMPOTENCY: Identificador % já foi registrado com dados diferentes.', p_client_order_id;
    END IF;

    SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.produto_nome), '[]'::jsonb)
    INTO v_itens_existentes
    FROM public.pedido_itens pi
    WHERE pi.pedido_id = v_existente.id;

    RETURN jsonb_build_object(
      'status', 'already_exists',
      'idempotente', true,
      'pedido', to_jsonb(v_existente),
      'itens', v_itens_existentes
    );
  END IF;

  -- 1ª passagem: lock ordenado FOR UPDATE e validação integral de estoque
  FOR v_rec IN
    SELECT
      (elem->>'produto_id')::UUID AS produto_id,
      (elem->>'quantidade')::INTEGER AS quantidade
    FROM jsonb_array_elements(v_itens_agregados) AS elem
    ORDER BY (elem->>'produto_id')::UUID ASC
  LOOP
    SELECT * INTO v_prod
    FROM public.produtos
    WHERE id = v_rec.produto_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Produto % não encontrado.', v_rec.produto_id;
    END IF;

    SELECT * INTO v_est
    FROM public.estoque_dia
    WHERE produto_id = v_rec.produto_id
      AND data = v_data
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK: Produto "%" não possui estoque cadastrado para % (disponível: 0, solicitado: %).',
        v_prod.nome, to_char(v_data, 'DD/MM/YYYY'), v_rec.quantidade;
    END IF;

    IF v_est.quantidade_atual < v_rec.quantidade THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK: Estoque insuficiente para "%" (disponível: %, solicitado: %).',
        v_prod.nome, v_est.quantidade_atual, v_rec.quantidade;
    END IF;

    v_total := v_total + ROUND(v_prod.preco * v_rec.quantidade, 2);
  END LOOP;

  -- 2ª passagem: inserir pedido
  INSERT INTO public.pedidos (
    client_order_id,
    payload_hash,
    cliente_nome,
    total,
    status,
    data,
    data_operacional,
    origem_estoque,
    baixa_estoque_confirmada,
    forma_pagamento,
    observacao,
    versao,
    criado_por,
    atualizado_por,
    atualizado_em
  )
  VALUES (
    p_client_order_id,
    v_payload_hash,
    v_cliente,
    v_total,
    'finalizado',
    NOW(),
    v_data,
    'rpc_transacional',
    TRUE,
    v_forma,
    v_obs,
    1,
    v_actor,
    v_actor,
    NOW()
  )
  RETURNING * INTO v_pedido;

  -- 3ª passagem: inserir itens, baixar estoque e gravar ledger imutável
  FOR v_rec IN
    SELECT
      (elem->>'produto_id')::UUID AS produto_id,
      (elem->>'quantidade')::INTEGER AS quantidade
    FROM jsonb_array_elements(v_itens_agregados) AS elem
    ORDER BY (elem->>'produto_id')::UUID ASC
  LOOP
    SELECT * INTO v_prod FROM public.produtos WHERE id = v_rec.produto_id;
    SELECT * INTO v_est FROM public.estoque_dia
    WHERE produto_id = v_rec.produto_id AND data = v_data
    FOR UPDATE;

    v_saldo_anterior := v_est.quantidade_atual;
    v_saldo_posterior := v_saldo_anterior - v_rec.quantidade;

    INSERT INTO public.pedido_itens (
      pedido_id,
      produto_id,
      produto_nome,
      quantidade,
      preco_unitario,
      subtotal
    )
    VALUES (
      v_pedido.id,
      v_prod.id,
      v_prod.nome,
      v_rec.quantidade,
      v_prod.preco,
      ROUND(v_prod.preco * v_rec.quantidade, 2)
    );

    UPDATE public.estoque_dia
    SET quantidade_atual = v_saldo_posterior,
        versao = versao + 1,
        updated_at = NOW()
    WHERE id = v_est.id;

    INSERT INTO public.estoque_movimentacoes (
      data_operacional,
      produto_id,
      produto_nome,
      tipo,
      saldo_anterior,
      quantidade_movimentada,
      saldo_posterior,
      pedido_id,
      pedido_numero,
      usuario_responsavel,
      motivo,
      metadata
    )
    VALUES (
      v_data,
      v_prod.id,
      v_prod.nome,
      'venda',
      v_saldo_anterior,
      -v_rec.quantidade,
      v_saldo_posterior,
      v_pedido.id,
      v_pedido.numero_pedido,
      v_actor,
      'Venda confirmada - Cliente: ' || v_cliente,
      jsonb_build_object(
        'client_order_id', p_client_order_id,
        'forma_pagamento', v_forma,
        'preco_unitario', v_prod.preco
      )
    );
  END LOOP;

  SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.produto_nome), '[]'::jsonb)
  INTO v_itens_existentes
  FROM public.pedido_itens pi
  WHERE pi.pedido_id = v_pedido.id;

  RETURN jsonb_build_object(
    'status', 'created',
    'idempotente', false,
    'pedido', to_jsonb(v_pedido),
    'itens', v_itens_existentes
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. RPC 3: CANCELAMENTO ATÔMICO COM PROTEÇÃO DE PEDIDOS HISTÓRICOS,
--    CAIXA ENCERRADO, VALIDAÇÃO INTEGRAL DE PERDAS E DEVOLUÇÃO FINANCEIRA
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_cancelar_pedido_atomico(
  p_pedido_id UUID,
  p_motivo TEXT,
  p_usuario TEXT DEFAULT NULL, -- ignorado por segurança; usa identidade do JWT
  p_itens_perda JSONB DEFAULT '[]'::jsonb,
  p_pagamento_recebido BOOLEAN DEFAULT TRUE,
  p_devolucao_financeira_obs TEXT DEFAULT NULL,
  p_confirmacao_baixa_legado TEXT DEFAULT NULL, -- 'nao_devolver_sem_baixa' | 'confirmar_baixa_verificada'
  p_permitir_data_anterior BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_pedido public.pedidos%ROWTYPE;
  v_motivo TEXT := TRIM(COALESCE(p_motivo, ''));
  v_data_pedido DATE;
  v_hoje DATE := public.fn_hoje_sao_paulo();
  v_caixa_encerrado BOOLEAN := FALSE;
  v_tem_baixa_comprovada BOOLEAN := FALSE;
  v_pode_devolver_estoque BOOLEAN := FALSE;
  v_item RECORD;
  v_perda_qtd INTEGER;
  v_devolver_qtd INTEGER;
  v_est public.estoque_dia%ROWTYPE;
  v_saldo_anterior INTEGER;
  v_saldo_posterior INTEGER;
  v_total_devolvido INTEGER := 0;
  v_total_perdido INTEGER := 0;
  v_tipo_cancelamento TEXT;
  v_dev_fin_pendente BOOLEAN;
  v_dev_fin_status TEXT;
  v_invalid_loss_count INTEGER;
BEGIN
  v_actor := public.fn_require_authenticated_actor();
  PERFORM set_config('app.sushi_japa_rpc_active', 'true', true);

  IF p_pedido_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ORDER_ID: ID do pedido é obrigatório.';
  END IF;

  IF v_motivo = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: O motivo do cancelamento é obrigatório.';
  END IF;

  IF p_itens_perda IS NOT NULL AND jsonb_typeof(p_itens_perda) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_LOSS_PAYLOAD: p_itens_perda deve ser uma lista JSON válida.';
  END IF;

  -- Lock exclusivo no pedido
  SELECT * INTO v_pedido
  FROM public.pedidos
  WHERE id = p_pedido_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Pedido % não encontrado.', p_pedido_id;
  END IF;

  -- Idempotência: se já cancelado, não movimenta estoque novamente
  IF v_pedido.status = 'cancelado' THEN
    RETURN jsonb_build_object(
      'status', 'already_canceled',
      'idempotente', true,
      'pedido', to_jsonb(v_pedido),
      'total_devolvido', 0,
      'total_perdido', 0,
      'ajuste_pos_fechamento', false
    );
  END IF;

  IF v_pedido.status NOT IN ('aberto', 'finalizado') THEN
    RAISE EXCEPTION 'INVALID_ORDER_STATUS: Estado atual "%" não permite cancelamento.', v_pedido.status;
  END IF;

  -- Validação integral de TODOS os itens informados em p_itens_perda
  IF COALESCE(jsonb_array_length(COALESCE(p_itens_perda, '[]'::jsonb)), 0) > 0 THEN
    -- Verifica formato dos campos e quantidades não negativas inteiras
    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_itens_perda) AS elem
      WHERE (elem->>'produto_id') IS NULL
         OR (elem->>'quantidade_perda') IS NULL
         OR (elem->>'quantidade_perda') !~ '^[0-9]+$'
         OR (elem->>'quantidade_perda')::INTEGER < 0
    ) THEN
      RAISE EXCEPTION 'INVALID_LOSS_QUANTITY: Itens de perda devem informar produto_id válido e quantidade inteira >= 0.';
    END IF;

    -- Verifica se todos os produto_id informados como perda pertencem de fato a este pedido
    SELECT COUNT(*) INTO v_invalid_loss_count
    FROM jsonb_array_elements(p_itens_perda) AS elem
    WHERE NOT EXISTS (
      SELECT 1 FROM public.pedido_itens pi
      WHERE pi.pedido_id = v_pedido.id
        AND pi.produto_id = (elem->>'produto_id')::UUID
    );

    IF v_invalid_loss_count > 0 THEN
      RAISE EXCEPTION 'INVALID_LOSS_PRODUCT: Foram informados % produto(s) de perda que não pertencem a este pedido.', v_invalid_loss_count;
    END IF;
  END IF;

  v_data_pedido := COALESCE(
    v_pedido.data_operacional,
    DATE(v_pedido.data AT TIME ZONE 'America/Sao_Paulo')
  );

  SELECT EXISTS (
    SELECT 1 FROM public.vendas_diarias WHERE data = v_data_pedido
  ) INTO v_caixa_encerrado;

  -- Proteção para cancelamentos de dias anteriores ou de caixa já encerrado
  IF (v_data_pedido < v_hoje OR v_caixa_encerrado) AND NOT COALESCE(p_permitir_data_anterior, FALSE) THEN
    RAISE EXCEPTION 'PAST_OR_CLOSED_DAY_CONFIRMATION_REQUIRED: Este pedido pertence a % (%). Confirme explicitamente o cancelamento retroativo (o fechamento histórico será preservado e um estorno pós-fechamento será registrado).',
      to_char(v_data_pedido, 'DD/MM/YYYY'),
      CASE WHEN v_caixa_encerrado THEN 'caixa encerrado' ELSE 'data anterior' END;
  END IF;

  -- Diferenciação entre pedidos novos (com baixa comprovada) e pedidos legados (anteriores à migração)
  v_tem_baixa_comprovada := (
    v_pedido.origem_estoque = 'rpc_transacional'
    AND v_pedido.baixa_estoque_confirmada = TRUE
    AND EXISTS (
      SELECT 1 FROM public.estoque_movimentacoes em
      WHERE em.pedido_id = v_pedido.id AND em.tipo = 'venda'
    )
  );

  IF v_tem_baixa_comprovada THEN
    v_pode_devolver_estoque := TRUE;
  ELSE
    -- Pedido histórico/legado sem comprovação automática de baixa de estoque
    IF p_confirmacao_baixa_legado IS NULL THEN
      RAISE EXCEPTION 'LEGACY_STOCK_VERIFICATION_REQUIRED: Este pedido é anterior à migração e não possui comprovação de baixa de estoque no histórico. Verifique manualmente antes de cancelar e informe se deseja cancelar sem devolver estoque ou com baixa verificada.';
    ELSIF p_confirmacao_baixa_legado = 'nao_devolver_sem_baixa' THEN
      v_pode_devolver_estoque := FALSE;
    ELSIF p_confirmacao_baixa_legado = 'confirmar_baixa_verificada' THEN
      v_pode_devolver_estoque := TRUE;
    ELSE
      RAISE EXCEPTION 'INVALID_LEGACY_CONFIRMATION: Opção inválida para p_confirmacao_baixa_legado.';
    END IF;
  END IF;

  -- Processamento de devolução / perda apenas quando permitido e sem criar estoque artificial
  IF v_pode_devolver_estoque THEN
    FOR v_item IN
      SELECT
        pi.produto_id,
        MAX(pi.produto_nome) AS produto_nome,
        SUM(pi.quantidade)::INTEGER AS quantidade
      FROM public.pedido_itens pi
      WHERE pi.pedido_id = v_pedido.id
      GROUP BY pi.produto_id
      ORDER BY pi.produto_id ASC NULLS LAST
    LOOP
      IF v_item.produto_id IS NULL THEN
        CONTINUE;
      END IF;

      SELECT COALESCE(SUM((elem->>'quantidade_perda')::INTEGER), 0)
      INTO v_perda_qtd
      FROM jsonb_array_elements(COALESCE(p_itens_perda, '[]'::jsonb)) AS elem
      WHERE (elem->>'produto_id')::UUID = v_item.produto_id;

      IF v_perda_qtd < 0 OR v_perda_qtd > v_item.quantidade THEN
        RAISE EXCEPTION 'INVALID_LOSS_QUANTITY: Quantidade de perda (%) inválida para "%" (vendido: %).',
          v_perda_qtd, v_item.produto_nome, v_item.quantidade;
      END IF;

      v_devolver_qtd := v_item.quantidade - v_perda_qtd;

      SELECT * INTO v_est
      FROM public.estoque_dia
      WHERE produto_id = v_item.produto_id
        AND data = v_data_pedido
      FOR UPDATE;

      -- NUNCA cria linha artificial de estoque para pedidos legados ou dias anteriores sem estoque cadastrado
      IF NOT FOUND THEN
        IF v_tem_baixa_comprovada AND v_data_pedido = v_hoje THEN
          INSERT INTO public.estoque_dia (produto_id, data, quantidade_inicial, quantidade_atual, versao, updated_at)
          VALUES (v_item.produto_id, v_data_pedido, 0, 0, 1, NOW())
          RETURNING * INTO v_est;
        ELSE
          RAISE EXCEPTION 'LEGACY_STOCK_ROW_NOT_FOUND: Não existe registro de estoque para "%" em %. Não é permitido criar estoque artificialmente; cancele com a opção "nao_devolver_sem_baixa".',
            v_item.produto_nome, to_char(v_data_pedido, 'DD/MM/YYYY');
        END IF;
      END IF;

      v_saldo_anterior := v_est.quantidade_atual;

      IF v_devolver_qtd > 0 THEN
        v_saldo_posterior := v_saldo_anterior + v_devolver_qtd;

        UPDATE public.estoque_dia
        SET quantidade_atual = v_saldo_posterior,
            versao = versao + 1,
            updated_at = NOW()
        WHERE id = v_est.id;

        INSERT INTO public.estoque_movimentacoes (
          data_operacional,
          produto_id,
          produto_nome,
          tipo,
          saldo_anterior,
          quantidade_movimentada,
          saldo_posterior,
          pedido_id,
          pedido_numero,
          usuario_responsavel,
          motivo,
          metadata
        )
        VALUES (
          v_data_pedido,
          v_item.produto_id,
          v_item.produto_nome,
          'devolucao',
          v_saldo_anterior,
          v_devolver_qtd,
          v_saldo_posterior,
          v_pedido.id,
          v_pedido.numero_pedido,
          v_actor,
          'Cancelamento de pedido: ' || v_motivo,
          jsonb_build_object(
            'operacao', 'cancelamento',
            'origem_pedido', v_pedido.origem_estoque,
            'baixa_comprovada', v_tem_baixa_comprovada,
            'quantidade_pedido', v_item.quantidade,
            'quantidade_devolvida', v_devolver_qtd,
            'quantidade_perda', v_perda_qtd
          )
        );

        v_saldo_anterior := v_saldo_posterior;
        v_total_devolvido := v_total_devolvido + v_devolver_qtd;
      END IF;

      IF v_perda_qtd > 0 THEN
        INSERT INTO public.estoque_movimentacoes (
          data_operacional,
          produto_id,
          produto_nome,
          tipo,
          saldo_anterior,
          quantidade_movimentada,
          saldo_posterior,
          pedido_id,
          pedido_numero,
          usuario_responsavel,
          motivo,
          metadata
        )
        VALUES (
          v_data_pedido,
          v_item.produto_id,
          v_item.produto_nome,
          'perda',
          v_saldo_anterior,
          0,
          v_saldo_anterior,
          v_pedido.id,
          v_pedido.numero_pedido,
          v_actor,
          'Perda em cancelamento (alimento já preparado): ' || v_motivo,
          jsonb_build_object(
            'operacao', 'cancelamento_perda',
            'quantidade_perdida', v_perda_qtd,
            'nao_retornou_estoque', true
          )
        );

        v_total_perdido := v_total_perdido + v_perda_qtd;
      END IF;
    END LOOP;
  END IF;

  IF NOT v_pode_devolver_estoque THEN
    v_tipo_cancelamento := 'sem_baixa_legado';
  ELSIF v_total_perdido = 0 THEN
    v_tipo_cancelamento := 'devolucao_estoque';
  ELSIF v_total_devolvido = 0 THEN
    v_tipo_cancelamento := 'perda';
  ELSE
    v_tipo_cancelamento := 'misto';
  END IF;

  IF p_pagamento_recebido AND v_pedido.total > 0 THEN
    v_dev_fin_pendente := TRUE;
    v_dev_fin_status := 'pendente';
  ELSE
    v_dev_fin_pendente := FALSE;
    v_dev_fin_status := 'nao_aplicavel';
  END IF;

  UPDATE public.pedidos
  SET status = 'cancelado',
      motivo_cancelamento = v_motivo,
      tipo_cancelamento = v_tipo_cancelamento,
      cancelado_em = NOW(),
      cancelado_por = v_actor,
      devolucao_financeira_pendente = v_dev_fin_pendente,
      devolucao_financeira_status = v_dev_fin_status,
      devolucao_financeira_obs = COALESCE(
        NULLIF(TRIM(COALESCE(p_devolucao_financeira_obs, '')), ''),
        CASE
          WHEN v_dev_fin_pendente THEN
            'Devolução manual pendente ao cliente (' || COALESCE(v_pedido.forma_pagamento, 'Não informado') || ' - R$ ' || to_char(v_pedido.total, 'FM999999990.00') || '). Não há estorno automático.'
          ELSE NULL
        END
      ),
      versao = versao + 1,
      atualizado_em = NOW(),
      atualizado_por = v_actor
  WHERE id = v_pedido.id
  RETURNING * INTO v_pedido;

  -- Se o caixa do dia já estava encerrado, preserva vendas_diarias intacto e registra ajuste pós-fechamento
  IF v_caixa_encerrado THEN
    INSERT INTO public.financeiro_ajustes_pos_fechamento (
      data_caixa_original,
      pedido_id,
      pedido_numero,
      tipo,
      valor_anterior,
      valor_novo,
      diferenca_financeira,
      forma_pagamento,
      motivo,
      usuario_responsavel
    )
    VALUES (
      v_data_pedido,
      v_pedido.id,
      v_pedido.numero_pedido,
      'cancelamento_pos_fechamento',
      v_pedido.total,
      0,
      -v_pedido.total,
      v_pedido.forma_pagamento,
      v_motivo,
      v_actor
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'canceled',
    'idempotente', false,
    'pedido', to_jsonb(v_pedido),
    'total_devolvido', v_total_devolvido,
    'total_perdido', v_total_perdido,
    'ajuste_pos_fechamento', v_caixa_encerrado
  );
END;
$$;

-- Marcar devolução financeira manual
CREATE OR REPLACE FUNCTION public.rpc_marcar_devolucao_financeira(
  p_pedido_id UUID,
  p_status TEXT,
  p_obs TEXT DEFAULT NULL,
  p_usuario TEXT DEFAULT NULL -- ignorado por segurança; usa JWT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_pedido public.pedidos%ROWTYPE;
BEGIN
  v_actor := public.fn_require_authenticated_actor();

  IF p_status NOT IN ('pendente', 'devolvido', 'nao_aplicavel') THEN
    RAISE EXCEPTION 'INVALID_REFUND_STATUS: Status de devolução inválido.';
  END IF;

  SELECT * INTO v_pedido FROM public.pedidos WHERE id = p_pedido_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Pedido não encontrado.';
  END IF;

  IF v_pedido.status <> 'cancelado' THEN
    RAISE EXCEPTION 'INVALID_ORDER_STATUS: Apenas pedidos cancelados possuem controle de devolução financeira.';
  END IF;

  UPDATE public.pedidos
  SET devolucao_financeira_status = p_status,
      devolucao_financeira_pendente = (p_status = 'pendente'),
      devolucao_financeira_obs = COALESCE(NULLIF(TRIM(COALESCE(p_obs, '')), ''), devolucao_financeira_obs),
      atualizado_em = NOW(),
      atualizado_por = v_actor
  WHERE id = p_pedido_id
  RETURNING * INTO v_pedido;

  RETURN jsonb_build_object('status', 'updated', 'pedido', to_jsonb(v_pedido));
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. RPC 4: EDIÇÃO ATÔMICA DE PEDIDO (APENAS DELTA + VALIDAÇÃO ESTRITA DE
--     VERSÃO + HASH DE IDEMPOTÊNCIA + PROTEÇÃO DE CAIXA ENCERRADO)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_editar_pedido_atomico(
  p_pedido_id UUID,
  p_edit_request_id UUID,
  p_versao_esperada INTEGER,
  p_cliente_nome TEXT,
  p_forma_pagamento TEXT,
  p_itens JSONB,
  p_motivo TEXT,
  p_usuario TEXT DEFAULT NULL, -- ignorado por segurança; usa JWT
  p_observacao TEXT DEFAULT NULL,
  p_permitir_data_anterior BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_pedido public.pedidos%ROWTYPE;
  v_log_existente public.pedido_edicoes_log%ROWTYPE;
  v_motivo TEXT := TRIM(COALESCE(p_motivo, ''));
  v_cliente TEXT := TRIM(COALESCE(p_cliente_nome, ''));
  v_forma TEXT := COALESCE(NULLIF(TRIM(p_forma_pagamento), ''), 'Dinheiro');
  v_obs TEXT;
  v_data_pedido DATE;
  v_hoje DATE := public.fn_hoje_sao_paulo();
  v_caixa_encerrado BOOLEAN := FALSE;
  v_rec RECORD;
  v_prod public.produtos%ROWTYPE;
  v_est public.estoque_dia%ROWTYPE;
  v_saldo_anterior INTEGER;
  v_saldo_posterior INTEGER;
  v_total_anterior NUMERIC(10, 2);
  v_total_novo NUMERIC(10, 2) := 0;
  v_itens_atuais JSONB;
  v_alteracoes JSONB := '[]'::jsonb;
  v_precos_antigos JSONB := '{}'::jsonb;
  v_preco_unit NUMERIC(10, 2);
  v_sub NUMERIC(10, 2);
  v_itens_agregados JSONB;
  v_edit_payload_hash TEXT;
BEGIN
  v_actor := public.fn_require_authenticated_actor();
  PERFORM set_config('app.sushi_japa_rpc_active', 'true', true);

  IF p_pedido_id IS NULL OR p_edit_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_EDIT_REQUEST: ID do pedido e UUID da edição são obrigatórios.';
  END IF;

  IF p_versao_esperada IS NULL THEN
    RAISE EXCEPTION 'VERSION_REQUIRED: A versão esperada do pedido é obrigatória para evitar edições simultâneas conflitantes.';
  END IF;

  IF v_cliente = '' THEN
    RAISE EXCEPTION 'INVALID_CLIENT_NAME: Nome do cliente é obrigatório.';
  END IF;

  IF v_motivo = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: Motivo da edição é obrigatório.';
  END IF;

  IF p_itens IS NULL OR jsonb_typeof(p_itens) <> 'array' OR jsonb_array_length(p_itens) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS: Um pedido editado deve conter ao menos um item (para remover todos, cancele o pedido).';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_itens) AS elem
    WHERE (elem->>'produto_id') IS NULL
       OR (elem->>'quantidade') IS NULL
       OR (elem->>'quantidade') !~ '^[0-9]+$'
       OR (elem->>'quantidade')::INTEGER <= 0
  ) THEN
    RAISE EXCEPTION 'INVALID_ITEM_QUANTITY: Quantidade dos itens deve ser inteira e maior que zero.';
  END IF;

  SELECT jsonb_agg(
    jsonb_build_object('produto_id', produto_id::TEXT, 'quantidade', qtd_total)
    ORDER BY produto_id
  )
  INTO v_itens_agregados
  FROM (
    SELECT (elem->>'produto_id')::UUID AS produto_id, SUM((elem->>'quantidade')::INTEGER) AS qtd_total
    FROM jsonb_array_elements(p_itens) AS elem
    GROUP BY (elem->>'produto_id')::UUID
  ) t;

  v_edit_payload_hash := public.fn_sha256_hex(
    'EDIT_ORDER'
    || '||' || p_pedido_id::TEXT
    || '||' || LOWER(v_cliente)
    || '||' || LOWER(v_forma)
    || '||' || LOWER(TRIM(COALESCE(p_observacao, '')))
    || '||' || LOWER(v_motivo)
    || '||' || COALESCE(v_itens_agregados::TEXT, '[]')
  );

  -- Lock idempotente por edit_request_id
  PERFORM pg_advisory_xact_lock(hashtext('edit:' || p_edit_request_id::TEXT));

  SELECT * INTO v_log_existente
  FROM public.pedido_edicoes_log
  WHERE edit_request_id = p_edit_request_id;

  IF FOUND THEN
    IF v_log_existente.pedido_id <> p_pedido_id
       OR (v_log_existente.payload_hash IS NOT NULL AND v_log_existente.payload_hash <> v_edit_payload_hash) THEN
      RAISE EXCEPTION 'CONFLICT_IDEMPOTENCY: Identificador de edição % já foi utilizado para outro pedido ou com dados diferentes.', p_edit_request_id;
    END IF;

    SELECT * INTO v_pedido FROM public.pedidos WHERE id = p_pedido_id;
    SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.produto_nome), '[]'::jsonb)
    INTO v_itens_atuais
    FROM public.pedido_itens pi
    WHERE pi.pedido_id = p_pedido_id;

    RETURN jsonb_build_object(
      'status', 'already_applied',
      'idempotente', true,
      'pedido', to_jsonb(v_pedido),
      'itens', v_itens_atuais,
      'diferenca_financeira', v_log_existente.diferenca_financeira
    );
  END IF;

  -- Lock exclusivo no pedido e validação obrigatória de versão
  SELECT * INTO v_pedido
  FROM public.pedidos
  WHERE id = p_pedido_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Pedido não encontrado.';
  END IF;

  IF v_pedido.status NOT IN ('aberto', 'finalizado') THEN
    RAISE EXCEPTION 'CANNOT_EDIT_CANCELED: Não é possível editar um pedido com status "%".', v_pedido.status;
  END IF;

  IF v_pedido.versao <> p_versao_esperada THEN
    RAISE EXCEPTION 'CONFLICT_VERSION: Este pedido foi alterado por outro usuário/dispositivo (versão atual: %, esperada: %). Recarregue a lista antes de editar.',
      v_pedido.versao, p_versao_esperada;
  END IF;

  v_total_anterior := v_pedido.total;
  v_obs := COALESCE(NULLIF(TRIM(COALESCE(p_observacao, '')), ''), v_pedido.observacao);
  v_data_pedido := COALESCE(
    v_pedido.data_operacional,
    DATE(v_pedido.data AT TIME ZONE 'America/Sao_Paulo')
  );

  SELECT EXISTS (
    SELECT 1 FROM public.vendas_diarias WHERE data = v_data_pedido
  ) INTO v_caixa_encerrado;

  IF (v_data_pedido < v_hoje OR v_caixa_encerrado) AND NOT COALESCE(p_permitir_data_anterior, FALSE) THEN
    RAISE EXCEPTION 'PAST_OR_CLOSED_DAY_CONFIRMATION_REQUIRED: Este pedido pertence a % (%). Confirme explicitamente a edição retroativa.',
      to_char(v_data_pedido, 'DD/MM/YYYY'),
      CASE WHEN v_caixa_encerrado THEN 'caixa encerrado' ELSE 'data anterior' END;
  END IF;

  -- Preserva preços unitários originais dos itens existentes
  SELECT COALESCE(jsonb_object_agg(produto_id::TEXT, preco_unitario), '{}'::jsonb)
  INTO v_precos_antigos
  FROM (
    SELECT produto_id, MAX(preco_unitario) AS preco_unitario
    FROM public.pedido_itens
    WHERE pedido_id = p_pedido_id AND produto_id IS NOT NULL
    GROUP BY produto_id
  ) t_precos;

  -- Calcula DELTA exato por produto (nova_qtd - antiga_qtd), ordenado por produto_id ASC
  FOR v_rec IN
    WITH antigos AS (
      SELECT produto_id, SUM(quantidade)::INTEGER AS qtd_antiga
      FROM public.pedido_itens
      WHERE pedido_id = p_pedido_id
      GROUP BY produto_id
    ),
    novos AS (
      SELECT (elem->>'produto_id')::UUID AS produto_id, (elem->>'quantidade')::INTEGER AS qtd_nova
      FROM jsonb_array_elements(v_itens_agregados) AS elem
    )
    SELECT
      COALESCE(n.produto_id, a.produto_id) AS produto_id,
      COALESCE(a.qtd_antiga, 0) AS qtd_antiga,
      COALESCE(n.qtd_nova, 0) AS qtd_nova,
      (COALESCE(n.qtd_nova, 0) - COALESCE(a.qtd_antiga, 0)) AS delta
    FROM antigos a
    FULL OUTER JOIN novos n ON n.produto_id = a.produto_id
    ORDER BY COALESCE(n.produto_id, a.produto_id) ASC
  LOOP
    SELECT * INTO v_prod FROM public.produtos WHERE id = v_rec.produto_id;
    IF NOT FOUND AND v_rec.qtd_nova > 0 THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Produto % não encontrado.', v_rec.produto_id;
    END IF;

    IF v_rec.delta <> 0 THEN
      SELECT * INTO v_est
      FROM public.estoque_dia
      WHERE produto_id = v_rec.produto_id AND data = v_data_pedido
      FOR UPDATE;

      IF NOT FOUND THEN
        IF v_rec.delta > 0 THEN
          RAISE EXCEPTION 'INSUFFICIENT_STOCK: Produto "%" não possui estoque em % (disponível: 0, adicional solicitado: %).',
            v_prod.nome, to_char(v_data_pedido, 'DD/MM/YYYY'), v_rec.delta;
        ELSE
          RAISE EXCEPTION 'LEGACY_STOCK_ROW_NOT_FOUND: Não existe registro de estoque para "%" em %. Não é permitido criar estoque artificialmente ao editar pedido histórico.',
            v_prod.nome, to_char(v_data_pedido, 'DD/MM/YYYY');
        END IF;
      END IF;

      v_saldo_anterior := v_est.quantidade_atual;

      IF v_rec.delta > 0 AND v_saldo_anterior < v_rec.delta THEN
        RAISE EXCEPTION 'INSUFFICIENT_STOCK: Estoque insuficiente para aumentar "%" (disponível: %, adicional necessário: %).',
          v_prod.nome, v_saldo_anterior, v_rec.delta;
      END IF;

      v_saldo_posterior := v_saldo_anterior - v_rec.delta;

      UPDATE public.estoque_dia
      SET quantidade_atual = v_saldo_posterior,
          versao = versao + 1,
          updated_at = NOW()
      WHERE id = v_est.id;

      INSERT INTO public.estoque_movimentacoes (
        data_operacional,
        produto_id,
        produto_nome,
        tipo,
        saldo_anterior,
        quantidade_movimentada,
        saldo_posterior,
        pedido_id,
        pedido_numero,
        usuario_responsavel,
        motivo,
        metadata
      )
      VALUES (
        v_data_pedido,
        v_rec.produto_id,
        COALESCE(v_prod.nome, 'Produto removido'),
        'edicao',
        v_saldo_anterior,
        -v_rec.delta,
        v_saldo_posterior,
        v_pedido.id,
        v_pedido.numero_pedido,
        v_actor,
        'Edição de pedido (' || v_rec.qtd_antiga || ' -> ' || v_rec.qtd_nova || '): ' || v_motivo,
        jsonb_build_object(
          'edit_request_id', p_edit_request_id,
          'qtd_antiga', v_rec.qtd_antiga,
          'qtd_nova', v_rec.qtd_nova,
          'delta_pedido', v_rec.delta
        )
      );

      v_alteracoes := v_alteracoes || jsonb_build_object(
        'produto_id', v_rec.produto_id,
        'produto_nome', COALESCE(v_prod.nome, 'Produto'),
        'qtd_antiga', v_rec.qtd_antiga,
        'qtd_nova', v_rec.qtd_nova,
        'delta_estoque', -v_rec.delta
      );
    END IF;
  END LOOP;

  DELETE FROM public.pedido_itens WHERE pedido_id = p_pedido_id;

  FOR v_rec IN
    SELECT (elem->>'produto_id')::UUID AS produto_id, (elem->>'quantidade')::INTEGER AS quantidade
    FROM jsonb_array_elements(v_itens_agregados) AS elem
    ORDER BY (elem->>'produto_id')::UUID ASC
  LOOP
    SELECT * INTO v_prod FROM public.produtos WHERE id = v_rec.produto_id;
    v_preco_unit := COALESCE((v_precos_antigos->>(v_rec.produto_id::TEXT))::NUMERIC, v_prod.preco);
    v_sub := ROUND(v_preco_unit * v_rec.quantidade, 2);
    v_total_novo := v_total_novo + v_sub;

    INSERT INTO public.pedido_itens (
      pedido_id, produto_id, produto_nome, quantidade, preco_unitario, subtotal
    )
    VALUES (
      p_pedido_id, v_prod.id, v_prod.nome, v_rec.quantidade, v_preco_unit, v_sub
    );
  END LOOP;

  UPDATE public.pedidos
  SET cliente_nome = v_cliente,
      forma_pagamento = v_forma,
      observacao = v_obs,
      total = v_total_novo,
      versao = versao + 1,
      atualizado_em = NOW(),
      atualizado_por = v_actor
  WHERE id = p_pedido_id
  RETURNING * INTO v_pedido;

  INSERT INTO public.pedido_edicoes_log (
    edit_request_id,
    pedido_id,
    payload_hash,
    versao_anterior,
    versao_nova,
    total_anterior,
    total_novo,
    diferenca_financeira,
    motivo,
    usuario_responsavel,
    alteracoes
  )
  VALUES (
    p_edit_request_id,
    v_pedido.id,
    v_edit_payload_hash,
    v_pedido.versao - 1,
    v_pedido.versao,
    v_total_anterior,
    v_total_novo,
    ROUND(v_total_novo - v_total_anterior, 2),
    v_motivo,
    v_actor,
    v_alteracoes
  );

  IF v_caixa_encerrado AND ROUND(v_total_novo - v_total_anterior, 2) <> 0 THEN
    INSERT INTO public.financeiro_ajustes_pos_fechamento (
      data_caixa_original,
      pedido_id,
      pedido_numero,
      tipo,
      valor_anterior,
      valor_novo,
      diferenca_financeira,
      forma_pagamento,
      motivo,
      usuario_responsavel
    )
    VALUES (
      v_data_pedido,
      v_pedido.id,
      v_pedido.numero_pedido,
      'edicao_pos_fechamento',
      v_total_anterior,
      v_total_novo,
      ROUND(v_total_novo - v_total_anterior, 2),
      v_forma,
      v_motivo,
      v_actor
    );
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.produto_nome), '[]'::jsonb)
  INTO v_itens_atuais
  FROM public.pedido_itens pi
  WHERE pi.pedido_id = v_pedido.id;

  RETURN jsonb_build_object(
    'status', 'updated',
    'idempotente', false,
    'pedido', to_jsonb(v_pedido),
    'itens', v_itens_atuais,
    'total_anterior', v_total_anterior,
    'total_novo', v_total_novo,
    'diferenca_financeira', ROUND(v_total_novo - v_total_anterior, 2),
    'ajuste_pos_fechamento', v_caixa_encerrado
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. RPC 5: AJUSTE / ENTRADA / PERDA / ESTOQUE INICIAL / CONFERÊNCIA
--     COM IDEMPOTÊNCIA (operation_id) E CONTROLE DE VERSÃO OBRIGATÓRIO
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_ajustar_estoque_atomico(
  p_operation_id UUID,
  p_produto_id UUID,
  p_tipo TEXT,
  p_quantidade INTEGER,
  p_motivo TEXT,
  p_usuario TEXT DEFAULT NULL, -- ignorado por segurança; usa JWT
  p_data DATE DEFAULT NULL,
  p_versao_esperada INTEGER DEFAULT NULL,
  p_registrar_conferencia BOOLEAN DEFAULT FALSE,
  p_estoque_calculado_conferencia INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_data DATE := COALESCE(p_data, public.fn_hoje_sao_paulo());
  v_motivo TEXT := TRIM(COALESCE(p_motivo, ''));
  v_prod public.produtos%ROWTYPE;
  v_est public.estoque_dia%ROWTYPE;
  v_op_existente public.estoque_operacoes_log%ROWTYPE;
  v_payload_hash TEXT;
  v_saldo_anterior INTEGER;
  v_saldo_posterior INTEGER;
  v_delta INTEGER;
  v_qtd_inicial INTEGER;
  v_versao_anterior INTEGER;
  v_linha_existia BOOLEAN := FALSE;
BEGIN
  v_actor := public.fn_require_authenticated_actor();
  PERFORM set_config('app.sushi_japa_rpc_active', 'true', true);

  IF p_operation_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_OPERATION_ID: UUID exclusivo da operação de estoque é obrigatório.';
  END IF;

  IF p_produto_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_PRODUCT: Produto é obrigatório.';
  END IF;

  IF p_tipo NOT IN ('estoque_inicial', 'entrada', 'perda', 'ajuste_manual') THEN
    RAISE EXCEPTION 'INVALID_MOVEMENT_TYPE: Tipo de movimentação inválido: %', p_tipo;
  END IF;

  IF v_motivo = '' THEN
    RAISE EXCEPTION 'REASON_REQUIRED: Justificativa / motivo é obrigatório.';
  END IF;

  v_payload_hash := public.fn_sha256_hex(
    'STOCK_OP'
    || '||' || p_produto_id::TEXT
    || '||' || v_data::TEXT
    || '||' || p_tipo
    || '||' || COALESCE(p_quantidade::TEXT, '')
    || '||' || LOWER(v_motivo)
    || '||' || COALESCE(p_registrar_conferencia::TEXT, 'false')
    || '||' || COALESCE(p_estoque_calculado_conferencia::TEXT, '')
  );

  -- Serialização e idempotência por operation_id
  PERFORM pg_advisory_xact_lock(hashtext('estoque_op:' || p_operation_id::TEXT));

  SELECT * INTO v_op_existente
  FROM public.estoque_operacoes_log
  WHERE operation_id = p_operation_id;

  IF FOUND THEN
    IF v_op_existente.payload_hash <> v_payload_hash THEN
      RAISE EXCEPTION 'CONFLICT_IDEMPOTENCY: Identificador de operação % já foi utilizado com dados diferentes.', p_operation_id;
    END IF;

    SELECT * INTO v_est
    FROM public.estoque_dia
    WHERE produto_id = p_produto_id AND data = v_data;

    RETURN jsonb_build_object(
      'status', 'already_applied',
      'idempotente', true,
      'estoque', to_jsonb(v_est),
      'saldo_anterior', v_op_existente.saldo_anterior,
      'quantidade_movimentada', v_op_existente.quantidade_movimentada,
      'saldo_posterior', v_op_existente.saldo_posterior
    );
  END IF;

  SELECT * INTO v_prod FROM public.produtos WHERE id = p_produto_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Produto não encontrado.';
  END IF;

  -- Verifica se linha já existe e faz lock exclusivo
  SELECT * INTO v_est
  FROM public.estoque_dia
  WHERE produto_id = p_produto_id AND data = v_data
  FOR UPDATE;

  IF FOUND THEN
    v_linha_existia := TRUE;
  ELSE
    INSERT INTO public.estoque_dia (produto_id, data, quantidade_inicial, quantidade_atual, versao, updated_at)
    VALUES (p_produto_id, v_data, 0, 0, 1, NOW())
    ON CONFLICT (produto_id, data) DO NOTHING;

    SELECT * INTO v_est
    FROM public.estoque_dia
    WHERE produto_id = p_produto_id AND data = v_data
    FOR UPDATE;
  END IF;

  -- Controle de versão OBRIGATÓRIO para ajustes absolutos e conferências físicas
  -- (impede sobrescrever vendas ocorridas após a leitura do saldo)
  IF p_tipo = 'ajuste_manual' OR p_registrar_conferencia THEN
    IF p_versao_esperada IS NULL THEN
      RAISE EXCEPTION 'STOCK_VERSION_REQUIRED: Controle de versão obrigatório para ajuste absoluto/conferência de estoque.';
    END IF;
    IF v_est.versao <> p_versao_esperada THEN
      RAISE EXCEPTION 'CONFLICT_STOCK_VERSION: O estoque de "%" foi alterado por outra venda ou movimentação (versão atual: %, esperada: %). Recarregue o saldo antes de ajustar.',
        v_prod.nome, v_est.versao, p_versao_esperada;
    END IF;
  ELSIF p_tipo = 'estoque_inicial' AND v_linha_existia AND p_versao_esperada IS NOT NULL THEN
    IF v_est.versao <> p_versao_esperada THEN
      RAISE EXCEPTION 'CONFLICT_STOCK_VERSION: O estoque de "%" foi alterado por outra operação (versão atual: %, esperada: %). Recarregue antes de salvar.',
        v_prod.nome, v_est.versao, p_versao_esperada;
    END IF;
  END IF;

  v_saldo_anterior := v_est.quantidade_atual;
  v_qtd_inicial := v_est.quantidade_inicial;
  v_versao_anterior := v_est.versao;

  IF p_tipo = 'estoque_inicial' THEN
    IF p_quantidade < 0 THEN
      RAISE EXCEPTION 'NEGATIVE_STOCK: Estoque inicial não pode ser negativo.';
    END IF;
    v_delta := p_quantidade - v_est.quantidade_inicial;
    v_saldo_posterior := v_saldo_anterior + v_delta;
    IF v_saldo_posterior < 0 THEN
      RAISE EXCEPTION 'NEGATIVE_STOCK: Não é possível reduzir estoque inicial para % pois já houve vendas que resultariam em saldo negativo (%).', p_quantidade, v_saldo_posterior;
    END IF;
    v_qtd_inicial := p_quantidade;

  ELSIF p_tipo = 'entrada' THEN
    IF p_quantidade <= 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY: Quantidade de entrada deve ser maior que zero.';
    END IF;
    v_delta := p_quantidade;
    v_saldo_posterior := v_saldo_anterior + v_delta;

  ELSIF p_tipo = 'perda' THEN
    IF p_quantidade <= 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY: Quantidade de perda deve ser maior que zero.';
    END IF;
    v_delta := -p_quantidade;
    v_saldo_posterior := v_saldo_anterior + v_delta;
    IF v_saldo_posterior < 0 THEN
      RAISE EXCEPTION 'NEGATIVE_STOCK: Perda (%) superior ao saldo disponível (%).', p_quantidade, v_saldo_anterior;
    END IF;

  ELSIF p_tipo = 'ajuste_manual' THEN
    IF p_quantidade < 0 THEN
      RAISE EXCEPTION 'NEGATIVE_STOCK: O novo saldo não pode ser negativo.';
    END IF;
    v_saldo_posterior := p_quantidade;
    v_delta := v_saldo_posterior - v_saldo_anterior;
  END IF;

  UPDATE public.estoque_dia
  SET quantidade_inicial = v_qtd_inicial,
      quantidade_atual = v_saldo_posterior,
      versao = versao + 1,
      updated_at = NOW()
  WHERE id = v_est.id
  RETURNING * INTO v_est;

  IF v_delta <> 0 THEN
    INSERT INTO public.estoque_movimentacoes (
      data_operacional,
      produto_id,
      produto_nome,
      tipo,
      saldo_anterior,
      quantidade_movimentada,
      saldo_posterior,
      pedido_id,
      pedido_numero,
      usuario_responsavel,
      motivo,
      metadata
    )
    VALUES (
      v_data,
      v_prod.id,
      v_prod.nome,
      p_tipo,
      v_saldo_anterior,
      v_delta,
      v_saldo_posterior,
      NULL,
      NULL,
      v_actor,
      v_motivo,
      jsonb_build_object(
        'operation_id', p_operation_id,
        'conferencia', p_registrar_conferencia
      )
    );
  END IF;

  INSERT INTO public.estoque_operacoes_log (
    operation_id,
    produto_id,
    data_operacional,
    tipo,
    payload_hash,
    saldo_anterior,
    quantidade_movimentada,
    saldo_posterior,
    versao_anterior,
    versao_nova,
    usuario_responsavel
  )
  VALUES (
    p_operation_id,
    v_prod.id,
    v_data,
    p_tipo,
    v_payload_hash,
    v_saldo_anterior,
    v_delta,
    v_saldo_posterior,
    v_versao_anterior,
    v_est.versao,
    v_actor
  );

  IF p_registrar_conferencia THEN
    INSERT INTO public.estoque_conferencias (
      operation_id,
      data_operacional,
      produto_id,
      produto_nome,
      estoque_calculado,
      estoque_fisico,
      divergencia,
      ajuste_aplicado,
      motivo,
      usuario_responsavel
    )
    VALUES (
      p_operation_id,
      v_data,
      v_prod.id,
      v_prod.nome,
      COALESCE(p_estoque_calculado_conferencia, v_saldo_anterior),
      v_saldo_posterior,
      v_saldo_posterior - COALESCE(p_estoque_calculado_conferencia, v_saldo_anterior),
      (v_delta <> 0),
      v_motivo,
      v_actor
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'updated',
    'idempotente', false,
    'estoque', to_jsonb(v_est),
    'saldo_anterior', v_saldo_anterior,
    'quantidade_movimentada', v_delta,
    'saldo_posterior', v_saldo_posterior
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 12. RPC 6: CONFERÊNCIA DE ESTOQUE COM SALDO DE REFERÊNCIA DA MIGRAÇÃO
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_conferencia_estoque(
  p_data DATE DEFAULT NULL
)
RETURNS TABLE (
  produto_id UUID,
  produto_nome TEXT,
  categoria_nome TEXT,
  estoque_inicial INTEGER,
  entradas INTEGER,
  vendas INTEGER,
  devolucoes INTEGER,
  perdas INTEGER,
  ajustes INTEGER,
  estoque_calculado INTEGER,
  estoque_atual_sistema INTEGER,
  estoque_versao INTEGER,
  saldo_referencia_migracao INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_data DATE := COALESCE(p_data, public.fn_hoje_sao_paulo());
BEGIN
  PERFORM public.fn_require_authenticated_actor();

  RETURN QUERY
  WITH mov AS (
    SELECT
      em.produto_id,
      COALESCE(SUM(CASE WHEN em.tipo = 'estoque_inicial' THEN em.quantidade_movimentada ELSE 0 END), 0)::INTEGER AS delta_inicial_pos,
      COALESCE(SUM(CASE WHEN em.tipo = 'entrada' THEN em.quantidade_movimentada ELSE 0 END), 0)::INTEGER AS entradas,
      COALESCE(SUM(CASE
        WHEN em.tipo = 'venda' THEN ABS(em.quantidade_movimentada)
        WHEN em.tipo = 'edicao' AND em.quantidade_movimentada < 0 THEN ABS(em.quantidade_movimentada)
        ELSE 0
      END), 0)::INTEGER AS vendas_pos,
      COALESCE(SUM(CASE
        WHEN em.tipo IN ('devolucao', 'cancelamento') THEN em.quantidade_movimentada
        WHEN em.tipo = 'edicao' AND em.quantidade_movimentada > 0 THEN em.quantidade_movimentada
        ELSE 0
      END), 0)::INTEGER AS devolucoes,
      COALESCE(SUM(CASE
        WHEN em.tipo = 'perda' AND em.quantidade_movimentada < 0 THEN ABS(em.quantidade_movimentada)
        WHEN em.tipo = 'perda' AND em.quantidade_movimentada = 0 THEN COALESCE((em.metadata->>'quantidade_perdida')::INTEGER, 0)
        ELSE 0
      END), 0)::INTEGER AS perdas_total,
      COALESCE(SUM(CASE
        WHEN em.tipo = 'perda' AND em.quantidade_movimentada < 0 THEN ABS(em.quantidade_movimentada)
        ELSE 0
      END), 0)::INTEGER AS perdas_baixa_fisica,
      COALESCE(SUM(CASE WHEN em.tipo = 'ajuste_manual' THEN em.quantidade_movimentada ELSE 0 END), 0)::INTEGER AS ajustes
    FROM public.estoque_movimentacoes em
    WHERE em.data_operacional = v_data
    GROUP BY em.produto_id
  )
  SELECT
    pr.id AS produto_id,
    pr.nome AS produto_nome,
    COALESCE(c.nome, 'Sem categoria') AS categoria_nome,
    COALESCE(ed.quantidade_inicial, 0)::INTEGER AS estoque_inicial,
    COALESCE(m.entradas, 0)::INTEGER AS entradas,
    (COALESCE(ref.vendas_pre_migracao, 0) + COALESCE(m.vendas_pos, 0))::INTEGER AS vendas,
    COALESCE(m.devolucoes, 0)::INTEGER AS devolucoes,
    COALESCE(m.perdas_total, 0)::INTEGER AS perdas,
    COALESCE(m.ajustes, 0)::INTEGER AS ajustes,
    CASE
      -- Se existe saldo de referência capturado na migração, parte dele para não perder vendas anteriores à migração!
      WHEN ref.id IS NOT NULL THEN
        (
          ref.saldo_referencia_migracao
          + COALESCE(m.delta_inicial_pos, 0)
          + COALESCE(m.entradas, 0)
          - COALESCE(m.vendas_pos, 0)
          + COALESCE(m.devolucoes, 0)
          - COALESCE(m.perdas_baixa_fisica, 0)
          + COALESCE(m.ajustes, 0)
        )
      ELSE
        (
          COALESCE(ed.quantidade_inicial, 0)
          + COALESCE(m.entradas, 0)
          - COALESCE(m.vendas_pos, 0)
          + COALESCE(m.devolucoes, 0)
          - COALESCE(m.perdas_baixa_fisica, 0)
          + COALESCE(m.ajustes, 0)
        )
    END::INTEGER AS estoque_calculado,
    COALESCE(ed.quantidade_atual, 0)::INTEGER AS estoque_atual_sistema,
    COALESCE(ed.versao, 1)::INTEGER AS estoque_versao,
    ref.saldo_referencia_migracao
  FROM public.produtos pr
  LEFT JOIN public.categorias c ON c.id = pr.categoria_id
  LEFT JOIN public.estoque_dia ed ON ed.produto_id = pr.id AND ed.data = v_data
  LEFT JOIN public.estoque_saldos_referencia ref ON ref.produto_id = pr.id AND ref.data = v_data
  LEFT JOIN mov m ON m.produto_id = pr.id
  WHERE pr.ativo = true OR ed.id IS NOT NULL
  ORDER BY COALESCE(c.ordem, 999), pr.nome;
END;
$$;

-- ----------------------------------------------------------------------------
-- 13. RPC 7: FECHAMENTO DE CAIXA ATÔMICO (PRESERVA CAIXAS ENCERRADOS)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_fechar_caixa_atomico(
  p_data DATE,
  p_confirmar_sobrescrita BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_actor TEXT;
  v_existente public.vendas_diarias%ROWTYPE;
  v_total_pedidos INTEGER;
  v_faturamento NUMERIC(10, 2);
  v_ticket NUMERIC(10, 2);
  v_pagamentos JSONB;
  v_top_produtos JSONB;
  v_salvo public.vendas_diarias%ROWTYPE;
BEGIN
  v_actor := public.fn_require_authenticated_actor();

  IF p_data IS NULL THEN
    RAISE EXCEPTION 'INVALID_DATE: Data do fechamento de caixa é obrigatória.';
  END IF;

  SELECT * INTO v_existente
  FROM public.vendas_diarias
  WHERE data = p_data
  FOR UPDATE;

  IF FOUND AND NOT COALESCE(p_confirmar_sobrescrita, FALSE) THEN
    RAISE EXCEPTION 'CASH_REGISTER_ALREADY_CLOSED: Já existe caixa encerrado para %. Confirme explicitamente antes de atualizar o fechamento.',
      to_char(p_data, 'DD/MM/YYYY');
  END IF;

  SELECT
    COUNT(*)::INTEGER,
    COALESCE(SUM(total), 0)::NUMERIC(10, 2)
  INTO v_total_pedidos, v_faturamento
  FROM public.pedidos
  WHERE data_operacional = p_data
    AND status = 'finalizado';

  v_ticket := CASE WHEN v_total_pedidos > 0 THEN ROUND(v_faturamento / v_total_pedidos, 2) ELSE 0 END;

  SELECT COALESCE(jsonb_object_agg(forma, valor), '{}'::jsonb)
  INTO v_pagamentos
  FROM (
    SELECT COALESCE(NULLIF(TRIM(forma_pagamento), ''), 'Outro') AS forma,
           ROUND(SUM(total), 2) AS valor
    FROM public.pedidos
    WHERE data_operacional = p_data
      AND status = 'finalizado'
    GROUP BY 1
  ) p;

  SELECT COALESCE(jsonb_agg(to_jsonb(tp)), '[]'::jsonb)
  INTO v_top_produtos
  FROM (
    SELECT
      pi.produto_nome AS nome,
      SUM(pi.quantidade)::INTEGER AS quantidade,
      ROUND(SUM(pi.subtotal), 2) AS receita
    FROM public.pedidos ped
    JOIN public.pedido_itens pi ON pi.pedido_id = ped.id
    WHERE ped.data_operacional = p_data
      AND ped.status = 'finalizado'
    GROUP BY pi.produto_nome
    ORDER BY SUM(pi.quantidade) DESC
    LIMIT 10
  ) tp;

  INSERT INTO public.vendas_diarias (
    data, total_pedidos, faturamento_total, ticket_medio,
    formas_pagamento, top_produtos, fechado_em, fechado_por
  )
  VALUES (
    p_data, v_total_pedidos, v_faturamento, v_ticket,
    v_pagamentos, v_top_produtos, NOW(), v_actor
  )
  ON CONFLICT (data) DO UPDATE
  SET total_pedidos = EXCLUDED.total_pedidos,
      faturamento_total = EXCLUDED.faturamento_total,
      ticket_medio = EXCLUDED.ticket_medio,
      formas_pagamento = EXCLUDED.formas_pagamento,
      top_produtos = EXCLUDED.top_produtos,
      fechado_em = NOW(),
      fechado_por = v_actor
  RETURNING * INTO v_salvo;

  RETURN jsonb_build_object(
    'status', 'closed',
    'caixa', to_jsonb(v_salvo)
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 14. PERMISSÕES ESTRITAS NAS RPCs (REVOGA PUBLIC E ANON; APENAS AUTHENTICATED)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.rpc_status_sistema() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_consultar_pedido_por_client_id(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_criar_pedido_atomico(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_cancelar_pedido_atomico(UUID, TEXT, TEXT, JSONB, BOOLEAN, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_marcar_devolucao_financeira(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_editar_pedido_atomico(UUID, UUID, INTEGER, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_ajustar_estoque_atomico(UUID, UUID, TEXT, INTEGER, TEXT, TEXT, DATE, INTEGER, BOOLEAN, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_conferencia_estoque(DATE) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_fechar_caixa_atomico(DATE, BOOLEAN) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.rpc_status_sistema() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_consultar_pedido_por_client_id(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_criar_pedido_atomico(UUID, TEXT, TEXT, JSONB, TEXT, TEXT, DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_cancelar_pedido_atomico(UUID, TEXT, TEXT, JSONB, BOOLEAN, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_marcar_devolucao_financeira(UUID, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_editar_pedido_atomico(UUID, UUID, INTEGER, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_ajustar_estoque_atomico(UUID, UUID, TEXT, INTEGER, TEXT, TEXT, DATE, INTEGER, BOOLEAN, INTEGER) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_conferencia_estoque(DATE) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_fechar_caixa_atomico(DATE, BOOLEAN) TO authenticated;

-- ----------------------------------------------------------------------------
-- 15. HABILITAR SUPABASE REALTIME NAS TABELAS OPERACIONAIS
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH v_tbl IN ARRAY ARRAY[
      'estoque_dia',
      'pedidos',
      'pedido_itens',
      'estoque_movimentacoes',
      'financeiro_ajustes_pos_fechamento'
    ]
    LOOP
      IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = v_tbl
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMIT;
