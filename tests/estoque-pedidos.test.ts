import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  submitOrderWithIdempotency,
  syncPendingOrdersQueue,
  cancelarPedidoAtomico,
  editarPedidoAtomico,
  ajustarEstoqueAtomico,
  buscarConferenciaEstoque,
  fecharCaixaAtomico,
  verificarStatusSistema,
  type RpcExecutor,
} from '../src/lib/orderService';
import {
  clearCartDraft,
  clearOfflineMemoryForTests,
  clearStockOperationId,
  generateUUID,
  getOrCreateStockOperationId,
  getPendingOrders,
  loadCartDraft,
  saveCartDraft,
} from '../src/lib/offlineQueue';
import {
  getDataOperacionalFromISO,
  getHojeSaoPaulo,
  getSaoPauloDayBoundsISO,
} from '../src/lib/timezone';
import type {
  EstoqueMovimentacao,
  FinanceiroAjustePosFechamento,
  Pedido,
  PedidoItem,
  SistemaStatus,
  VendaDiaria,
} from '../src/types/database';

type FakeProduct = { id: string; nome: string; preco: number };
type FakeStockRow = {
  id: string;
  produto_id: string;
  data: string;
  quantidade_inicial: number;
  quantidade_atual: number;
  versao: number;
};
type FakeSaldoRef = {
  produto_id: string;
  data: string;
  quantidade_inicial_original: number;
  saldo_referencia_migracao: number;
  vendas_pre_migracao: number;
};
type FakeStockOpLog = {
  operation_id: string;
  produto_id: string;
  data_operacional: string;
  tipo: string;
  payload_hash: string;
  saldo_anterior: number;
  quantidade_movimentada: number;
  saldo_posterior: number;
  versao_anterior: number;
  versao_nova: number;
  usuario_responsavel: string;
};

/**
 * Simulador transacional fiel à migração v2
 * (supabase/migrations/002_idempotencia_estoque_transacional.sql) e ao rollback v2
 * (supabase/migrations/003_reversao_rollback.sql).
 */
class TransactionalSupabaseV2Simulator {
  produtos = new Map<string, FakeProduct>();
  estoque = new Map<string, FakeStockRow>();
  saldosReferencia = new Map<string, FakeSaldoRef>();
  pedidos = new Map<string, Pedido>();
  pedidoPorClientId = new Map<string, string>();
  pedidoItens = new Map<string, PedidoItem[]>();
  movimentacoes: EstoqueMovimentacao[] = [];
  stockOpsLog = new Map<string, FakeStockOpLog>();
  edicoesLog = new Map<
    string,
    { pedido_id: string; payload_hash: string; diferenca_financeira: number }
  >();
  vendasDiarias = new Map<string, VendaDiaria>();
  ajustesPosFechamento: FinanceiroAjustePosFechamento[] = [];
  seqNumeroPedido = 0;

  // Contexto de autenticação simulada (Supabase Auth JWT)
  authUid: string | null = 'uid-caixa-oficial';
  authRole: 'authenticated' | 'anon' = 'authenticated';
  authEmail: string | null = 'caixa.real@sushijapa.com';

  // Relógio lógico do servidor (America/Sao_Paulo)
  hojeSaoPaulo = '2026-12-08';

  // Controle de versão / manutenção (sistema_controle)
  sistemaControle: SistemaStatus = {
    schema_versao: 2,
    min_frontend_versao: '2.0.0',
    manutencao_ativa: false,
    mensagem: null,
    hoje_sao_paulo: '2026-12-08',
  };

  // Simulação de triggers legados reativados em rollback 003
  rollbackTriggersAtivos = false;
  rpcActiveFlag = false;

  // Hooks de injeção de falha de rede
  failNextBeforeServer = false;
  failNextAfterCommitBeforeResponse = false;
  simulatedDelayMs = 0;

  constructor() {
    this.produtos.set('prod-hot-roll', { id: 'prod-hot-roll', nome: 'Hot Roll', preco: 25.0 });
    this.produtos.set('prod-temaki', { id: 'prod-temaki', nome: 'Temaki Salmão', preco: 32.0 });
    this.produtos.set('prod-refri', { id: 'prod-refri', nome: 'Refrigerante Lata', preco: 8.0 });

    this.setStock('prod-hot-roll', '2026-12-08', 30);
    this.setStock('prod-temaki', '2026-12-08', 10);
    this.setStock('prod-refri', '2026-12-08', 20);
  }

  setStock(produtoId: string, data: string, qtdInicial: number, qtdAtual = qtdInicial) {
    const key = `${data}|${produtoId}`;
    this.estoque.set(key, {
      id: `est-${key}`,
      produto_id: produtoId,
      data,
      quantidade_inicial: qtdInicial,
      quantidade_atual: qtdAtual,
      versao: 1,
    });
  }

  getStockRow(produtoId: string, data = '2026-12-08'): FakeStockRow | undefined {
    return this.estoque.get(`${data}|${produtoId}`);
  }

  getStock(produtoId: string, data = '2026-12-08'): number {
    return this.estoque.get(`${data}|${produtoId}`)?.quantidade_atual ?? 0;
  }

  private sha256(raw: string): string {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  }

  private requireAuthenticatedActor(): string {
    if (!this.authUid || this.authRole !== 'authenticated') {
      throw new Error('UNAUTHORIZED: Autenticação obrigatória para executar esta operação.');
    }
    if (this.sistemaControle.manutencao_ativa) {
      throw new Error('MAINTENANCE_MODE: O sistema está em pausa para manutenção.');
    }
    return this.authEmail || `uid:${this.authUid}`;
  }

  /**
   * Simula a execução da migração 002 sobre dados históricos pré-existentes:
   * - Preenche data_operacional a partir de pedidos.data (America/Sao_Paulo), NUNCA a data de hoje;
   * - Preenche vendas_diarias.fechado_em a partir de created_at original;
   * - Numera pedidos sem colisão;
   * - Captura estoque_saldos_referencia sem inventar movimentações.
   */
  executarMigracao002SobreDadosHistoricos() {
    let maxNum = 0;
    for (const p of this.pedidos.values()) {
      if (p.numero_pedido && p.numero_pedido > maxNum) maxNum = p.numero_pedido;
    }

    const ordenados = Array.from(this.pedidos.values()).sort((a, b) =>
      a.data.localeCompare(b.data)
    );

    for (const p of ordenados) {
      if (!p.data_operacional) {
        p.data_operacional = getDataOperacionalFromISO(p.data);
      }
      if (!p.origem_estoque) {
        p.origem_estoque = 'legado';
      }
      if (p.baixa_estoque_confirmada === undefined) {
        p.baixa_estoque_confirmada = p.origem_estoque === 'rpc_transacional';
      }
      if (!p.numero_pedido) {
        maxNum += 1;
        p.numero_pedido = maxNum;
      }
    }
    this.seqNumeroPedido = maxNum;

    for (const vd of this.vendasDiarias.values()) {
      if (!vd.fechado_em && vd.created_at) {
        vd.fechado_em = vd.created_at;
      }
    }

    // Captura saldo de referência de todos os registros existentes em estoque_dia
    for (const est of this.estoque.values()) {
      const key = `${est.data}|${est.produto_id}`;
      if (this.saldosReferencia.has(key)) continue;

      let vendasPre = 0;
      for (const p of this.pedidos.values()) {
        if (
          p.status === 'finalizado' &&
          p.origem_estoque === 'legado' &&
          p.data_operacional === est.data
        ) {
          for (const it of this.pedidoItens.get(p.id) || []) {
            if (it.produto_id === est.produto_id) vendasPre += it.quantidade;
          }
        }
      }

      this.saldosReferencia.set(key, {
        produto_id: est.produto_id,
        data: est.data,
        quantidade_inicial_original: est.quantidade_inicial,
        saldo_referencia_migracao: est.quantidade_atual,
        vendas_pre_migracao: vendasPre,
      });
    }
  }

  /** Simula tentativa de reativar um pedido cancelado (bloqueado por trigger). */
  tentarReativarPedido(pedidoId: string) {
    const p = this.pedidos.get(pedidoId);
    if (!p) throw new Error('ORDER_NOT_FOUND');
    if (p.status === 'cancelado') {
      throw new Error(
        'INVALID_STATUS_TRANSITION: Não é permitido reativar um pedido já cancelado.'
      );
    }
  }

