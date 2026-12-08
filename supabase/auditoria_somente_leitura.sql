-- ============================================================================
-- AUDITORIA SOMENTE LEITURA | TRAILER SUSHI JAPA
-- Execute no SQL Editor do Supabase (MODO SOMENTE LEITURA - NÃO ALTERA DADOS)
-- Fuso horário oficial: America/Sao_Paulo
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. INSPEÇÃO DA ESTRUTURA ATUAL DO BANCO (PRÉ-MIGRAÇÃO)
-- ----------------------------------------------------------------------------

-- 1.1 Tabelas existentes no schema public
SELECT table_name, table_type
FROM information_schema.tables
WHERE table_schema = 'public'
ORDER BY table_name;

-- 1.2 Colunas e tipos reais (incluindo pedidos.data e vendas_diarias.created_at)
SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('categorias', 'produtos', 'estoque_dia', 'pedidos', 'pedido_itens', 'vendas_diarias')
ORDER BY table_name, ordinal_position;

-- 1.3 Extensões instaladas e em qual schema estão (ex.: pgcrypto)
SELECT e.extname, n.nspname AS schema_extensao, e.extversion
FROM pg_extension e
JOIN pg_namespace n ON n.oid = e.extnamespace
ORDER BY e.extname;

-- 1.4 Triggers existentes
SELECT
  event_object_table AS tabela,
  trigger_name,
  action_timing,
  event_manipulation AS evento,
  action_statement
FROM information_schema.triggers
WHERE trigger_schema = 'public'
ORDER BY event_object_table, trigger_name;

-- 1.5 Funções existentes no schema public
SELECT
  p.proname AS funcao,
  pg_get_function_identity_arguments(p.oid) AS argumentos
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
ORDER BY p.proname;

-- 1.6 Políticas RLS existentes
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 1.7 Constraints, chaves estrangeiras e índices únicos
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  kcu.column_name
FROM information_schema.table_constraints tc
LEFT JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name
  AND tc.table_schema = kcu.table_schema
WHERE tc.table_schema = 'public'
  AND tc.table_name IN ('categorias', 'produtos', 'estoque_dia', 'pedidos', 'pedido_itens', 'vendas_diarias')
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- 1.8 Verificação obrigatória de duplicados em estoque_dia (produto_id, data)
--     ANTES de aplicar a migração 002 (NÃO apaga registros automaticamente!)
SELECT
  produto_id,
  data,
  COUNT(*) AS qtd_registros_duplicados,
  ARRAY_AGG(id ORDER BY created_at) AS ids_duplicados,
  ARRAY_AGG(quantidade_atual ORDER BY created_at) AS saldos_atuais
FROM public.estoque_dia
GROUP BY produto_id, data
HAVING COUNT(*) > 1
ORDER BY data DESC;

-- 1.9 Distribuição histórica de pedidos por data operacional (America/Sao_Paulo)
--     Guarde este resultado para comparar após aplicar a migração 002!
SELECT
  DATE(data AT TIME ZONE 'America/Sao_Paulo') AS data_operacional_brt,
  COUNT(*) AS total_pedidos,
  COUNT(*) FILTER (WHERE status = 'finalizado') AS finalizados,
  COUNT(*) FILTER (WHERE status = 'cancelado') AS cancelados,
  COUNT(*) FILTER (WHERE status = 'aberto') AS abertos,
  COALESCE(SUM(total) FILTER (WHERE status = 'finalizado'), 0) AS faturamento_finalizado
FROM public.pedidos
GROUP BY 1
ORDER BY 1 DESC;


-- ----------------------------------------------------------------------------
-- 2. AUDITORIA DOS DADOS HISTÓRICOS (SOMENTE LEITURA)
-- ----------------------------------------------------------------------------

