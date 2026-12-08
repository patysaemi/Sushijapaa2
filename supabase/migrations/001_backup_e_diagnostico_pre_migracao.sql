-- ============================================================================
-- PASSO 1: BACKUP LÓGICO, VERIFICAÇÃO DE INTEGRIDADE E PAUSA DE VENDAS
-- TRAILER SUSHI JAPA
-- ============================================================================
-- IMPORTANTE:
-- 1. Execute durante uma PAUSA NAS VENDAS (fora do horário de atendimento).
-- 2. Faça também backup completo pelo painel do Supabase (Database -> Backups)
--    ou via pg_dump antes de executar a migração 002.
-- 3. Este script cria snapshot lógico das tabelas em schema isolado e valida
--    pré-requisitos (duplicados em estoque_dia, tipos de coluna, distribuição por data).
-- 4. NÃO executa DROP nem TRUNCATE.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS backup_sushi_japa_pre_correcao;

DO $$
DECLARE
  v_suffix TEXT := to_char(NOW() AT TIME ZONE 'America/Sao_Paulo', 'YYYYMMDD_HH24MISS');
  v_dup_estoque INTEGER;
  v_tipo_data TEXT;
BEGIN
  -- 1. Verifica duplicados em estoque_dia ANTES de qualquer migração (não apaga nada)
  SELECT COUNT(*) INTO v_dup_estoque
  FROM (
    SELECT produto_id, data
    FROM public.estoque_dia
    GROUP BY produto_id, data
    HAVING COUNT(*) > 1
  ) d;

  IF v_dup_estoque > 0 THEN
    RAISE EXCEPTION 'PRECHECK_FAILED: Encontrados % pares (produto_id, data) duplicados em estoque_dia. Execute auditoria_somente_leitura.sql e resolva manualmente antes da migração 002.', v_dup_estoque;
  END IF;

  -- 2. Verifica o tipo real da coluna pedidos.data
  SELECT data_type INTO v_tipo_data
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'pedidos' AND column_name = 'data';

  RAISE NOTICE 'Tipo real de public.pedidos.data: %', COALESCE(v_tipo_data, 'INEXISTENTE');

  -- 3. Cria snapshot lógico completo preservando o estado exato pré-migração
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.categorias_%s AS TABLE public.categorias', v_suffix);
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.produtos_%s AS TABLE public.produtos', v_suffix);
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.estoque_dia_%s AS TABLE public.estoque_dia', v_suffix);
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.pedidos_%s AS TABLE public.pedidos', v_suffix);
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.pedido_itens_%s AS TABLE public.pedido_itens', v_suffix);
  EXECUTE format('CREATE TABLE backup_sushi_japa_pre_correcao.vendas_diarias_%s AS TABLE public.vendas_diarias', v_suffix);

  RAISE NOTICE 'Snapshot de backup criado com sufixo % em backup_sushi_japa_pre_correcao.', v_suffix;
END $$;

-- Distribuição pré-migração de pedidos por data (America/Sao_Paulo) para validação pós-migração
SELECT
  DATE(data AT TIME ZONE 'America/Sao_Paulo') AS data_brt_pre_migracao,
  COUNT(*) AS total_pedidos,
  COUNT(*) FILTER (WHERE status = 'finalizado') AS finalizados,
  COALESCE(SUM(total) FILTER (WHERE status = 'finalizado'), 0) AS faturamento_finalizado
FROM public.pedidos
GROUP BY 1
ORDER BY 1 DESC;