  /** Simula insert legado direto em pedido_itens (usado no teste de rollback 003). */
  inserirItemLegadoComTriggerRollback(pedidoId: string, produtoId: string, quantidade: number) {
    const p = this.pedidos.get(pedidoId);
    if (!p) throw new Error('ORDER_NOT_FOUND');
    const prod = this.produtos.get(produtoId)!;
    const list = this.pedidoItens.get(pedidoId) || [];
    list.push({
      id: generateUUID(),
      pedido_id: pedidoId,
      produto_id: produtoId,
      produto_nome: prod.nome,
      quantidade,
      preco_unitario: prod.preco,
      subtotal: Number((prod.preco * quantidade).toFixed(2)),
      created_at: new Date().toISOString(),
    });
    this.pedidoItens.set(pedidoId, list);

    // Simula trg_baixar_estoque do 003_reversao_rollback.sql
    if (this.rollbackTriggersAtivos && !this.rpcActiveFlag) {
      const dataOp = p.data_operacional || getDataOperacionalFromISO(p.data);
      const est = this.estoque.get(`${dataOp}|${produtoId}`);
      if (est) {
        if (est.quantidade_atual < quantidade) {
          throw new Error('INSUFFICIENT_STOCK');
        }
        est.quantidade_atual -= quantidade;
        est.versao += 1;
      }
    }
  }