-- 2.1 Pedidos possivelmente duplicados (sinalizados apenas para revisão humana)
WITH itens_assinatura AS (
  SELECT
    pedido_id,
    STRING_AGG(produto_id::text || ':' || quantidade::text, ',' ORDER BY produto_id) AS assinatura_itens
  FROM public.pedido_itens
  GROUP BY pedido_id
)
SELECT
  p1.id AS pedido_1_id,
  p2.id AS pedido_2_id,
  p1.cliente_nome,
  p1.total,
  p1.forma_pagamento,
  p1.status AS status_1,
  p2.status AS status_2,
  (p1.data AT TIME ZONE 'America/Sao_Paulo') AS data_1_brt,
  (p2.data AT TIME ZONE 'America/Sao_Paulo') AS data_2_brt,
  ROUND(EXTRACT(EPOCH FROM (p2.data - p1.data))::numeric, 1) AS diferenca_segundos,
  ia1.assinatura_itens
FROM public.pedidos p1
JOIN public.pedidos p2
  ON p1.id < p2.id
  AND LOWER(TRIM(COALESCE(p1.cliente_nome, ''))) = LOWER(TRIM(COALESCE(p2.cliente_nome, '')))
  AND p1.total = p2.total
  AND COALESCE(p1.forma_pagamento, '') = COALESCE(p2.forma_pagamento, '')
  AND ABS(EXTRACT(EPOCH FROM (p2.data - p1.data))) <= 120
LEFT JOIN itens_assinatura ia1 ON ia1.pedido_id = p1.id
LEFT JOIN itens_assinatura ia2 ON ia2.pedido_id = p2.id
WHERE COALESCE(ia1.assinatura_itens, '') = COALESCE(ia2.assinatura_itens, '')
ORDER BY p1.data DESC;

-- 2.2 Pedidos sem itens
SELECT
  p.id,
  p.cliente_nome,
  p.total,
  p.status,
  p.forma_pagamento,
  (p.data AT TIME ZONE 'America/Sao_Paulo') AS data_brt
FROM public.pedidos p
LEFT JOIN public.pedido_itens pi ON pi.pedido_id = p.id
WHERE pi.id IS NULL
ORDER BY p.data DESC;

-- 2.3 Pedidos cujo total difere da soma dos subtotais dos itens
SELECT
  p.id,
  p.cliente_nome,
  p.status,
  (p.data AT TIME ZONE 'America/Sao_Paulo') AS data_brt,
  p.total AS total_pedido,
  COALESCE(SUM(pi.subtotal), 0) AS soma_itens,
  p.total - COALESCE(SUM(pi.subtotal), 0) AS diferenca
FROM public.pedidos p
LEFT JOIN public.pedido_itens pi ON pi.pedido_id = p.id
GROUP BY p.id, p.cliente_nome, p.status, p.data, p.total
HAVING p.total <> COALESCE(SUM(pi.subtotal), 0)
ORDER BY p.data DESC;

-- 2.4 Estoque negativo ou inconsistente
SELECT
  ed.data,
  pr.nome AS produto,
  ed.quantidade_inicial,
  ed.quantidade_atual,
  CASE
    WHEN ed.quantidade_atual < 0 THEN 'ESTOQUE_NEGATIVO'
    WHEN ed.quantidade_atual > ed.quantidade_inicial THEN 'ATUAL_MAIOR_QUE_INICIAL'
    ELSE 'OK'
  END AS anomalia
FROM public.estoque_dia ed
LEFT JOIN public.produtos pr ON pr.id = ed.produto_id
WHERE ed.quantidade_atual < 0 OR ed.quantidade_atual > ed.quantidade_inicial
ORDER BY ed.data DESC, pr.nome;

-- 2.5 Pedidos realizados após 21:00 (America/Sao_Paulo), quando CURRENT_DATE (UTC) já era o dia seguinte
SELECT
  DATE(p.data AT TIME ZONE 'America/Sao_Paulo') AS data_brt,
  DATE(p.data AT TIME ZONE 'UTC') AS data_utc,
  COUNT(*) AS qtd_pedidos_pos_21h,
  SUM(CASE WHEN p.status = 'finalizado' THEN p.total ELSE 0 END) AS faturamento_pos_21h,
  COUNT(*) FILTER (WHERE p.status = 'cancelado') AS cancelados_pos_21h
