import { supabase } from './supabase';
import {
  getPendingOrders,
  removePendingOrder,
  upsertPendingOrder,
} from './offlineQueue';
import { getHojeSaoPaulo } from './timezone';
import {
  APP_FRONTEND_VERSION,
  type ConferenciaEstoqueItem,
  type ConfirmacaoBaixaLegado,
  type EstoqueMovimentacao,
  type FinanceiroAjustePosFechamento,
  type Pedido,
  type PedidoItem,
  type PendingOrderItem,
  type PendingOrderRecord,
  type SistemaStatus,
  type TipoMovimentacaoEstoque,
  type VendaDiaria,
} from '../types/database';

export type RpcExecutor = {
  rpc: (
    fn: string,
    params?: Record<string, unknown>
  ) => PromiseLike<{
    data: unknown;
    error: { message?: string; code?: string; details?: string } | null;
  }>;
};

export type SubmitOrderInput = {
  clientOrderId: string;
  userId: string;
  usuarioLabel: string;
  clienteNome: string;
  formaPagamento: string;
  observacao?: string;
  itens: PendingOrderItem[];
  dataOperacional?: string;
};

export type SubmitOrderResult =
  | {
      ok: true;
      confirmed: true;
      idempotentHit: boolean;
      pedido: Pedido;
      itens: PedidoItem[];
    }
  | {
      ok: false;
      confirmed: false;
      queued: boolean;
      errorType:
        | 'offline'
        | 'insufficient_stock'
        | 'idempotency_conflict'
        | 'unauthorized'
        | 'maintenance'
        | 'validation'
        | 'unknown';
      message: string;
    };

export type CancelOrderResult = {
  status: 'canceled' | 'already_canceled';
  idempotente: boolean;
  pedido: Pedido;
  total_devolvido: number;
  total_perdido: number;
  ajuste_pos_fechamento?: boolean;
};

export type EditOrderResult = {
  status: 'updated' | 'already_applied';
  idempotente: boolean;
  pedido: Pedido;
  itens: PedidoItem[];
  total_anterior?: number;
  total_novo?: number;
  diferenca_financeira: number;
  ajuste_pos_fechamento?: boolean;
};

const inFlightClientOrderIds = new Set<string>();
let isSyncRunning = false;

export function compareSemver(current: string, minimum: string): number {
  const a = current.split('.').map((n) => parseInt(n, 10) || 0);
  const b = minimum.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) {
      return (a[i] || 0) > (b[i] || 0) ? 1 : -1;
    }
  }
  return 0;
}

export function isNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  const msg = String(
    (error as { message?: string } | null)?.message ?? error ?? ''
  ).toLowerCase();

  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('fetch failed') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  );
}

export function extractFriendlyErrorMessage(rawMessage: string): string {
  const cleaned = rawMessage.replace(/^[A-Z0-9_]+:\s*/, '');
  return cleaned || 'Erro ao comunicar com o servidor.';
}

function classifyRpcError(
  message: string
):
  | 'insufficient_stock'
  | 'idempotency_conflict'
  | 'unauthorized'
  | 'maintenance'
  | 'validation'
  | 'unknown' {
  if (message.includes('INSUFFICIENT_STOCK')) return 'insufficient_stock';
  if (message.includes('CONFLICT_IDEMPOTENCY')) return 'idempotency_conflict';
  if (message.includes('UNAUTHORIZED') || message.includes('permission denied')) {
    return 'unauthorized';
  }
  if (message.includes('MAINTENANCE_MODE')) return 'maintenance';
  if (
    message.includes('INVALID_') ||
    message.includes('EMPTY_ITEMS') ||
    message.includes('REASON_REQUIRED') ||
    message.includes('NEGATIVE_STOCK') ||
    message.includes('VERSION_REQUIRED') ||
    message.includes('STOCK_VERSION_REQUIRED')
  ) {
    return 'validation';
  }
  return 'unknown';
}

export async function verificarStatusSistema(
  client: RpcExecutor = supabase
): Promise<{
  status: SistemaStatus;
  frontendCompativel: boolean;
} | null> {
  const { data, error } = await client.rpc('rpc_status_sistema');
  if (error || !data) {
    return null;
  }
  const status = data as SistemaStatus;
  const frontendCompativel =
    compareSemver(APP_FRONTEND_VERSION, status.min_frontend_versao || '1.0.0') >= 0;
  return { status, frontendCompativel };
}