  asRpcClient(): RpcExecutor {
    return {
      rpc: async (fn: string, params: Record<string, unknown> = {}) => {
        if (this.simulatedDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.simulatedDelayMs));
        }

        if (this.failNextBeforeServer) {
          this.failNextBeforeServer = false;
          return { data: null, error: { message: 'TypeError: Failed to fetch' } };
        }

        try {
          let result: unknown;
          this.rpcActiveFlag = true;
          try {
            switch (fn) {
              case 'rpc_status_sistema':
                result = this.rpcStatusSistema();
                break;
              case 'rpc_consultar_pedido_por_client_id':
                result = this.rpcConsultarPedidoPorClientId(params);
                break;
              case 'rpc_criar_pedido_atomico':
                result = this.rpcCriarPedidoAtomico(params);
                break;
              case 'rpc_cancelar_pedido_atomico':
                result = this.rpcCancelarPedidoAtomico(params);
                break;
              case 'rpc_editar_pedido_atomico':
                result = this.rpcEditarPedidoAtomico(params);
                break;
              case 'rpc_ajustar_estoque_atomico':
                result = this.rpcAjustarEstoqueAtomico(params);
                break;
              case 'rpc_conferencia_estoque':
                result = this.rpcConferenciaEstoque(params);
                break;
              case 'rpc_fechar_caixa_atomico':
                result = this.rpcFecharCaixaAtomico(params);
                break;
              default:
                throw new Error(`RPC desconhecida: ${fn}`);
            }
          } finally {
            this.rpcActiveFlag = false;
          }

          if (this.failNextAfterCommitBeforeResponse && fn === 'rpc_criar_pedido_atomico') {
            this.failNextAfterCommitBeforeResponse = false;
            return {
              data: null,
              error: { message: 'NetworkError: connection dropped after commit' },
            };
          }

          return { data: result, error: null };
        } catch (err) {
          return {
            data: null,
            error: { message: err instanceof Error ? err.message : String(err) },
          };
        }
      },
    };
  }

  private rpcStatusSistema(): SistemaStatus {
    if (!this.authUid || this.authRole !== 'authenticated') {
      throw new Error('UNAUTHORIZED: Autenticação obrigatória.');
    }
    return { ...this.sistemaControle, hoje_sao_paulo: this.hojeSaoPaulo };
  }

  private rpcConsultarPedidoPorClientId(params: Record<string, unknown>) {
    this.requireAuthenticatedActor();
    const clientId = String(params.p_client_order_id || '');
    const pedidoId = this.pedidoPorClientId.get(clientId);
    if (!pedidoId) return { encontrado: false };
    return {
      encontrado: true,
      pedido: this.pedidos.get(pedidoId),
      itens: this.pedidoItens.get(pedidoId) || [],
    };
  }

  private rpcCriarPedidoAtomico(params: Record<string, unknown>) {
    // SEMPRE usa ator autenticado do JWT, ignorando params.p_usuario
    const actor = this.requireAuthenticatedActor();
    const clientOrderId = String(params.p_client_order_id || '');
    const clienteNome = String(params.p_cliente_nome || '').trim();
    const formaPagamento = String(params.p_forma_pagamento || 'Dinheiro').trim();
    const observacao = params.p_observacao ? String(params.p_observacao).trim() : null;
    const dataOp = String(params.p_data_operacional || this.hojeSaoPaulo);
    const rawItens = (params.p_itens as Array<{ produto_id: string; quantidade: number }>) || [];

    if (!clientOrderId) throw new Error('INVALID_CLIENT_ORDER_ID: UUID obrigatório.');
    if (!clienteNome) throw new Error('INVALID_CLIENT_NAME: Nome obrigatório.');
    if (rawItens.length === 0) throw new Error('EMPTY_ITEMS: Pedido sem itens.');

    const agg = new Map<string, number>();
    for (const item of rawItens) {
      if (!item.produto_id || !Number.isInteger(item.quantidade) || item.quantidade <= 0) {
        throw new Error('INVALID_ITEM_QUANTITY: Quantidade inválida.');
      }
      agg.set(item.produto_id, (agg.get(item.produto_id) || 0) + item.quantidade);
    }
    const itens = Array.from(agg.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([produto_id, quantidade]) => ({ produto_id, quantidade }));

    const canon = itens.map((i) => `${i.produto_id}:${i.quantidade}`).join('|');
    const payloadHash = this.sha256(
      `CREATE_ORDER||${dataOp}||${clienteNome.toLowerCase()}||${formaPagamento.toLowerCase()}||${(observacao || '').toLowerCase()}||${canon}`
    );

    const existingId = this.pedidoPorClientId.get(clientOrderId);
    if (existingId) {
      const existing = this.pedidos.get(existingId)!;
      if (existing.payload_hash !== payloadHash) {
        throw new Error(
          `CONFLICT_IDEMPOTENCY: Identificador ${clientOrderId} já utilizado com dados diferentes.`
        );
      }
      return {
        status: 'already_exists',
        idempotente: true,
        pedido: existing,
        itens: this.pedidoItens.get(existingId) || [],
      };
    }

    let total = 0;
    for (const item of itens) {
      const prod = this.produtos.get(item.produto_id);
      if (!prod) throw new Error(`PRODUCT_NOT_FOUND: ${item.produto_id}`);
      const est = this.estoque.get(`${dataOp}|${item.produto_id}`);
      if (!est || est.quantidade_atual < item.quantidade) {
        throw new Error(
          `INSUFFICIENT_STOCK: Estoque insuficiente para "${prod.nome}" (disponível: ${est?.quantidade_atual ?? 0}, solicitado: ${item.quantidade}).`
        );
      }
      total = Number((total + prod.preco * item.quantidade).toFixed(2));
    }

    this.seqNumeroPedido += 1;
    const pedidoId = generateUUID();
    const nowIso = new Date().toISOString();

    const pedido: Pedido = {
      id: pedidoId,
      numero_pedido: this.seqNumeroPedido,
      client_order_id: clientOrderId,
      payload_hash: payloadHash,
      cliente_nome: clienteNome,
      total,
      status: 'finalizado',
      data: nowIso,
      data_operacional: dataOp,
      origem_estoque: 'rpc_transacional',
      baixa_estoque_confirmada: true,
      forma_pagamento: formaPagamento,
      observacao,
      devolucao_financeira_pendente: false,
      devolucao_financeira_status: 'nao_aplicavel',
      versao: 1,
      criado_por: actor,
      atualizado_por: actor,
      created_at: nowIso,
    };

    this.pedidos.set(pedidoId, pedido);
    this.pedidoPorClientId.set(clientOrderId, pedidoId);

    const itensCriados: PedidoItem[] = [];
    for (const item of itens) {
      const prod = this.produtos.get(item.produto_id)!;
      const est = this.estoque.get(`${dataOp}|${item.produto_id}`)!;
      const saldoAnterior = est.quantidade_atual;
      const saldoPosterior = saldoAnterior - item.quantidade;
      est.quantidade_atual = saldoPosterior;
      est.versao += 1;

      // Mesmo se triggers de rollback estiverem ativos, rpcActiveFlag = true impede baixa duplicada!
      this.inserirItemLegadoComTriggerRollback(pedidoId, prod.id, item.quantidade);

      itensCriados.push({
        id: generateUUID(),
        pedido_id: pedidoId,
        produto_id: prod.id,
        produto_nome: prod.nome,
        quantidade: item.quantidade,
        preco_unitario: prod.preco,
        subtotal: Number((prod.preco * item.quantidade).toFixed(2)),
        created_at: nowIso,
      });

      this.movimentacoes.push({
        id: generateUUID(),
        data_hora: nowIso,
        data_operacional: dataOp,
        produto_id: prod.id,
        produto_nome: prod.nome,
        tipo: 'venda',
        saldo_anterior: saldoAnterior,
        quantidade_movimentada: -item.quantidade,
        saldo_posterior: saldoPosterior,
        pedido_id: pedidoId,
        pedido_numero: pedido.numero_pedido ?? null,
        usuario_responsavel: actor,
        motivo: `Venda confirmada - Cliente: ${clienteNome}`,
      });
    }

    this.pedidoItens.set(pedidoId, itensCriados);

    return {
      status: 'created',
      idempotente: false,
      pedido,
      itens: itensCriados,
    };
  }

  private rpcCancelarPedidoAtomico(params: Record<string, unknown>) {
    const actor = this.requireAuthenticatedActor();
    const pedidoId = String(params.p_pedido_id || '');
    const motivo = String(params.p_motivo || '').trim();
    const itensPerda =
      (params.p_itens_perda as Array<{ produto_id: string; quantidade_perda: number }>) || [];
    const pagamentoRecebido = Boolean(params.p_pagamento_recebido ?? true);
    const confirmacaoBaixaLegado = params.p_confirmacao_baixa_legado
      ? String(params.p_confirmacao_baixa_legado)
      : null;
    const permitirDataAnterior = Boolean(params.p_permitir_data_anterior ?? false);

    if (!motivo) throw new Error('REASON_REQUIRED: Motivo obrigatório.');
    const pedido = this.pedidos.get(pedidoId);
    if (!pedido) throw new Error('ORDER_NOT_FOUND: Pedido não encontrado.');

    if (pedido.status === 'cancelado') {
      return {
        status: 'already_canceled',
        idempotente: true,
        pedido,
        total_devolvido: 0,
        total_perdido: 0,
        ajuste_pos_fechamento: false,
      };
    }

    const itens = this.pedidoItens.get(pedidoId) || [];

    // Validação integral de p_itens_perda
    for (const lp of itensPerda) {
      if (!lp.produto_id || !Number.isInteger(lp.quantidade_perda) || lp.quantidade_perda < 0) {
        throw new Error('INVALID_LOSS_QUANTITY: Quantidade de perda inválida.');
      }
      if (!itens.some((i) => i.produto_id === lp.produto_id)) {
        throw new Error(
          'INVALID_LOSS_PRODUCT: Produto informado como perda não pertence a este pedido.'
        );
      }
    }

    const dataOp = pedido.data_operacional || getDataOperacionalFromISO(pedido.data);
    const caixaEncerrado = this.vendasDiarias.has(dataOp);

    if ((dataOp < this.hojeSaoPaulo || caixaEncerrado) && !permitirDataAnterior) {
      throw new Error(
        'PAST_OR_CLOSED_DAY_CONFIRMATION_REQUIRED: Confirme explicitamente o cancelamento de data anterior ou caixa encerrado.'
      );
    }

    const temBaixaComprovada =
      pedido.origem_estoque === 'rpc_transacional' &&
      pedido.baixa_estoque_confirmada === true &&
      this.movimentacoes.some((m) => m.pedido_id === pedido.id && m.tipo === 'venda');

    let podeDevolver = false;
    if (temBaixaComprovada) {
      podeDevolver = true;
    } else if (!confirmacaoBaixaLegado) {
      throw new Error(
        'LEGACY_STOCK_VERIFICATION_REQUIRED: Pedido anterior à migração sem baixa comprovada no histórico.'
      );
    } else if (confirmacaoBaixaLegado === 'nao_devolver_sem_baixa') {
      podeDevolver = false;
    } else if (confirmacaoBaixaLegado === 'confirmar_baixa_verificada') {
      podeDevolver = true;
    } else {
      throw new Error('INVALID_LEGACY_CONFIRMATION: Confirmação inválida.');
    }

    const nowIso = new Date().toISOString();
    let totalDevolvido = 0;
    let totalPerdido = 0;

    if (podeDevolver) {
      for (const item of itens) {
        const perda = itensPerda
          .filter((p) => p.produto_id === item.produto_id)
          .reduce((acc, p) => acc + p.quantidade_perda, 0);
        if (perda < 0 || perda > item.quantidade) {
          throw new Error('INVALID_LOSS_QUANTITY: Perda maior que quantidade vendida.');
        }
        const devolver = item.quantidade - perda;
        const est = this.estoque.get(`${dataOp}|${item.produto_id}`);
        if (!est) {
          throw new Error(
            'LEGACY_STOCK_ROW_NOT_FOUND: Não existe registro de estoque para esta data. Não criar estoque artificialmente.'
          );
        }

        const saldoAnterior = est.quantidade_atual;
        if (devolver > 0) {
          est.quantidade_atual += devolver;
          est.versao += 1;
          totalDevolvido += devolver;
          this.movimentacoes.push({
            id: generateUUID(),
            data_hora: nowIso,
            data_operacional: dataOp,
            produto_id: item.produto_id,
            produto_nome: item.produto_nome,
            tipo: 'devolucao',
            saldo_anterior: saldoAnterior,
            quantidade_movimentada: devolver,
            saldo_posterior: est.quantidade_atual,
            pedido_id: pedidoId,
            pedido_numero: pedido.numero_pedido ?? null,
            usuario_responsavel: actor,
            motivo: `Cancelamento de pedido: ${motivo}`,
          });
        }

        if (perda > 0) {
          totalPerdido += perda;
          this.movimentacoes.push({
            id: generateUUID(),
            data_hora: nowIso,
            data_operacional: dataOp,
            produto_id: item.produto_id,
            produto_nome: item.produto_nome,
            tipo: 'perda',
            saldo_anterior: est.quantidade_atual,
            quantidade_movimentada: 0,
            saldo_posterior: est.quantidade_atual,
            pedido_id: pedidoId,
            pedido_numero: pedido.numero_pedido ?? null,
            usuario_responsavel: actor,
            motivo: `Perda em cancelamento: ${motivo}`,
            metadata: { quantidade_perdida: perda },
          });
        }
      }
    }

    pedido.status = 'cancelado';
    pedido.motivo_cancelamento = motivo;
    pedido.tipo_cancelamento = !podeDevolver
      ? 'sem_baixa_legado'
      : totalPerdido === 0
        ? 'devolucao_estoque'
        : totalDevolvido === 0
          ? 'perda'
          : 'misto';
    pedido.cancelado_em = nowIso;
    pedido.cancelado_por = actor;
    pedido.atualizado_por = actor;
    pedido.devolucao_financeira_pendente = pagamentoRecebido && pedido.total > 0;
    pedido.devolucao_financeira_status = pedido.devolucao_financeira_pendente
      ? 'pendente'
      : 'nao_aplicavel';
    pedido.versao = (pedido.versao ?? 1) + 1;

    if (caixaEncerrado) {
      this.ajustesPosFechamento.push({
        id: generateUUID(),
        data_caixa_original: dataOp,
        data_registro: nowIso,
        pedido_id: pedido.id,
        pedido_numero: pedido.numero_pedido ?? null,
        tipo: 'cancelamento_pos_fechamento',
        valor_anterior: pedido.total,
        valor_novo: 0,
        diferenca_financeira: -pedido.total,
        forma_pagamento: pedido.forma_pagamento,
        motivo,
        usuario_responsavel: actor,
      });
    }

    return {
      status: 'canceled',
      idempotente: false,
      pedido,
      total_devolvido: totalDevolvido,
      total_perdido: totalPerdido,
      ajuste_pos_fechamento: caixaEncerrado,
    };
  }

  private rpcEditarPedidoAtomico(params: Record<string, unknown>) {
    const actor = this.requireAuthenticatedActor();
    const pedidoId = String(params.p_pedido_id || '');
    const editRequestId = String(params.p_edit_request_id || '');
    const versaoEsperada = params.p_versao_esperada as number | null | undefined;
    const clienteNome = String(params.p_cliente_nome || '').trim();
    const formaPagamento = String(params.p_forma_pagamento || 'Dinheiro');
    const observacao = params.p_observacao ? String(params.p_observacao).trim() : '';
    const motivo = String(params.p_motivo || '').trim();
    const permitirDataAnterior = Boolean(params.p_permitir_data_anterior ?? false);
    const novosItensRaw =
      (params.p_itens as Array<{ produto_id: string; quantidade: number }>) || [];

    if (versaoEsperada === null || versaoEsperada === undefined) {
      throw new Error('VERSION_REQUIRED: Versão esperada é obrigatória.');
    }
    if (!motivo) throw new Error('REASON_REQUIRED: Motivo obrigatório.');

    const newMap = new Map<string, number>();
    for (const n of novosItensRaw) {
      newMap.set(n.produto_id, (newMap.get(n.produto_id) || 0) + n.quantidade);
    }
    const canonItens = Array.from(newMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([pid, q]) => `${pid}:${q}`)
      .join('|');
    const editHash = this.sha256(
      `EDIT_ORDER||${pedidoId}||${clienteNome.toLowerCase()}||${formaPagamento.toLowerCase()}||${observacao.toLowerCase()}||${motivo.toLowerCase()}||${canonItens}`
    );

    const logHit = this.edicoesLog.get(editRequestId);
    if (logHit) {
      if (logHit.pedido_id !== pedidoId || logHit.payload_hash !== editHash) {
        throw new Error(
          `CONFLICT_IDEMPOTENCY: Identificador de edição ${editRequestId} já utilizado para outro pedido ou com dados diferentes.`
        );
      }
      return {
        status: 'already_applied',
        idempotente: true,
        pedido: this.pedidos.get(pedidoId),
        itens: this.pedidoItens.get(pedidoId) || [],
        diferenca_financeira: logHit.diferenca_financeira,
      };
    }

    const pedido = this.pedidos.get(pedidoId);
    if (!pedido) throw new Error('ORDER_NOT_FOUND: Pedido não encontrado.');
    if (pedido.status === 'cancelado') throw new Error('CANNOT_EDIT_CANCELED: Pedido cancelado.');
    if ((pedido.versao ?? 1) !== versaoEsperada) {
      throw new Error('CONFLICT_VERSION: Este pedido foi alterado por outro usuário.');
    }

    const dataOp = pedido.data_operacional || getDataOperacionalFromISO(pedido.data);
    const caixaEncerrado = this.vendasDiarias.has(dataOp);
    if ((dataOp < this.hojeSaoPaulo || caixaEncerrado) && !permitirDataAnterior) {
      throw new Error(
        'PAST_OR_CLOSED_DAY_CONFIRMATION_REQUIRED: Confirme explicitamente a edição retroativa.'
      );
    }

    const antigos = this.pedidoItens.get(pedidoId) || [];
    const oldMap = new Map<string, number>();
    const precosAntigos = new Map<string, number>();
    for (const a of antigos) {
      oldMap.set(a.produto_id, (oldMap.get(a.produto_id) || 0) + a.quantidade);
      precosAntigos.set(a.produto_id, a.preco_unitario);
    }

    const allProductIds = Array.from(new Set([...oldMap.keys(), ...newMap.keys()])).sort();
    for (const pid of allProductIds) {
      const delta = (newMap.get(pid) || 0) - (oldMap.get(pid) || 0);
      if (delta > 0) {
        const est = this.estoque.get(`${dataOp}|${pid}`);
        const prod = this.produtos.get(pid);
        if (!est || est.quantidade_atual < delta) {
          throw new Error(
            `INSUFFICIENT_STOCK: Estoque insuficiente para "${prod?.nome}" (disponível: ${est?.quantidade_atual ?? 0}, adicional: ${delta}).`
          );
        }
      }
    }

    const nowIso = new Date().toISOString();
    for (const pid of allProductIds) {
      const oldQtd = oldMap.get(pid) || 0;
      const newQtd = newMap.get(pid) || 0;
      const delta = newQtd - oldQtd;
      if (delta === 0) continue;

      const est = this.estoque.get(`${dataOp}|${pid}`);
      if (!est) throw new Error('LEGACY_STOCK_ROW_NOT_FOUND');
      const prod = this.produtos.get(pid)!;
      const saldoAnterior = est.quantidade_atual;
      est.quantidade_atual = saldoAnterior - delta;
      est.versao += 1;

      this.movimentacoes.push({
        id: generateUUID(),
        data_hora: nowIso,
        data_operacional: dataOp,
        produto_id: pid,
        produto_nome: prod.nome,
        tipo: 'edicao',
        saldo_anterior: saldoAnterior,
        quantidade_movimentada: -delta,
        saldo_posterior: est.quantidade_atual,
        pedido_id: pedidoId,
        pedido_numero: pedido.numero_pedido ?? null,
        usuario_responsavel: actor,
        motivo: `Edição (${oldQtd} -> ${newQtd}): ${motivo}`,
      });
    }

    const totalAnterior = pedido.total;
    let totalNovo = 0;
    const itensAtualizados: PedidoItem[] = [];
    for (const [pid, qtd] of newMap.entries()) {
      const prod = this.produtos.get(pid)!;
      const precoUnit = precosAntigos.get(pid) ?? prod.preco;
      const sub = Number((precoUnit * qtd).toFixed(2));
      totalNovo = Number((totalNovo + sub).toFixed(2));
      itensAtualizados.push({
        id: generateUUID(),
        pedido_id: pedidoId,
        produto_id: pid,
        produto_nome: prod.nome,
        quantidade: qtd,
        preco_unitario: precoUnit,
        subtotal: sub,
        created_at: nowIso,
      });
    }

    pedido.cliente_nome = clienteNome;
    pedido.forma_pagamento = formaPagamento;
    if (observacao) pedido.observacao = observacao;
    pedido.total = totalNovo;
    pedido.versao = (pedido.versao ?? 1) + 1;
    pedido.atualizado_por = actor;
    this.pedidoItens.set(pedidoId, itensAtualizados);

    const diffFin = Number((totalNovo - totalAnterior).toFixed(2));
    this.edicoesLog.set(editRequestId, {
      pedido_id: pedidoId,
      payload_hash: editHash,
      diferenca_financeira: diffFin,
    });

    if (caixaEncerrado && diffFin !== 0) {
      this.ajustesPosFechamento.push({
        id: generateUUID(),
        data_caixa_original: dataOp,
        data_registro: nowIso,
        pedido_id: pedido.id,
        pedido_numero: pedido.numero_pedido ?? null,
        tipo: 'edicao_pos_fechamento',
        valor_anterior: totalAnterior,
        valor_novo: totalNovo,
        diferenca_financeira: diffFin,
        forma_pagamento: formaPagamento,
        motivo,
        usuario_responsavel: actor,
      });
    }

    return {
      status: 'updated',
      idempotente: false,
      pedido,
      itens: itensAtualizados,
      total_anterior: totalAnterior,
      total_novo: totalNovo,
      diferenca_financeira: diffFin,
      ajuste_pos_fechamento: caixaEncerrado,
    };
  }

  private rpcAjustarEstoqueAtomico(params: Record<string, unknown>) {
    const actor = this.requireAuthenticatedActor();
    const operationId = String(params.p_operation_id || '');
    const pid = String(params.p_produto_id || '');
    const tipo = String(params.p_tipo || '');
    const qtd = Number(params.p_quantidade);
    const motivo = String(params.p_motivo || '').trim();
    const dataOp = String(params.p_data || this.hojeSaoPaulo);
    const versaoEsperada = params.p_versao_esperada as number | null | undefined;
    const registrarConferencia = Boolean(params.p_registrar_conferencia ?? false);
    const estCalcConf = params.p_estoque_calculado_conferencia as number | null | undefined;

    if (!operationId) throw new Error('INVALID_OPERATION_ID: UUID da operação é obrigatório.');
    if (!motivo) throw new Error('REASON_REQUIRED: Motivo obrigatório.');

    const payloadHash = this.sha256(
      `STOCK_OP||${pid}||${dataOp}||${tipo}||${qtd}||${motivo.toLowerCase()}||${registrarConferencia}||${estCalcConf ?? ''}`
    );

    const existingOp = this.stockOpsLog.get(operationId);
    if (existingOp) {
      if (existingOp.payload_hash !== payloadHash) {
        throw new Error(
          `CONFLICT_IDEMPOTENCY: Identificador de operação ${operationId} já utilizado com dados diferentes.`
        );
      }
      return {
        status: 'already_applied',
        idempotente: true,
        saldo_anterior: existingOp.saldo_anterior,
        quantidade_movimentada: existingOp.quantidade_movimentada,
        saldo_posterior: existingOp.saldo_posterior,
      };
    }

    let est = this.estoque.get(`${dataOp}|${pid}`);
    const existia = Boolean(est);
    if (!est) {
      this.setStock(pid, dataOp, 0, 0);
      est = this.estoque.get(`${dataOp}|${pid}`)!;
    }

    if (tipo === 'ajuste_manual' || registrarConferencia) {
      if (versaoEsperada === null || versaoEsperada === undefined) {
        throw new Error(
          'STOCK_VERSION_REQUIRED: Controle de versão obrigatório para ajuste absoluto/conferência.'
        );
      }
      if (est.versao !== versaoEsperada) {
        throw new Error(
          `CONFLICT_STOCK_VERSION: Estoque alterado por outra venda ou ajuste (versão atual: ${est.versao}, esperada: ${versaoEsperada}).`
        );
      }
    } else if (tipo === 'estoque_inicial' && existia && versaoEsperada != null) {
      if (est.versao !== versaoEsperada) {
        throw new Error('CONFLICT_STOCK_VERSION: Estoque alterado por outra operação.');
      }
    }

    const prod = this.produtos.get(pid)!;
    const saldoAnterior = est.quantidade_atual;
    const versaoAnterior = est.versao;
    let saldoPosterior = saldoAnterior;
    let delta = 0;

    if (tipo === 'estoque_inicial') {
      delta = qtd - est.quantidade_inicial;
      saldoPosterior = saldoAnterior + delta;
      if (saldoPosterior < 0) throw new Error('NEGATIVE_STOCK: Saldo negativo.');
      est.quantidade_inicial = qtd;
    } else if (tipo === 'entrada') {
      if (qtd <= 0) throw new Error('INVALID_QUANTITY');
      delta = qtd;
      saldoPosterior = saldoAnterior + qtd;
    } else if (tipo === 'perda') {
      if (qtd <= 0) throw new Error('INVALID_QUANTITY');
      if (saldoAnterior < qtd) throw new Error('NEGATIVE_STOCK: Perda maior que saldo.');
      delta = -qtd;
      saldoPosterior = saldoAnterior - qtd;
    } else if (tipo === 'ajuste_manual') {
      if (qtd < 0) throw new Error('NEGATIVE_STOCK: Saldo negativo não permitido.');
      saldoPosterior = qtd;
      delta = saldoPosterior - saldoAnterior;
    }

    est.quantidade_atual = saldoPosterior;
    est.versao += 1;

    if (delta !== 0) {
      this.movimentacoes.push({
        id: generateUUID(),
        data_hora: new Date().toISOString(),
        data_operacional: dataOp,
        produto_id: pid,
        produto_nome: prod.nome,
        tipo: tipo as EstoqueMovimentacao['tipo'],
        saldo_anterior: saldoAnterior,
        quantidade_movimentada: delta,
        saldo_posterior: saldoPosterior,
        pedido_id: null,
        pedido_numero: null,
        usuario_responsavel: actor,
        motivo,
      });
    }

    this.stockOpsLog.set(operationId, {
      operation_id: operationId,
      produto_id: pid,
      data_operacional: dataOp,
      tipo,
      payload_hash: payloadHash,
      saldo_anterior: saldoAnterior,
      quantidade_movimentada: delta,
      saldo_posterior: saldoPosterior,
      versao_anterior: versaoAnterior,
      versao_nova: est.versao,
      usuario_responsavel: actor,
    });

    return {
      status: 'updated',
      idempotente: false,
      saldo_anterior: saldoAnterior,
      quantidade_movimentada: delta,
      saldo_posterior: saldoPosterior,
    };
  }

  private rpcConferenciaEstoque(params: Record<string, unknown>) {
    this.requireAuthenticatedActor();
    const dataOp = String(params.p_data || this.hojeSaoPaulo);
    const result = [];
    for (const prod of this.produtos.values()) {
      const key = `${dataOp}|${prod.id}`;
      const est = this.estoque.get(key);
      const ref = this.saldosReferencia.get(key);
      const movs = this.movimentacoes.filter(
        (m) => m.data_operacional === dataOp && m.produto_id === prod.id
      );

      const deltaInicialPos = movs
        .filter((m) => m.tipo === 'estoque_inicial')
        .reduce((a, m) => a + m.quantidade_movimentada, 0);
      const entradas = movs
        .filter((m) => m.tipo === 'entrada')
        .reduce((a, m) => a + m.quantidade_movimentada, 0);
      const vendasPos = movs
        .filter((m) => m.tipo === 'venda' || (m.tipo === 'edicao' && m.quantidade_movimentada < 0))
        .reduce((a, m) => a + Math.abs(m.quantidade_movimentada), 0);
      const devolucoes = movs
        .filter(
          (m) =>
            m.tipo === 'devolucao' ||
            m.tipo === 'cancelamento' ||
            (m.tipo === 'edicao' && m.quantidade_movimentada > 0)
        )
        .reduce((a, m) => a + m.quantidade_movimentada, 0);
      const perdasFisicas = movs
        .filter((m) => m.tipo === 'perda' && m.quantidade_movimentada < 0)
        .reduce((a, m) => a + Math.abs(m.quantidade_movimentada), 0);
      const perdasCancelamento = movs
        .filter((m) => m.tipo === 'perda' && m.quantidade_movimentada === 0)
        .reduce((a, m) => a + Number(m.metadata?.quantidade_perdida || 0), 0);
      const ajustes = movs
        .filter((m) => m.tipo === 'ajuste_manual')
        .reduce((a, m) => a + m.quantidade_movimentada, 0);

      const inicial = est?.quantidade_inicial ?? 0;
      const calculado = ref
        ? ref.saldo_referencia_migracao +
          deltaInicialPos +
          entradas -
          vendasPos +
          devolucoes -
          perdasFisicas +
          ajustes
        : inicial + entradas - vendasPos + devolucoes - perdasFisicas + ajustes;

      result.push({
        produto_id: prod.id,
        produto_nome: prod.nome,
        categoria_nome: 'HOT ROLL',
        estoque_inicial: inicial,
        entradas,
        vendas: (ref?.vendas_pre_migracao ?? 0) + vendasPos,
        devolucoes,
        perdas: perdasFisicas + perdasCancelamento,
        ajustes,
        estoque_calculado: calculado,
        estoque_atual_sistema: est?.quantidade_atual ?? 0,
        estoque_versao: est?.versao ?? 1,
        saldo_referencia_migracao: ref ? ref.saldo_referencia_migracao : null,
      });
    }
    return result;
  }

  private rpcFecharCaixaAtomico(params: Record<string, unknown>) {
    const actor = this.requireAuthenticatedActor();
    const dataOp = String(params.p_data || '');
    const confirmarSobrescrita = Boolean(params.p_confirmar_sobrescrita ?? false);

    if (this.vendasDiarias.has(dataOp) && !confirmarSobrescrita) {
      throw new Error('CASH_REGISTER_ALREADY_CLOSED: Já existe caixa encerrado para esta data.');
    }

    const confirmados = Array.from(this.pedidos.values()).filter(
      (p) => p.data_operacional === dataOp && p.status === 'finalizado'
    );
    const total = Number(confirmados.reduce((a, p) => a + p.total, 0).toFixed(2));
    const nowIso = new Date().toISOString();

    const caixa: VendaDiaria = {
      id: generateUUID(),
      data: dataOp,
      total_pedidos: confirmados.length,
      faturamento_total: total,
      ticket_medio: confirmados.length > 0 ? Number((total / confirmados.length).toFixed(2)) : 0,
      fechado_em: nowIso,
      fechado_por: actor,
      created_at: nowIso,
    };

    this.vendasDiarias.set(dataOp, caixa);
    return { status: 'closed', caixa };
  }
}

