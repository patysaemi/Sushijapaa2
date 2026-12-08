-- ============================================================================
-- PASSO 3 (OPCIONAL): PROCEDIMENTO DE REVERSÃO SEGURA (ROLLBACK v2)
-- TRAILER SUSHI JAPA
-- ============================================================================
-- QUANDO EXECUTAR:
-- 1. Execute SOMENTE durante uma PAUSA NAS VENDAS.
-- 2. Reverta primeiro o frontend na Hostinger para a versão anterior (commit ff0db03).
-- 3. Peça a todos os dispositivos para atualizarem a página (Ctrl+F5) após o rollback.
--
-- GARANTIAS DESTE ROLLBACK:
-- - NÃO executa DROP TABLE nem TRUNCATE.
-- - NÃO apaga nem altera nenhum pedido ou movimentação realizada após a atualização.
-- - NÃO provoca baixa duplicada: os triggers verificam a flag transacional
--   `app.sushi_japa_rpc_active`, ignorando inserts originados pelas RPCs caso
--   alguma aba nova ainda conclua uma requisição em trânsito.
-- - NÃO reabre acesso anônimo (anon): políticas restauradas exigem `authenticated`.
-- - Mantém bloqueio contra reativação de pedido cancelado e imutabilidade das auditorias.
-- - Mantém proteção contra exclusão física de pedidos (evita perda silenciosa de estoque).
-- ============================================================================

BEGIN;

-- 1. Atualiza controle de versão indicando modo legado controlado
UPDATE public.sistema_controle
SET schema_versao = 1,
    min_frontend_versao = '1.0.0',
    manutencao_ativa = FALSE,
    mensagem = 'Rollback controlado ativo (triggers com proteção anti-duplicidade e America/Sao_Paulo).',
    atualizado_em = NOW()
WHERE id = 1;

-- 2. Reativar trigger de baixa de estoque COM:
--    (a) proteção contra baixa duplicada se a operação veio de RPC transacional;
--    (b) fuso horário America/Sao_Paulo;
--    (c) bloqueio de saldo negativo (RAISE EXCEPTION em vez de saldo negativo silencioso).
CREATE OR REPLACE FUNCTION public.baixar_estoque()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_data DATE;
  v_est public.estoque_dia%ROWTYPE;
BEGIN
  -- Impede baixa duplicada caso uma aba com o frontend novo ainda execute a RPC
  IF current_setting('app.sushi_japa_rpc_active', true) = 'true' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.produto_id IS NOT NULL THEN
    SELECT COALESCE(p.data_operacional, DATE(p.data AT TIME ZONE 'America/Sao_Paulo'))
    INTO v_data
    FROM public.pedidos p
    WHERE p.id = NEW.pedido_id;

    v_data := COALESCE(v_data, (NOW() AT TIME ZONE 'America/Sao_Paulo')::DATE);

    SELECT * INTO v_est
    FROM public.estoque_dia
    WHERE produto_id = NEW.produto_id
      AND data = v_data
    FOR UPDATE;

    IF FOUND THEN
      IF v_est.quantidade_atual < NEW.quantidade THEN
        RAISE EXCEPTION 'INSUFFICIENT_STOCK: Estoque insuficiente para "%" (disponível: %, solicitado: %).',
          NEW.produto_nome, v_est.quantidade_atual, NEW.quantidade;
      END IF;

      UPDATE public.estoque_dia
      SET quantidade_atual = quantidade_atual - NEW.quantidade,
          versao = versao + 1,
          updated_at = NOW()
      WHERE id = v_est.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_baixar_estoque ON public.pedido_itens;
CREATE TRIGGER trg_baixar_estoque
  AFTER INSERT ON public.pedido_itens
  FOR EACH ROW
  EXECUTE FUNCTION public.baixar_estoque();

-- 3. Reativar trigger de devolução no cancelamento COM:
--    (a) proteção contra devolução duplicada se veio de RPC transacional;
--    (b) fuso horário America/Sao_Paulo;
--    (c) proteção contra criação artificial de estoque em pedidos legados sem baixa confirmada.
CREATE OR REPLACE FUNCTION public.devolver_estoque()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_data DATE;
BEGIN
  -- Impede devolução duplicada caso a operação tenha sido executada pela RPC transacional
  IF current_setting('app.sushi_japa_rpc_active', true) = 'true' THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'cancelado' AND OLD.status <> 'cancelado' THEN
    -- Não devolve automaticamente pedidos antigos sem baixa comprovada
    IF NEW.origem_estoque = 'legado' AND COALESCE(NEW.baixa_estoque_confirmada, FALSE) = FALSE THEN
      RETURN NEW;
    END IF;

    v_data := COALESCE(NEW.data_operacional, DATE(NEW.data AT TIME ZONE 'America/Sao_Paulo'));

    UPDATE public.estoque_dia ed
    SET quantidade_atual = ed.quantidade_atual + pi.quantidade,
        versao = ed.versao + 1,
        updated_at = NOW()
    FROM public.pedido_itens pi
    WHERE pi.pedido_id = NEW.id
      AND ed.produto_id = pi.produto_id
      AND ed.data = v_data;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_devolver_estoque ON public.pedidos;
CREATE TRIGGER trg_devolver_estoque
  AFTER UPDATE ON public.pedidos
  FOR EACH ROW
  EXECUTE FUNCTION public.devolver_estoque();

-- 4. Restaurar políticas de escrita necessárias para o frontend legado
--    EXCLUSIVAMENTE para usuários autenticados (NUNCA para anon!)
DROP POLICY IF EXISTS "Rollback auth write pedidos" ON public.pedidos;
CREATE POLICY "Rollback auth write pedidos" ON public.pedidos
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "Rollback auth write pedido_itens" ON public.pedido_itens;
CREATE POLICY "Rollback auth write pedido_itens" ON public.pedido_itens
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "Rollback auth write estoque_dia" ON public.estoque_dia;
CREATE POLICY "Rollback auth write estoque_dia" ON public.estoque_dia
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "Rollback auth write vendas_diarias" ON public.vendas_diarias;
CREATE POLICY "Rollback auth write vendas_diarias" ON public.vendas_diarias
  FOR ALL TO authenticated
  USING (auth.uid() IS NOT NULL)
  WITH CHECK (auth.uid() IS NOT NULL);

-- NOTA: trg_bloquear_delete_pedido, trg_bloquear_reativacao_pedido_cancelado e
-- trg_bloquear_alteracao_movimentacoes permanecem ATIVOS para proteger o histórico.

COMMIT;