FROM public.pedidos p
WHERE DATE(p.data AT TIME ZONE 'America/Sao_Paulo') <> DATE(p.data AT TIME ZONE 'UTC')
GROUP BY 1, 2
ORDER BY 1 DESC;

-- 2.6 Reconciliação diária de estoque (Inicial - Vendas Finalizadas vs Atual)
WITH vendas_por_dia AS (
  SELECT
    DATE(p.data AT TIME ZONE 'America/Sao_Paulo') AS data_brt,
    pi.produto_id,
    SUM(pi.quantidade) AS qtd_vendida_finalizada
  FROM public.pedidos p
  JOIN public.pedido_itens pi ON pi.pedido_id = p.id
  WHERE p.status = 'finalizado'
  GROUP BY 1, 2
)
SELECT
  ed.data,
  pr.nome AS produto,
  ed.quantidade_inicial,
  COALESCE(v.qtd_vendida_finalizada, 0) AS qtd_vendida,
  (ed.quantidade_inicial - COALESCE(v.qtd_vendida_finalizada, 0)) AS saldo_esperado,
  ed.quantidade_atual AS saldo_registrado,
  ed.quantidade_atual - (ed.quantidade_inicial - COALESCE(v.qtd_vendida_finalizada, 0)) AS divergencia
FROM public.estoque_dia ed
JOIN public.produtos pr ON pr.id = ed.produto_id
LEFT JOIN vendas_por_dia v ON v.data_brt = ed.data AND v.produto_id = ed.produto_id
WHERE ed.quantidade_atual <> (ed.quantidade_inicial - COALESCE(v.qtd_vendida_finalizada, 0))
ORDER BY ed.data DESC, ABS(ed.quantidade_atual - (ed.quantidade_inicial - COALESCE(v.qtd_vendida_finalizada, 0))) DESC;

-- 2.7 Divergências financeiras entre vendas_diarias e pedidos finalizados (BRT)
WITH real_por_dia AS (
  SELECT
    DATE(data AT TIME ZONE 'America/Sao_Paulo') AS data_brt,
    COUNT(*) FILTER (WHERE status = 'finalizado') AS pedidos_finalizados,
    COALESCE(SUM(total) FILTER (WHERE status = 'finalizado'), 0) AS faturamento_finalizado,
    COUNT(*) FILTER (WHERE status = 'aberto') AS pedidos_abertos,
    COUNT(*) FILTER (WHERE status = 'cancelado') AS pedidos_cancelados
  FROM public.pedidos
  GROUP BY 1
)
SELECT
  COALESCE(vd.data, r.data_brt) AS data_operacional,
  vd.total_pedidos AS caixa_pedidos,
  COALESCE(r.pedidos_finalizados, 0) AS real_finalizados,
  COALESCE(r.pedidos_abertos, 0) AS real_abertos,
  COALESCE(r.pedidos_cancelados, 0) AS real_cancelados,
  vd.faturamento_total AS caixa_faturamento,
  COALESCE(r.faturamento_finalizado, 0) AS real_faturamento,
  COALESCE(vd.faturamento_total, 0) - COALESCE(r.faturamento_finalizado, 0) AS divergencia_valor
FROM public.vendas_diarias vd
FULL OUTER JOIN real_por_dia r ON r.data_brt = vd.data
WHERE vd.data IS NOT NULL
  AND (
    COALESCE(vd.total_pedidos, 0) <> COALESCE(r.pedidos_finalizados, 0)
    OR COALESCE(vd.faturamento_total, 0) <> COALESCE(r.faturamento_finalizado, 0)
  )
ORDER BY data_operacional DESC;