// ============================================================================
// BLOCO A: CENÁRIOS ORIGINAIS DE IDEMPOTÊNCIA, REDE, CONCORRÊNCIA E EDIÇÃO
// ============================================================================

test('1. Cliques repetidos em finalizar pedido não duplicam venda nem estoque', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  sim.simulatedDelayMs = 20;
  const clientOrderId = generateUUID();

  const input = {
    clientOrderId,
    userId: 'user-1',
    usuarioLabel: 'caixa.real@sushijapa.com',
    clienteNome: 'Carlos',
    formaPagamento: 'Pix',
    dataOperacional: '2026-12-08',
    itens: [
      { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 5, preco: 25, subtotal: 125 },
    ],
  };

  const [r1, r2, r3] = await Promise.all([
    submitOrderWithIdempotency(input, { client: sim.asRpcClient(), isOnline: () => true }),
    submitOrderWithIdempotency(input, { client: sim.asRpcClient(), isOnline: () => true }),
    submitOrderWithIdempotency(input, { client: sim.asRpcClient(), isOnline: () => true }),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(r3.ok, false);

  const retry = await submitOrderWithIdempotency(input, {
    client: sim.asRpcClient(),
    isOnline: () => true,
  });
  assert.equal(retry.ok, true);
  if (retry.ok) assert.equal(retry.idempotentHit, true);

  assert.equal(sim.pedidos.size, 1);
  assert.equal(sim.getStock('prod-hot-roll'), 25);
});

test('2. Queda de internet durante a venda + reconexão e reenvio com mesmo UUID', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  const clientOrderId = generateUUID();

  const offlineRes = await submitOrderWithIdempotency(
    {
      clientOrderId,
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Bruno',
      formaPagamento: 'Dinheiro',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 3, preco: 25, subtotal: 75 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => false }
  );

  assert.equal(offlineRes.ok, false);
  assert.equal(sim.pedidos.size, 0);
  assert.equal(sim.getStock('prod-hot-roll'), 30);

  const pending = await getPendingOrders('user-1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].client_order_id, clientOrderId);

  const sync = await syncPendingOrdersQueue('user-1', {
    client: sim.asRpcClient(),
    isOnline: () => true,
  });

  assert.equal(sync.confirmados.length, 1);
  assert.equal(sync.aindaPendentes, 0);
  assert.equal(sim.pedidos.size, 1);
  assert.equal(sim.getStock('prod-hot-roll'), 27);
});

test('3. Queda de internet APÓS Supabase gravar a venda, antes de retornar confirmação', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  sim.failNextAfterCommitBeforeResponse = true;
  const clientOrderId = generateUUID();

  const attempt1 = await submitOrderWithIdempotency(
    {
      clientOrderId,
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Fernanda',
      formaPagamento: 'Cartão de Crédito',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 4, preco: 25, subtotal: 100 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );

  assert.equal(attempt1.ok, false);
  assert.equal(sim.pedidos.size, 1);
  assert.equal(sim.getStock('prod-hot-roll'), 26);

  const sync = await syncPendingOrdersQueue('user-1', {
    client: sim.asRpcClient(),
    isOnline: () => true,
  });

  assert.equal(sync.confirmados.length, 1);
  assert.equal(sync.aindaPendentes, 0);
  assert.equal(sim.pedidos.size, 1);
  assert.equal(sim.getStock('prod-hot-roll'), 26);
});

test('4. Atualização do navegador (F5) preserva carrinho e UUID + vendas simultâneas respeitam saldo', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  const uuid = generateUUID();

  await saveCartDraft({
    user_id: 'user-f5',
    client_order_id: uuid,
    cliente_nome: 'Mariana',
    forma_pagamento: 'Pix',
    itens: [
      { produto_id: 'prod-temaki', nome: 'Temaki Salmão', quantidade: 2, preco: 32, subtotal: 64 },
    ],
    updated_at: new Date().toISOString(),
  });
  const restored = await loadCartDraft('user-f5');
  assert.equal(restored?.client_order_id, uuid);
  await clearCartDraft('user-f5');

  const [devA, devB] = await Promise.all([
    submitOrderWithIdempotency(
      {
        clientOrderId: generateUUID(),
        userId: 'device-A',
        usuarioLabel: 'caixa1@sushijapa.com',
        clienteNome: 'Cliente A',
        formaPagamento: 'Pix',
        dataOperacional: '2026-12-08',
        itens: [
          { produto_id: 'prod-temaki', nome: 'Temaki Salmão', quantidade: 6, preco: 32, subtotal: 192 },
        ],
      },
      { client: sim.asRpcClient(), isOnline: () => true }
    ),
    submitOrderWithIdempotency(
      {
        clientOrderId: generateUUID(),
        userId: 'device-B',
        usuarioLabel: 'caixa2@sushijapa.com',
        clienteNome: 'Cliente B',
        formaPagamento: 'Dinheiro',
        dataOperacional: '2026-12-08',
        itens: [
          { produto_id: 'prod-temaki', nome: 'Temaki Salmão', quantidade: 6, preco: 32, subtotal: 192 },
        ],
      },
      { client: sim.asRpcClient(), isOnline: () => true }
    ),
  ]);

  assert.equal([devA, devB].filter((r) => r.ok).length, 1);
  assert.equal(sim.getStock('prod-temaki'), 4);
});