export async function consultarPedidoPorClientId(
  clientOrderId: string,
  client: RpcExecutor = supabase
): Promise<{ encontrado: boolean; pedido?: Pedido; itens?: PedidoItem[] }> {
  const { data, error } = await client.rpc('rpc_consultar_pedido_por_client_id', {
    p_client_order_id: clientOrderId,
  });

  if (error) {
    throw error;
  }

  const parsed = data as { encontrado?: boolean; pedido?: Pedido; itens?: PedidoItem[] } | null;
  if (!parsed || !parsed.encontrado || !parsed.pedido) {
    return { encontrado: false };
  }

  return {
    encontrado: true,
    pedido: parsed.pedido,
    itens: parsed.itens || [],
  };
}

export async function submitOrderWithIdempotency(
  input: SubmitOrderInput,
  options?: {
    client?: RpcExecutor;
    isOnline?: () => boolean;
    checkExistingFirst?: boolean;
  }
): Promise<SubmitOrderResult> {
  const client = options?.client ?? supabase;
  const checkOnline =
    options?.isOnline ?? (() => (typeof navigator !== 'undefined' ? navigator.onLine : true));

  if (!input.clientOrderId) {
    return {
      ok: false,
      confirmed: false,
      queued: false,
      errorType: 'validation',
      message: 'UUID exclusivo do pedido não foi gerado.',
    };
  }

  if (!input.clienteNome.trim() || input.itens.length === 0) {
    return {
      ok: false,
      confirmed: false,
      queued: false,
      errorType: 'validation',
      message: 'Informe o nome do cliente e ao menos um produto.',
    };
  }

  if (inFlightClientOrderIds.has(input.clientOrderId)) {
    return {
      ok: false,
      confirmed: false,
      queued: true,
      errorType: 'offline',
      message: 'Este pedido já está sendo processado. Aguarde a confirmação do servidor.',
    };
  }

  inFlightClientOrderIds.add(input.clientOrderId);

  const nowIso = new Date().toISOString();
  const dataOperacional = input.dataOperacional || getHojeSaoPaulo();
  const total = Number(
    input.itens.reduce((acc, i) => acc + Number(i.preco) * Number(i.quantidade), 0).toFixed(2)
  );

  const existingQueue = await getPendingOrders(input.userId);
  const previousRecord = existingQueue.find((o) => o.client_order_id === input.clientOrderId);
  const tentativas = (previousRecord?.tentativas ?? 0) + 1;

  const baseRecord: PendingOrderRecord = {
    client_order_id: input.clientOrderId,
    user_id: input.userId,
    usuario_label: input.usuarioLabel,
    cliente_nome: input.clienteNome.trim(),
    forma_pagamento: input.formaPagamento,
    observacao: input.observacao?.trim() || undefined,
    data_operacional: dataOperacional,
    itens: input.itens,
    total,
    status: 'enviando',
    tentativas,
    ultimo_erro: null,
    created_at: previousRecord?.created_at || nowIso,
    updated_at: nowIso,
  };

  try {
    await upsertPendingOrder(baseRecord);

    if (!checkOnline()) {
      await upsertPendingOrder({
        ...baseRecord,
        status: 'pendente',
        ultimo_erro: 'Sem conexão com a internet. Aguardando reconexão para confirmar no Supabase.',
        updated_at: new Date().toISOString(),
      });
      return {
        ok: false,
        confirmed: false,
        queued: true,
        errorType: 'offline',
        message:
          'Sem conexão com a internet. O pedido foi preservado na fila pendente com o mesmo código e será sincronizado assim que a conexão voltar.',
      };
    }

    if (options?.checkExistingFirst || tentativas > 1) {
      try {
        const consulta = await consultarPedidoPorClientId(input.clientOrderId, client);
        if (consulta.encontrado && consulta.pedido) {
          await removePendingOrder(input.userId, input.clientOrderId);
          return {
            ok: true,
            confirmed: true,
            idempotentHit: true,
            pedido: consulta.pedido,
            itens: consulta.itens || [],
          };
        }
      } catch (consultErr) {
        if (isNetworkError(consultErr)) {
          await upsertPendingOrder({
            ...baseRecord,
            status: 'pendente',
            ultimo_erro: 'Oscilação de rede ao verificar status do pedido no Supabase.',
            updated_at: new Date().toISOString(),
          });
          return {
            ok: false,
            confirmed: false,
            queued: true,
            errorType: 'offline',
            message:
              'Conexão instável ao verificar o pedido no Supabase. O carrinho e o UUID foram preservados na fila pendente.',
          };
        }
      }
    }

    const rpcItens = input.itens.map((i) => ({
      produto_id: i.produto_id,
      quantidade: i.quantidade,
    }));

    // Nota: p_usuario é ignorado pelo banco em favor da identidade autenticada do JWT
    const { data, error } = await client.rpc('rpc_criar_pedido_atomico', {
      p_client_order_id: input.clientOrderId,
      p_cliente_nome: input.clienteNome.trim(),
      p_forma_pagamento: input.formaPagamento,
      p_itens: rpcItens,
      p_usuario: input.usuarioLabel,
      p_observacao: input.observacao?.trim() || null,
      p_data_operacional: dataOperacional,
    });

    if (error) {
      if (isNetworkError(error)) {
        await upsertPendingOrder({
          ...baseRecord,
          status: 'pendente',
          ultimo_erro: 'Falha de conexão antes de receber a confirmação do Supabase.',
          updated_at: new Date().toISOString(),
        });
        return {
          ok: false,
          confirmed: false,
          queued: true,
          errorType: 'offline',
          message:
            'Falha de conexão antes de receber a confirmação do Supabase. O pedido foi mantido na fila pendente com o mesmo UUID — ao reconectar, o sistema verificará se já foi registrado antes de reenviar.',
        };
      }

      const rawMsg = error.message || 'Erro desconhecido ao registrar pedido.';
      const errorType = classifyRpcError(rawMsg);
      const friendlyMsg = extractFriendlyErrorMessage(rawMsg);

      if (errorType === 'insufficient_stock') {
        await upsertPendingOrder({
          ...baseRecord,
          status: 'erro_estoque',
          ultimo_erro: friendlyMsg,
          updated_at: new Date().toISOString(),
        });
      } else if (errorType === 'idempotency_conflict') {
        await upsertPendingOrder({
          ...baseRecord,
          status: 'erro_conflito',
          ultimo_erro: friendlyMsg,
          updated_at: new Date().toISOString(),
        });
      } else if (errorType === 'maintenance') {
        await upsertPendingOrder({
          ...baseRecord,
          status: 'pendente',
          ultimo_erro: friendlyMsg,
          updated_at: new Date().toISOString(),
        });
      } else {
        await removePendingOrder(input.userId, input.clientOrderId);
      }

      return {
        ok: false,
        confirmed: false,
        queued:
          errorType === 'insufficient_stock' ||
          errorType === 'idempotency_conflict' ||
          errorType === 'maintenance',
        errorType,
        message: friendlyMsg,
      };
    }

    const result = data as {
      status?: string;
      idempotente?: boolean;
      pedido?: Pedido;
      itens?: PedidoItem[];
    } | null;

    if (!result || !result.pedido) {
      await upsertPendingOrder({
        ...baseRecord,
        status: 'pendente',
        ultimo_erro: 'Resposta incompleta do servidor. Aguardando confirmação.',
        updated_at: new Date().toISOString(),
      });
      return {
        ok: false,
        confirmed: false,
        queued: true,
        errorType: 'offline',
        message: 'Resposta incompleta do servidor. O pedido permanece pendente para verificação.',
      };
    }

    await removePendingOrder(input.userId, input.clientOrderId);

    return {
      ok: true,
      confirmed: true,
      idempotentHit: Boolean(result.idempotente || result.status === 'already_exists'),
      pedido: result.pedido,
      itens: result.itens || [],
    };
  } catch (err) {
    if (isNetworkError(err)) {
      await upsertPendingOrder({
        ...baseRecord,
        status: 'pendente',
        ultimo_erro: 'Conexão perdida durante o envio. Pedido salvo na fila para sincronização.',
        updated_at: new Date().toISOString(),
      });
      return {
        ok: false,
        confirmed: false,
        queued: true,
        errorType: 'offline',
        message:
          'Conexão perdida durante o envio. O pedido foi preservado com o mesmo UUID e será verificado/reenviado automaticamente quando a internet voltar.',
      };
    }

    const rawMsg = String((err as { message?: string })?.message || err);
    return {
      ok: false,
      confirmed: false,
      queued: false,
      errorType: 'unknown',
      message: extractFriendlyErrorMessage(rawMsg),
    };
  } finally {
    inFlightClientOrderIds.delete(input.clientOrderId);
  }
}

