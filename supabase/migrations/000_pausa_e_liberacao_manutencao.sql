-- ============================================================================
-- UTILITÁRIO: PAUSA E LIBERAÇÃO DE MANUTENÇÃO | TRAILER SUSHI JAPA
-- ============================================================================
-- Use os blocos abaixo separadamente durante a janela de publicação segura
-- (com o trailer fora do horário de vendas).
-- ============================================================================

-- [A] ATIVAR PAUSA DE MANUTENÇÃO (execute ANTES de publicar ou reverter, se tabela já existir)
-- UPDATE public.sistema_controle
-- SET manutencao_ativa = TRUE,
--     mensagem = 'Atualização do sistema Sushi Japa em andamento. Aguarde a liberação.',
--     atualizado_em = NOW()
-- WHERE id = 1;

-- [B] LIBERAR SISTEMA APÓS PUBLICAR O NOVO FRONTEND NA HOSTINGER E VALIDAR (Ctrl+F5)
-- UPDATE public.sistema_controle
-- SET manutencao_ativa = FALSE,
--     min_frontend_versao = '2.0.0',
--     mensagem = 'Sistema operando normalmente.',
--     atualizado_em = NOW()
-- WHERE id = 1;

-- [C] FORÇAR ATUALIZAÇÃO DE ABAS EM CACHE (aumente min_frontend_versao quando publicar nova versão)
-- SELECT * FROM public.sistema_controle WHERE id = 1;