test('5. Cancelamento devolve estoque (30->25->30), é idempotente e edição movimenta só delta (5->3->7)', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  const sale = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'João',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 5, preco: 25, subtotal: 125 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(sale.ok, true);
  assert.equal(sim.getStock('prod-hot-roll'), 25);
  if (!sale.ok) return;

  // Edita 5 -> 3 (devolve 2 -> 27)
  const editReq = generateUUID();
  const e1 = await editarPedidoAtomico(
    {
      pedidoId: sale.pedido.id,
      editRequestId: editReq,
      versaoEsperada: 1,
      clienteNome: 'João',
      formaPagamento: 'Pix',
      itens: [{ produto_id: 'prod-hot-roll', quantidade: 3 }],
      motivo: 'Reduziu para 3',
    },
    sim.asRpcClient()
  );
  assert.equal(e1.diferenca_financeira, -50);
  assert.equal(sim.getStock('prod-hot-roll'), 27);

  // Edita 3 -> 7 (desconta 4 -> 23)
  const e2 = await editarPedidoAtomico(
    {
      pedidoId: sale.pedido.id,
      editRequestId: generateUUID(),
      versaoEsperada: 2,
      clienteNome: 'João',
      formaPagamento: 'Pix',
      itens: [{ produto_id: 'prod-hot-roll', quantidade: 7 }],
      motivo: 'Aumentou para 7',
    },
    sim.asRpcClient()
  );
  assert.equal(e2.diferenca_financeira, 100);
  assert.equal(sim.getStock('prod-hot-roll'), 23);

  // Cancela -> devolve 7 -> volta para 30
  const c1 = await cancelarPedidoAtomico(
    { pedidoId: sale.pedido.id, motivo: 'Cancelou', pagamentoRecebido: true },
    sim.asRpcClient()
  );
  assert.equal(c1.total_devolvido, 7);
  assert.equal(sim.getStock('prod-hot-roll'), 30);

  // Cancela repetido -> permanece 30!
  const c2 = await cancelarPedidoAtomico(
    { pedidoId: sale.pedido.id, motivo: 'Repetido', pagamentoRecebido: true },
    sim.asRpcClient()
  );
  assert.equal(c2.idempotente, true);
  assert.equal(sim.getStock('prod-hot-roll'), 30);
});