export type SyncQueueSummary = {
  totalProcessados: number;
  confirmados: Pedido[];
  errosEstoque: Array<{ order: PendingOrderRecord; message: string }>;
  errosConflito: Array<{ order: PendingOrderRecord; message: string }>;
  aindaPendentes: number;
};

export async function syncPendingOrdersQueue(
  userId: string,
  options?: { client?: RpcExecutor; isOnline?: () => boolean }
): Promise<SyncQueueSummary> {
  const summary: SyncQueueSummary = {
    totalProcessados: 0,
    confirmados: [],
    errosEstoque: [],
    errosConflito: [],
    aindaPendentes: 0,
  };

  if (!userId || isSyncRunning) {
    return summary;
  }

  const checkOnline =
    options?.isOnline ?? (() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  if (!checkOnline()) {
    const queue = await getPendingOrders(userId);
    summary.aindaPendentes = queue.length;
    return summary;
  }

  isSyncRunning = true;
  try {
    const queue = await getPendingOrders(userId);
    const eligible = queue.filter(
      (item) => item.status === 'pendente' || item.status === 'enviando'
    );

    for (const order of eligible) {
      if (!checkOnline()) break;

      summary.totalProcessados += 1;
      const res = await submitOrderWithIdempotency(
        {
          clientOrderId: order.client_order_id,
          userId: order.user_id,
          usuarioLabel: order.usuario_label,
          clienteNome: order.cliente_nome,
          formaPagamento: order.forma_pagamento,
          observacao: order.observacao,
          itens: order.itens,
          dataOperacional: order.data_operacional,
        },
        {
          client: options?.client,
          isOnline: checkOnline,
          checkExistingFirst: true,
        }
      );

      if (res.ok && 'pedido' in res) {
        summary.confirmados.push(res.pedido);
      } else if ('errorType' in res) {
        if (res.errorType === 'insufficient_stock') {
          summary.errosEstoque.push({ order, message: res.message });
        } else if (res.errorType === 'idempotency_conflict') {
          summary.errosConflito.push({ order, message: res.message });
        } else if (res.errorType === 'offline' || res.errorType === 'maintenance') {
          break;
        }
      }
    }

    const remaining = await getPendingOrders(userId);
    summary.aindaPendentes = remaining.length;
    return summary;
  } finally {
    isSyncRunning = false;
  }
}

export async function cancelarPedidoAtomico(
  params: {
    pedidoId: string;
    motivo: string;
    usuario?: string;
    itensPerda?: Array<{ produto_id: string; quantidade_perda: number }>;
    pagamentoRecebido: boolean;
    devolucaoFinanceiraObs?: string;
    confirmacaoBaixaLegado?: ConfirmacaoBaixaLegado | null;
    permitirDataAnterior?: boolean;
  },
  client: RpcExecutor = supabase
): Promise<CancelOrderResult> {
  const { data, error } = await client.rpc('rpc_cancelar_pedido_atomico', {
    p_pedido_id: params.pedidoId,
    p_motivo: params.motivo.trim(),
    p_usuario: params.usuario || null,
    p_itens_perda: params.itensPerda || [],
    p_pagamento_recebido: params.pagamentoRecebido,
    p_devolucao_financeira_obs: params.devolucaoFinanceiraObs?.trim() || null,
    p_confirmacao_baixa_legado: params.confirmacaoBaixaLegado ?? null,
    p_permitir_data_anterior: params.permitirDataAnterior ?? false,
  });

  if (error) {
    throw new Error(extractFriendlyErrorMessage(error.message || 'Erro ao cancelar pedido.'));
  }

  return data as CancelOrderResult;
}

export async function marcarDevolucaoFinanceira(
  params: {
    pedidoId: string;
    status: 'pendente' | 'devolvido' | 'nao_aplicavel';
    obs?: string;
    usuario?: string;
  },
  client: RpcExecutor = supabase
): Promise<Pedido> {
  const { data, error } = await client.rpc('rpc_marcar_devolucao_financeira', {
    p_pedido_id: params.pedidoId,
    p_status: params.status,
    p_obs: params.obs?.trim() || null,
    p_usuario: params.usuario || null,
  });

  if (error) {
    throw new Error(
      extractFriendlyErrorMessage(error.message || 'Erro ao atualizar devolução financeira.')
    );
  }

  const parsed = data as { pedido: Pedido };
  return parsed.pedido;
}

export async function editarPedidoAtomico(
  params: {
    pedidoId: string;
    editRequestId: string;
    versaoEsperada: number;
    clienteNome: string;
    formaPagamento: string;
    observacao?: string;
    itens: Array<{ produto_id: string; quantidade: number }>;
    motivo: string;
    usuario?: string;
    permitirDataAnterior?: boolean;
  },
  client: RpcExecutor = supabase
): Promise<EditOrderResult> {
  const { data, error } = await client.rpc('rpc_editar_pedido_atomico', {
    p_pedido_id: params.pedidoId,
    p_edit_request_id: params.editRequestId,
    p_versao_esperada: params.versaoEsperada,
    p_cliente_nome: params.clienteNome.trim(),
    p_forma_pagamento: params.formaPagamento,
    p_itens: params.itens,
    p_motivo: params.motivo.trim(),
    p_usuario: params.usuario || null,
    p_observacao: params.observacao?.trim() || null,
    p_permitir_data_anterior: params.permitirDataAnterior ?? false,
  });

  if (error) {
    throw new Error(extractFriendlyErrorMessage(error.message || 'Erro ao editar pedido.'));
  }

  return data as EditOrderResult;
}

export async function ajustarEstoqueAtomico(
  params: {
    operationId: string;
    produtoId: string;
    tipo: 'estoque_inicial' | 'entrada' | 'perda' | 'ajuste_manual';
    quantidade: number;
    motivo: string;
    usuario?: string;
    data?: string;
    versaoEsperada?: number | null;
    registrarConferencia?: boolean;
    estoqueCalculadoConferencia?: number;
  },
  client: RpcExecutor = supabase
): Promise<{
  status: string;
  idempotente?: boolean;
  saldo_anterior?: number;
  quantidade_movimentada?: number;
  saldo_posterior?: number;
}> {
  const { data, error } = await client.rpc('rpc_ajustar_estoque_atomico', {
    p_operation_id: params.operationId,
    p_produto_id: params.produtoId,
    p_tipo: params.tipo,
    p_quantidade: params.quantidade,
    p_motivo: params.motivo.trim(),
    p_usuario: params.usuario || null,
    p_data: params.data || getHojeSaoPaulo(),
    p_versao_esperada: params.versaoEsperada ?? null,
    p_registrar_conferencia: params.registrarConferencia ?? false,
    p_estoque_calculado_conferencia: params.estoqueCalculadoConferencia ?? null,
  });

  if (error) {
    throw new Error(extractFriendlyErrorMessage(error.message || 'Erro ao atualizar estoque.'));
  }

  return data as {
    status: string;
    idempotente?: boolean;
    saldo_anterior?: number;
    quantidade_movimentada?: number;
    saldo_posterior?: number;
  };
}

export async function fecharCaixaAtomico(
  params: {
    data: string;
    confirmarSobrescrita?: boolean;
  },
  client: RpcExecutor = supabase
): Promise<VendaDiaria> {
  const { data, error } = await client.rpc('rpc_fechar_caixa_atomico', {
    p_data: params.data,
    p_confirmar_sobrescrita: params.confirmarSobrescrita ?? false,
  });

  if (error) {
    throw new Error(extractFriendlyErrorMessage(error.message || 'Erro ao fechar caixa.'));
  }

  const parsed = data as { caixa: VendaDiaria };
  return parsed.caixa;
}

export async function buscarConferenciaEstoque(
  dataOperacional?: string,
  client: RpcExecutor = supabase
): Promise<ConferenciaEstoqueItem[]> {
  const { data, error } = await client.rpc('rpc_conferencia_estoque', {
    p_data: dataOperacional || getHojeSaoPaulo(),
  });

  if (error) {
    throw new Error(
      extractFriendlyErrorMessage(error.message || 'Erro ao carregar conferência de estoque.')
    );
  }

  return (data as ConferenciaEstoqueItem[]) || [];
}

export async function buscarMovimentacoesEstoque(filtros?: {
  data?: string;
  produtoId?: string;
  tipo?: TipoMovimentacaoEstoque | '';
}): Promise<EstoqueMovimentacao[]> {
  let query = supabase
    .from('estoque_movimentacoes')
    .select('*')
    .order('data_hora', { ascending: false })
    .limit(500);

  if (filtros?.data) {
    query = query.eq('data_operacional', filtros.data);
  }
  if (filtros?.produtoId) {
    query = query.eq('produto_id', filtros.produtoId);
  }
  if (filtros?.tipo) {
    query = query.eq('tipo', filtros.tipo);
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(extractFriendlyErrorMessage(error.message || 'Erro ao carregar movimentações.'));
  }

  return (data as EstoqueMovimentacao[]) || [];
}

export async function buscarAjustesPosFechamento(
  dataInicio: string,
  dataFim: string
): Promise<FinanceiroAjustePosFechamento[]> {
  const { data, error } = await supabase
    .from('financeiro_ajustes_pos_fechamento')
    .select('*')
    .gte('data_caixa_original', dataInicio)
    .lte('data_caixa_original', dataFim)
    .order('data_registro', { ascending: false });

  if (error) {
    // Se a migração ainda não foi aplicada, retorna vazio silenciosamente
    return [];
  }

  return (data as FinanceiroAjustePosFechamento[]) || [];
}