// ============================================================================
// BLOCO B: OS 12 NOVOS CENÁRIOS OBRIGATÓRIOS DA REVISÃO CRÍTICA
// ============================================================================

test('6. [Revisão #1] Preservação das datas históricas de todos os pedidos e caixas antigos na migração', async () => {
  const sim = new TransactionalSupabaseV2Simulator();
  sim.hojeSaoPaulo = '2026-12-08';

  // Pedidos históricos antigos sem data_operacional (incluindo pedido após 21h BRT!)
  const pDia1: Pedido = {
    id: 'hist-1',
    cliente_nome: 'Histórico Maio',
    total: 50,
    status: 'finalizado',
    data: '2026-05-20T22:00:00.000Z', // 19:00 BRT de 20/05/2026
    forma_pagamento: 'Pix',
    observacao: null,
    created_at: '2026-05-20T22:00:00.000Z',
  };
  const pDia2Pos21h: Pedido = {
    id: 'hist-2',
    cliente_nome: 'Histórico Pós-21h',
    total: 75,
    status: 'finalizado',
    data: '2026-05-27T01:30:00.000Z', // 22:30 BRT de 26/05/2026!
    forma_pagamento: 'Dinheiro',
    observacao: null,
    created_at: '2026-05-27T01:30:00.000Z',
  };
  sim.pedidos.set(pDia1.id, pDia1);
  sim.pedidos.set(pDia2Pos21h.id, pDia2Pos21h);

  // Caixa antigo sem fechado_em
  sim.vendasDiarias.set('2026-05-20', {
    id: 'vd-1',
    data: '2026-05-20',
    total_pedidos: 1,
    faturamento_total: 50,
    ticket_medio: 50,
    created_at: '2026-05-21T02:10:00.000Z',
  });

  sim.executarMigracao002SobreDadosHistoricos();

  // NENHUM pedido antigo recebeu a data da migração (2026-12-08)!
  assert.equal(sim.pedidos.get('hist-1')?.data_operacional, '2026-05-20');
  assert.equal(sim.pedidos.get('hist-2')?.data_operacional, '2026-05-26');
  assert.equal(sim.pedidos.get('hist-1')?.origem_estoque, 'legado');
  assert.equal(sim.pedidos.get('hist-1')?.numero_pedido, 1);
  assert.equal(sim.pedidos.get('hist-2')?.numero_pedido, 2);

  // Caixa antigo preservou created_at original em fechado_em (nunca horário da migração!)
  assert.equal(sim.vendasDiarias.get('2026-05-20')?.fechado_em, '2026-05-21T02:10:00.000Z');
});

test('7. [Revisão #3] Reenvio duplicado de entrada de estoque (idempotência por operation_id e rejeição de conflito)', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  const opId = await getOrCreateStockOperationId('user-1', 'entrada:prod-hot-roll');
  const first = await ajustarEstoqueAtomico(
    {
      operationId: opId,
      produtoId: 'prod-hot-roll',
      tipo: 'entrada',
      quantidade: 15,
      motivo: 'Reposição fornecedor',
      data: '2026-12-08',
    },
    sim.asRpcClient()
  );
  assert.equal(first.status, 'updated');
  assert.equal(sim.getStock('prod-hot-roll'), 45); // 30 + 15

  // Simula oscilação da internet: mesmo operation_id é reenviado com os mesmos dados
  const sameOpId = await getOrCreateStockOperationId('user-1', 'entrada:prod-hot-roll');
  assert.equal(sameOpId, opId);

  const duplicate = await ajustarEstoqueAtomico(
    {
      operationId: sameOpId,
      produtoId: 'prod-hot-roll',
      tipo: 'entrada',
      quantidade: 15,
      motivo: 'Reposição fornecedor',
      data: '2026-12-08',
    },
    sim.asRpcClient()
  );
  assert.equal(duplicate.status, 'already_applied');
  assert.equal(duplicate.idempotente, true);
  assert.equal(sim.getStock('prod-hot-roll'), 45); // NÃO virou 60!

  // Mesmo operation_id com quantidade diferente -> REJEITADO!
  await assert.rejects(
    () =>
      ajustarEstoqueAtomico(
        {
          operationId: opId,
          produtoId: 'prod-hot-roll',
          tipo: 'entrada',
          quantidade: 99,
          motivo: 'Reposição fornecedor',
          data: '2026-12-08',
        },
        sim.asRpcClient()
      ),
    /dados diferentes/i
  );
  await clearStockOperationId('user-1', 'entrada:prod-hot-roll');
});

test('8. [Revisão #3] Reenvio duplicado de perdas não desconta estoque duas vezes', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  const opId = await getOrCreateStockOperationId('user-1', 'perda:prod-hot-roll');

  const p1 = await ajustarEstoqueAtomico(
    {
      operationId: opId,
      produtoId: 'prod-hot-roll',
      tipo: 'perda',
      quantidade: 3,
      motivo: 'Unidades queimadas na fritadeira',
      data: '2026-12-08',
    },
    sim.asRpcClient()
  );
  assert.equal(p1.status, 'updated');
  assert.equal(sim.getStock('prod-hot-roll'), 27);

  // Reenvio duplicado da mesma perda
  const p2 = await ajustarEstoqueAtomico(
    {
      operationId: opId,
      produtoId: 'prod-hot-roll',
      tipo: 'perda',
      quantidade: 3,
      motivo: 'Unidades queimadas na fritadeira',
      data: '2026-12-08',
    },
    sim.asRpcClient()
  );
  assert.equal(p2.idempotente, true);
  assert.equal(sim.getStock('prod-hot-roll'), 27); // Permanece 27 (nunca 24!)
});

test('9. [Revisão #3] Ajustes simultâneos / controle de versão impedem sobrescrever venda ocorrida após leitura', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  // Dispositivo A lê estoque: saldo = 30, versao = 1
  const versaoLida = sim.getStockRow('prod-hot-roll')!.versao;
  assert.equal(versaoLida, 1);

  // Enquanto isso, uma venda no Caixa vende 5 unidades -> saldo = 25, versao = 2
  const sale = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-caixa',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Cliente Simultâneo',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 5, preco: 25, subtotal: 125 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(sale.ok, true);
  assert.equal(sim.getStock('prod-hot-roll'), 25);
  assert.equal(sim.getStockRow('prod-hot-roll')!.versao, 2);

  // Dispositivo A tenta salvar ajuste absoluto usando versaoEsperada = 1 -> REJEITADO!
  await assert.rejects(
    () =>
      ajustarEstoqueAtomico(
        {
          operationId: generateUUID(),
          produtoId: 'prod-hot-roll',
          tipo: 'ajuste_manual',
          quantidade: 28,
          motivo: 'Contagem desatualizada',
          data: '2026-12-08',
          versaoEsperada: versaoLida,
          registrarConferencia: true,
          estoqueCalculadoConferencia: 30,
        },
        sim.asRpcClient()
      ),
    /alterado por outra venda/i
  );

  // Estoque NÃO foi sobrescrito: continua 25!
  assert.equal(sim.getStock('prod-hot-roll'), 25);
});

test('10. [Revisão #2] Acesso anônimo às RPCs críticas é bloqueado com UNAUTHORIZED', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  sim.authUid = null;
  sim.authRole = 'anon';
  sim.authEmail = null;

  const orderRes = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'anon',
      usuarioLabel: 'anon',
      clienteNome: 'Invasor',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 1, preco: 25, subtotal: 25 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(orderRes.ok, false);
  if (!orderRes.ok) assert.equal(orderRes.errorType, 'unauthorized');

  await assert.rejects(
    () =>
      ajustarEstoqueAtomico(
        {
          operationId: generateUUID(),
          produtoId: 'prod-hot-roll',
          tipo: 'entrada',
          quantidade: 5,
          motivo: 'Tentativa anônima',
          data: '2026-12-08',
        },
        sim.asRpcClient()
      ),
    /autenticação obrigatória/i
  );

  await assert.rejects(
    () => buscarConferenciaEstoque('2026-12-08', sim.asRpcClient()),
    /autenticação obrigatória/i
  );

  await assert.rejects(
    () => fecharCaixaAtomico({ data: '2026-12-08' }, sim.asRpcClient()),
    /autenticação obrigatória/i
  );
});

test('11. [Revisão #2] Manipulação de p_usuario é ignorada e identidade confiável do JWT é gravada', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  sim.authEmail = 'operador.jwt@sushijapa.com';

  const res = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'usuario.falsificado@atacante.com',
      clienteNome: 'Cliente Real',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 2, preco: 25, subtotal: 50 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );

  assert.equal(res.ok, true);
  if (!res.ok) return;

  // Banco ignorou o parâmetro p_usuario falsificado e gravou o e-mail confiável do JWT!
  assert.equal(res.pedido.criado_por, 'operador.jwt@sushijapa.com');
  assert.equal(sim.movimentacoes[0].usuario_responsavel, 'operador.jwt@sushijapa.com');

  await cancelarPedidoAtomico(
    {
      pedidoId: res.pedido.id,
      motivo: 'Teste auditoria JWT',
      usuario: 'outro.falso@atacante.com',
      pagamentoRecebido: true,
    },
    sim.asRpcClient()
  );

  const cancelado = sim.pedidos.get(res.pedido.id)!;
  assert.equal(cancelado.cancelado_por, 'operador.jwt@sushijapa.com');
});

test('12. [Revisão #4] Cancelamento de pedidos antigos (legado) sem baixa comprovada não cria estoque artificial', async () => {
  const sim = new TransactionalSupabaseV2Simulator();
  const legadoId = generateUUID();
  sim.pedidos.set(legadoId, {
    id: legadoId,
    cliente_nome: 'Cliente Antigo',
    total: 50,
    status: 'finalizado',
    data: '2026-12-08T15:00:00.000Z',
    data_operacional: '2026-12-08',
    origem_estoque: 'legado',
    baixa_estoque_confirmada: false,
    forma_pagamento: 'Dinheiro',
    observacao: null,
    versao: 1,
    created_at: '2026-12-08T15:00:00.000Z',
  });
  sim.pedidoItens.set(legadoId, [
    {
      id: generateUUID(),
      pedido_id: legadoId,
      produto_id: 'prod-hot-roll',
      produto_nome: 'Hot Roll',
      quantidade: 2,
      preco_unitario: 25,
      subtotal: 50,
      created_at: '2026-12-08T15:00:00.000Z',
    },
  ]);

  // 1) Sem confirmação de verificação legado -> BLOQUEADO!
  await assert.rejects(
    () =>
      cancelarPedidoAtomico(
        { pedidoId: legadoId, motivo: 'Cancelar antigo', pagamentoRecebido: true },
        sim.asRpcClient()
      ),
    /anterior à migração/i
  );
  assert.equal(sim.getStock('prod-hot-roll'), 30);

  // 2) Cancelando com 'nao_devolver_sem_baixa' -> cancela sem inflar estoque (permanece 30)!
  const cancelRes = await cancelarPedidoAtomico(
    {
      pedidoId: legadoId,
      motivo: 'Pedido legado sem baixa original',
      pagamentoRecebido: true,
      confirmacaoBaixaLegado: 'nao_devolver_sem_baixa',
    },
    sim.asRpcClient()
  );
  assert.equal(cancelRes.status, 'canceled');
  assert.equal(cancelRes.total_devolvido, 0);
  assert.equal(sim.getStock('prod-hot-roll'), 30);
  assert.equal(cancelRes.pedido.tipo_cancelamento, 'sem_baixa_legado');
});

test('13. [Revisão #5] Migração no meio de um expediente mantém conferência exata via saldo de referência', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  // Expediente começou com 30 Hot Rolls. Antes da migração, sistema antigo vendeu 10 -> saldo = 20
  sim.setStock('prod-hot-roll', '2026-12-08', 30, 20);
  const pedidoPreId = generateUUID();
  sim.pedidos.set(pedidoPreId, {
    id: pedidoPreId,
    cliente_nome: 'Venda Pré-Migração',
    total: 250,
    status: 'finalizado',
    data: '2026-12-08T21:00:00.000Z', // 18:00 BRT
    forma_pagamento: 'Pix',
    observacao: null,
    created_at: '2026-12-08T21:00:00.000Z',
  });
  sim.pedidoItens.set(pedidoPreId, [
    {
      id: generateUUID(),
      pedido_id: pedidoPreId,
      produto_id: 'prod-hot-roll',
      produto_nome: 'Hot Roll',
      quantidade: 10,
      preco_unitario: 25,
      subtotal: 250,
      created_at: '2026-12-08T21:00:00.000Z',
    },
  ]);

  // Executa migração 002 às 19:00 no meio do expediente (captura saldo_referencia = 20, vendas_pre = 10)
  sim.executarMigracao002SobreDadosHistoricos();
  assert.equal(sim.movimentacoes.length, 0); // NÃO inventou movimentações históricas!

  // Após a migração, realiza nova venda de 2 unidades pela RPC -> saldo = 18
  const posVenda = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Venda Pós-Migração',
      formaPagamento: 'Dinheiro',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 2, preco: 25, subtotal: 50 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(posVenda.ok, true);
  assert.equal(sim.getStock('prod-hot-roll'), 18);

  // Conferência de estoque considera vendas pré (10) + pós (2) = 12 e calculado (18) == sistema (18)!
  const conf = await buscarConferenciaEstoque('2026-12-08', sim.asRpcClient());
  const hr = conf.find((c) => c.produto_id === 'prod-hot-roll')!;
  assert.equal(hr.estoque_inicial, 30);
  assert.equal(hr.saldo_referencia_migracao, 20);
  assert.equal(hr.vendas, 12);
  assert.equal(hr.estoque_calculado, 18);
  assert.equal(hr.estoque_atual_sistema, 18);
});

test('14. [Revisão #10] Vendas após as 21h (America/Sao_Paulo) baixam e reportam na data operacional correta', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  // 22:45 BRT do dia 08/12/2026 corresponde a 01:45 UTC do dia 09/12/2026!
  const timestampPos21h = '2026-12-09T01:45:00.000Z';
  const dataOpBrt = getHojeSaoPaulo(new Date(timestampPos21h));
  assert.equal(dataOpBrt, '2026-12-08');

  const { startISO, endISO } = getSaoPauloDayBoundsISO('2026-12-08');
  assert.ok(timestampPos21h >= startISO && timestampPos21h <= endISO);

  const venda = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Cliente 22h45',
      formaPagamento: 'Pix',
      dataOperacional: dataOpBrt,
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 3, preco: 25, subtotal: 75 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );

  assert.equal(venda.ok, true);
  assert.equal(sim.getStock('prod-hot-roll', '2026-12-08'), 27);
});

test('15. [Revisão #4 & #8] Cancelamento em data posterior / caixa encerrado preserva vendas_diarias e registra ajuste pós-fechamento', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();
  sim.hojeSaoPaulo = '2026-12-08';

  const venda = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Cliente Ontem',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 4, preco: 25, subtotal: 100 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(venda.ok, true);
  if (!venda.ok) return;

  // Fecha caixa do dia 08/12
  const caixaFechado = await fecharCaixaAtomico({ data: '2026-12-08' }, sim.asRpcClient());
  assert.equal(caixaFechado.faturamento_total, 100);

  // Avança para o dia seguinte (09/12) e cria estoque do dia 09
  sim.hojeSaoPaulo = '2026-12-09';
  sim.setStock('prod-hot-roll', '2026-12-09', 40);

  // Tenta cancelar o pedido de 08/12 SEM confirmação retroativa -> BLOQUEADO!
  await assert.rejects(
    () =>
      cancelarPedidoAtomico(
        { pedidoId: venda.pedido.id, motivo: 'Estorno dia seguinte', pagamentoRecebido: true },
        sim.asRpcClient()
      ),
    /data anterior ou caixa encerrado/i
  );

  // Cancela COM confirmação retroativa explícita -> preserva caixa encerrado, registra ajuste pós-fechamento e NÃO altera estoque de hoje (09/12)!
  const cancelRes = await cancelarPedidoAtomico(
    {
      pedidoId: venda.pedido.id,
      motivo: 'Cliente contestou cobrança no dia seguinte',
      pagamentoRecebido: true,
      permitirDataAnterior: true,
    },
    sim.asRpcClient()
  );
  assert.equal(cancelRes.status, 'canceled');
  assert.equal(cancelRes.ajuste_pos_fechamento, true);

  // Caixa encerrado de 08/12 preservado intacto (R$ 100,00)!
  assert.equal(sim.vendasDiarias.get('2026-12-08')?.faturamento_total, 100);
  // Estoque físico de hoje (09/12) intacto (40)!
  assert.equal(sim.getStock('prod-hot-roll', '2026-12-09'), 40);
  // Ajuste pós-fechamento auditado corretamente (-100,00)!
  assert.equal(sim.ajustesPosFechamento.length, 1);
  assert.equal(sim.ajustesPosFechamento[0].diferenca_financeira, -100);
});

test('16. [Revisão #7 & #9] Compatibilidade frontend x banco, validação de perda, edit_request_id e bloqueio de reativação', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  // 1) Compatibilidade de versão frontend x banco
  const statusOk = await verificarStatusSistema(sim.asRpcClient());
  assert.equal(statusOk?.frontendCompativel, true);

  sim.sistemaControle.min_frontend_versao = '3.0.0';
  const statusOutdated = await verificarStatusSistema(sim.asRpcClient());
  assert.equal(statusOutdated?.frontendCompativel, false);
  sim.sistemaControle.min_frontend_versao = '2.0.0';

  // 2) Modo manutenção bloqueia novas vendas
  sim.sistemaControle.manutencao_ativa = true;
  const maintRes = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Teste Manutenção',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 1, preco: 25, subtotal: 25 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(maintRes.ok, false);
  if (!maintRes.ok) assert.equal(maintRes.errorType, 'maintenance');
  sim.sistemaControle.manutencao_ativa = false;

  // 3) Validação de p_itens_perda com produto que NÃO pertence ao pedido
  const sale = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Cliente Validação',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 2, preco: 25, subtotal: 50 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(sale.ok, true);
  if (!sale.ok) return;

  await assert.rejects(
    () =>
      cancelarPedidoAtomico(
        {
          pedidoId: sale.pedido.id,
          motivo: 'Perda produto inválido',
          itensPerda: [{ produto_id: 'prod-refri', quantidade_perda: 1 }], // prod-refri não está no pedido!
          pagamentoRecebido: true,
        },
        sim.asRpcClient()
      ),
    /não pertence a este pedido/i
  );

  // 4) edit_request_id reutilizado com payload diferente é rejeitado
  const editReqId = generateUUID();
  await editarPedidoAtomico(
    {
      pedidoId: sale.pedido.id,
      editRequestId: editReqId,
      versaoEsperada: 1,
      clienteNome: 'Cliente Validação',
      formaPagamento: 'Pix',
      itens: [{ produto_id: 'prod-hot-roll', quantidade: 3 }],
      motivo: 'Aumentou 1',
    },
    sim.asRpcClient()
  );

  await assert.rejects(
    () =>
      editarPedidoAtomico(
        {
          pedidoId: sale.pedido.id,
          editRequestId: editReqId,
          versaoEsperada: 2,
          clienteNome: 'Cliente Validação',
          formaPagamento: 'Pix',
          itens: [{ produto_id: 'prod-hot-roll', quantidade: 4 }], // payload diferente!
          motivo: 'Tentativa conflito',
        },
        sim.asRpcClient()
      ),
    /outro pedido ou com dados diferentes/i
  );

  // 5) Reativação de pedido cancelado é bloqueada
  await cancelarPedidoAtomico(
    { pedidoId: sale.pedido.id, motivo: 'Cancelar final', pagamentoRecebido: true },
    sim.asRpcClient()
  );
  assert.throws(() => sim.tentarReativarPedido(sale.pedido.id), /reativar um pedido já cancelado/i);
});

test('17. [Revisão #9] Reversão da atualização (rollback 003) não gera baixa duplicada e preserva todos os registros', async () => {
  await clearOfflineMemoryForTests();
  const sim = new TransactionalSupabaseV2Simulator();

  // 1) Pedido feito ANTES do rollback pela nova RPC
  const pedPosAtualizacao = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Pedido Novo Preservado',
      formaPagamento: 'Pix',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 5, preco: 25, subtotal: 125 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(pedPosAtualizacao.ok, true);
  assert.equal(sim.getStock('prod-hot-roll'), 25);

  // 2) Ativa triggers de rollback (003_reversao_rollback.sql)
  sim.rollbackTriggersAtivos = true;

  // 3) Se uma aba com o frontend novo ainda chamar a RPC durante a transição, NÃO há baixa duplicada!
  const pedTransicao = await submitOrderWithIdempotency(
    {
      clientOrderId: generateUUID(),
      userId: 'user-1',
      usuarioLabel: 'caixa.real@sushijapa.com',
      clienteNome: 'Pedido Em Transição',
      formaPagamento: 'Dinheiro',
      dataOperacional: '2026-12-08',
      itens: [
        { produto_id: 'prod-hot-roll', nome: 'Hot Roll', quantidade: 2, preco: 25, subtotal: 50 },
      ],
    },
    { client: sim.asRpcClient(), isOnline: () => true }
  );
  assert.equal(pedTransicao.ok, true);
  assert.equal(sim.getStock('prod-hot-roll'), 23); // 25 - 2 = 23 (nunca 21!)

  // 4) Quando o frontend antigo (revertido) insere diretamente em pedido_itens, o trigger baixa 1 vez!
  const pedLegadoRollbackId = generateUUID();
  sim.pedidos.set(pedLegadoRollbackId, {
    id: pedLegadoRollbackId,
    cliente_nome: 'Pedido Após Rollback',
    total: 50,
    status: 'finalizado',
    data: '2026-12-09T01:20:00.000Z', // 22:20 BRT de 08/12!
    data_operacional: '2026-12-08',
    forma_pagamento: 'Pix',
    observacao: null,
    created_at: '2026-12-09T01:20:00.000Z',
  });
  sim.inserirItemLegadoComTriggerRollback(pedLegadoRollbackId, 'prod-hot-roll', 3);
  assert.equal(sim.getStock('prod-hot-roll'), 20); // 23 - 3 = 20

  // Todos os pedidos e movimentações registrados antes do rollback permanecem preservados!
  assert.equal(sim.pedidos.size, 3);
  assert.ok(sim.movimentacoes.length >= 2);
});
