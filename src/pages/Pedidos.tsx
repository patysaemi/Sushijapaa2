import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import {
  cancelarPedidoAtomico,
  editarPedidoAtomico,
  marcarDevolucaoFinanceira,
} from '../lib/orderService';
import { generateUUID } from '../lib/offlineQueue';
import {
  formatDateBRSaoPaulo,
  formatDateTimeSaoPaulo,
  formatTimeSaoPaulo,
  getDataOperacionalFromISO,
  getHojeSaoPaulo,
  getSaoPauloDayBoundsISO,
} from '../lib/timezone';
import {
  Eye,
  Printer,
  Trash2,
  X,
  Edit2,
  Plus,
  Minus,
  AlertTriangle,
  CheckCircle2,
  Calendar,
  Filter,
  RotateCcw,
} from 'lucide-react';
import type {
  ConfirmacaoBaixaLegado,
  Pedido,
  PedidoItem,
  Produto,
} from '../types/database';

type StatusFiltro = 'todos' | 'finalizado' | 'cancelado' | 'aberto';

type EditableItem = {
  produto_id: string;
  produto_nome: string;
  quantidade: number;
  quantidade_original: number;
  preco_unitario: number;
};

export default function Pedidos() {
  const { user } = useAuth();
  const usuarioLabel = user?.email || 'operador';

  const [dataFiltro, setDataFiltro] = useState<string>(() => getHojeSaoPaulo());
  const [statusFiltro, setStatusFiltro] = useState<StatusFiltro>('todos');
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [loading, setLoading] = useState(true);

  // Modal Visualização
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [pedidoSelecionado, setPedidoSelecionado] = useState<Pedido | null>(null);
  const [itensPedido, setItensPedido] = useState<PedidoItem[]>([]);
  const [loadingItens, setLoadingItens] = useState(false);

  // Modal Cancelamento / Exclusão Segura
  const [cancelModalPedido, setCancelModalPedido] = useState<Pedido | null>(null);
  const [cancelItens, setCancelItens] = useState<PedidoItem[]>([]);
  const [cancelPerdas, setCancelPerdas] = useState<Record<string, number>>({});
  const [cancelMotivo, setCancelMotivo] = useState('');
  const [cancelPagamentoRecebido, setCancelPagamentoRecebido] = useState(true);
  const [cancelObsFinanceira, setCancelObsFinanceira] = useState('');
  const [cancelConfirmado, setCancelConfirmado] = useState(false);
  const [cancelLegadoModo, setCancelLegadoModo] =
    useState<ConfirmacaoBaixaLegado>('nao_devolver_sem_baixa');
  const [cancelCaixaEncerrado, setCancelCaixaEncerrado] = useState(false);
  const [cancelDataAnterior, setCancelDataAnterior] = useState(false);
  const [cancelPermitirRetroativo, setCancelPermitirRetroativo] = useState(false);
  const [cancelProcessando, setCancelProcessando] = useState(false);
  const cancelLockRef = useRef(false);

  // Modal Edição de Pedido
  const [editModalPedido, setEditModalPedido] = useState<Pedido | null>(null);
  const [editRequestId, setEditRequestId] = useState<string>('');
  const [editClienteNome, setEditClienteNome] = useState('');
  const [editFormaPagamento, setEditFormaPagamento] = useState('Dinheiro');
  const [editObservacao, setEditObservacao] = useState('');
  const [editMotivo, setEditMotivo] = useState('');
  const [editItens, setEditItens] = useState<EditableItem[]>([]);
  const [editCaixaEncerrado, setEditCaixaEncerrado] = useState(false);
  const [editDataAnterior, setEditDataAnterior] = useState(false);
  const [editPermitirRetroativo, setEditPermitirRetroativo] = useState(false);
  const [produtosDisponiveis, setProdutosDisponiveis] = useState<
    Array<Produto & { estoque_atual: number }>
  >([]);
  const [novoProdutoId, setNovoProdutoId] = useState('');
  const [editProcessando, setEditProcessando] = useState(false);
  const editLockRef = useRef(false);

  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const fetchPedidos = useCallback(async () => {
    setLoading(true);
    const { startISO, endISO } = getSaoPauloDayBoundsISO(dataFiltro);

    let query = supabase
      .from('pedidos')
      .select('*')
      .gte('data', startISO)
      .lte('data', endISO)
      .order('data', { ascending: false });

    if (statusFiltro !== 'todos') {
      query = query.eq('status', statusFiltro);
    }

    const { data, error } = await query;
    if (error) {
      console.error('Erro ao buscar pedidos:', error);
    }
    if (data) setPedidos(data as Pedido[]);
    setLoading(false);
  }, [dataFiltro, statusFiltro]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void fetchPedidos();
    });
    return () => {
      active = false;
    };
  }, [fetchPedidos]);

  useEffect(() => {
    const channel = supabase
      .channel('pedidos-lista-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos' }, () => {
        void fetchPedidos();
      })
      .subscribe();

    const onSynced = () => void fetchPedidos();
    window.addEventListener('sushi-japa-orders-synced', onSynced);

    return () => {
      void supabase.removeChannel(channel);
      window.removeEventListener('sushi-japa-orders-synced', onSynced);
    };
  }, [fetchPedidos]);

  const visualizarPedido = async (pedido: Pedido) => {
    setPedidoSelecionado(pedido);
    setIsModalOpen(true);
    setLoadingItens(true);

    const { data } = await supabase
      .from('pedido_itens')
      .select('*')
      .eq('pedido_id', pedido.id);

    if (data) setItensPedido(data as PedidoItem[]);
    setLoadingItens(false);
  };

  // --- Fluxo obrigatório de Cancelamento / Exclusão Segura ---
  const abrirModalCancelamento = async (pedido: Pedido) => {
    if (pedido.status === 'cancelado') {
      alert('Este pedido já foi cancelado. O estoque permanece inalterado.');
      return;
    }

    const dataPedido = pedido.data_operacional || getDataOperacionalFromISO(pedido.data);
    const hoje = getHojeSaoPaulo();

    setCancelModalPedido(pedido);
    setCancelMotivo('');
    setCancelPagamentoRecebido(pedido.status === 'finalizado');
    setCancelObsFinanceira('');
    setCancelConfirmado(false);
    setCancelLegadoModo('nao_devolver_sem_baixa');
    setCancelDataAnterior(dataPedido < hoje);
    setCancelPermitirRetroativo(false);
    setCancelPerdas({});

    const [{ data: itensData }, { data: caixaData }] = await Promise.all([
      supabase.from('pedido_itens').select('*').eq('pedido_id', pedido.id),
      supabase.from('vendas_diarias').select('id').eq('data', dataPedido).maybeSingle(),
    ]);

    setCancelCaixaEncerrado(Boolean(caixaData));

    const itens = (itensData as PedidoItem[]) || [];
    setCancelItens(itens);
    const mapaPerdas: Record<string, number> = {};
    itens.forEach((i) => {
      if (i.produto_id) mapaPerdas[i.produto_id] = 0;
    });
    setCancelPerdas(mapaPerdas);
  };

  const isCancelPedidoLegado = Boolean(
    cancelModalPedido &&
      (cancelModalPedido.origem_estoque === 'legado' ||
        cancelModalPedido.baixa_estoque_confirmada === false)
  );

  const cancelPrecisaRetroativo = cancelDataAnterior || cancelCaixaEncerrado;

  const confirmarCancelamento = async () => {
    if (!cancelModalPedido || cancelLockRef.current) return;
    if (!cancelMotivo.trim()) {
      alert('Informe o motivo do cancelamento/exclusão.');
      return;
    }
    if (!cancelConfirmado) {
      alert('Marque a confirmação antes de prosseguir.');
      return;
    }
    if (cancelPrecisaRetroativo && !cancelPermitirRetroativo) {
      alert('Confirme o aviso de data anterior / caixa encerrado antes de prosseguir.');
      return;
    }

    cancelLockRef.current = true;
    setCancelProcessando(true);
    setFeedbackBanner(null);

    try {
      const podeDevolver =
        !isCancelPedidoLegado || cancelLegadoModo === 'confirmar_baixa_verificada';
      const itensPerda = podeDevolver
        ? Object.entries(cancelPerdas)
            .filter(([, qtd]) => qtd > 0)
            .map(([produto_id, quantidade_perda]) => ({ produto_id, quantidade_perda }))
        : [];

      const resultado = await cancelarPedidoAtomico({
        pedidoId: cancelModalPedido.id,
        motivo: cancelMotivo.trim(),
        usuario: usuarioLabel,
        itensPerda,
        pagamentoRecebido: cancelPagamentoRecebido,
        devolucaoFinanceiraObs: cancelObsFinanceira.trim() || undefined,
        confirmacaoBaixaLegado: isCancelPedidoLegado ? cancelLegadoModo : null,
        permitirDataAnterior: cancelPrecisaRetroativo ? cancelPermitirRetroativo : false,
      });

      setCancelModalPedido(null);
      if (pedidoSelecionado?.id === cancelModalPedido.id) {
        setIsModalOpen(false);
      }

      await fetchPedidos();

      setFeedbackBanner({
        type: 'success',
        text: resultado.idempotente
          ? 'Este pedido já estava cancelado. Nenhuma movimentação duplicada foi realizada.'
          : `Pedido cancelado com sucesso! Devolvido ao estoque: ${resultado.total_devolvido} un. | Perda: ${resultado.total_perdido} un.${
              resultado.ajuste_pos_fechamento
                ? ' | Caixa encerrado preservado e estorno pós-fechamento registrado.'
                : ''
            }${
              cancelPagamentoRecebido
                ? ' | Devolução financeira marcada como PENDENTE.'
                : ''
            }`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao cancelar pedido.';
      setFeedbackBanner({ type: 'error', text: msg });
      alert(msg);
    } finally {
      cancelLockRef.current = false;
      setCancelProcessando(false);
    }
  };

  const handleConfirmarDevolucaoFinanceira = async (pedido: Pedido) => {
    if (
      !window.confirm(
        `Confirmar que a devolução financeira de R$ ${Number(pedido.total).toFixed(2)} (${pedido.forma_pagamento}) foi realizada manualmente ao cliente ${pedido.cliente_nome}?`
      )
    ) {
      return;
    }
    try {
      const atualizado = await marcarDevolucaoFinanceira({
        pedidoId: pedido.id,
        status: 'devolvido',
        obs: `Devolução financeira confirmada manualmente em ${formatDateTimeSaoPaulo(new Date().toISOString())}.`,
        usuario: usuarioLabel,
      });
      await fetchPedidos();
      if (pedidoSelecionado?.id === pedido.id) {
        setPedidoSelecionado(atualizado);
      }
      setFeedbackBanner({
        type: 'success',
        text: `Devolução financeira do pedido de ${pedido.cliente_nome} marcada como realizada.`,
      });
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Erro ao atualizar devolução financeira.');
    }
  };

  // --- Fluxo de Edição de Pedidos (movimenta somente delta) ---
  const abrirModalEdicao = async (pedido: Pedido) => {
    if (pedido.status === 'cancelado') {
      alert('Não é possível editar um pedido cancelado.');
      return;
    }

    const dataPedido = pedido.data_operacional || getDataOperacionalFromISO(pedido.data);
    const hoje = getHojeSaoPaulo();

    setEditModalPedido(pedido);
    setEditRequestId(generateUUID());
    setEditClienteNome(pedido.cliente_nome || '');
    setEditFormaPagamento(pedido.forma_pagamento || 'Dinheiro');
    setEditObservacao(pedido.observacao || '');
    setEditMotivo('');
    setNovoProdutoId('');
    setEditDataAnterior(dataPedido < hoje);
    setEditPermitirRetroativo(false);

    const [{ data: itens }, { data: prods }, { data: est }, { data: caixaData }] =
      await Promise.all([
        supabase.from('pedido_itens').select('*').eq('pedido_id', pedido.id),
        supabase.from('produtos').select('*').eq('ativo', true).order('nome'),
        supabase.from('estoque_dia').select('produto_id, quantidade_atual').eq('data', dataPedido),
        supabase.from('vendas_diarias').select('id').eq('data', dataPedido).maybeSingle(),
      ]);

    setEditCaixaEncerrado(Boolean(caixaData));

    const estMap = new Map<string, number>();
    (est || []).forEach((e: { produto_id: string; quantidade_atual: number }) => {
      estMap.set(e.produto_id, e.quantidade_atual);
    });

    const prodsComEstoque = ((prods as Produto[]) || []).map((p) => ({
      ...p,
      preco: Number(p.preco),
      estoque_atual: estMap.get(p.id) ?? 0,
    }));
    setProdutosDisponiveis(prodsComEstoque);

    const itensCarregados: EditableItem[] = ((itens as PedidoItem[]) || []).map((i) => ({
      produto_id: i.produto_id,
      produto_nome: i.produto_nome,
      quantidade: i.quantidade,
      quantidade_original: i.quantidade,
      preco_unitario: Number(i.preco_unitario),
    }));
    setEditItens(itensCarregados);
  };

  const alterarQtdEdicao = (produtoId: string, delta: number) => {
    setEditItens((prev) =>
      prev
        .map((item) => {
          if (item.produto_id !== produtoId) return item;
          const novaQtd = item.quantidade + delta;
          if (novaQtd <= 0) return null;
          return { ...item, quantidade: novaQtd };
        })
        .filter((x): x is EditableItem => x !== null)
    );
  };

  const adicionarProdutoNaEdicao = () => {
    if (!novoProdutoId) return;
    const prod = produtosDisponiveis.find((p) => p.id === novoProdutoId);
    if (!prod) return;

    setEditItens((prev) => {
      const existe = prev.find((i) => i.produto_id === prod.id);
      if (existe) {
        return prev.map((i) =>
          i.produto_id === prod.id ? { ...i, quantidade: i.quantidade + 1 } : i
        );
      }
      return [
        ...prev,
        {
          produto_id: prod.id,
          produto_nome: prod.nome,
          quantidade: 1,
          quantidade_original: 0,
          preco_unitario: prod.preco,
        },
      ];
    });
    setNovoProdutoId('');
  };

  const editPrecisaRetroativo = editDataAnterior || editCaixaEncerrado;

  const salvarEdicaoPedido = async () => {
    if (!editModalPedido || editLockRef.current) return;
    if (!editClienteNome.trim()) {
      alert('Informe o nome do cliente.');
      return;
    }
    if (editItens.length === 0) {
      alert('O pedido deve conter ao menos um item. Para zerar todos os itens, cancele o pedido.');
      return;
    }
    if (!editMotivo.trim()) {
      alert('Informe o motivo da edição do pedido.');
      return;
    }
    if (editPrecisaRetroativo && !editPermitirRetroativo) {
      alert('Confirme o aviso de data anterior / caixa encerrado antes de salvar.');
      return;
    }

    editLockRef.current = true;
    setEditProcessando(true);
    setFeedbackBanner(null);

    try {
      const resultado = await editarPedidoAtomico({
        pedidoId: editModalPedido.id,
        editRequestId,
        versaoEsperada: editModalPedido.versao ?? 1,
        clienteNome: editClienteNome.trim(),
        formaPagamento: editFormaPagamento,
        observacao: editObservacao.trim() || undefined,
        itens: editItens.map((i) => ({
          produto_id: i.produto_id,
          quantidade: i.quantidade,
        })),
        motivo: editMotivo.trim(),
        usuario: usuarioLabel,
        permitirDataAnterior: editPrecisaRetroativo ? editPermitirRetroativo : false,
      });

      setEditModalPedido(null);
      await fetchPedidos();

      const diff = Number(resultado.diferenca_financeira || 0);
      const diffTexto =
        diff === 0
          ? 'sem alteração de valor'
          : diff > 0
            ? `diferença de +R$ ${diff.toFixed(2)}`
            : `diferença de -R$ ${Math.abs(diff).toFixed(2)}`;

      setFeedbackBanner({
        type: 'success',
        text: `Pedido editado com sucesso (${diffTexto}). Somente a diferença de estoque foi movimentada.${
          resultado.ajuste_pos_fechamento
            ? ' Caixa encerrado preservado e diferença registrada em ajustes pós-fechamento.'
            : ''
        }`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao editar pedido.';
      setFeedbackBanner({ type: 'error', text: msg });
      alert(msg);
    } finally {
      editLockRef.current = false;
      setEditProcessando(false);
    }
  };

  const reimprimirPedido = async (pedido: Pedido) => {
    const { data: itens } = await supabase
      .from('pedido_itens')
      .select('*')
      .eq('pedido_id', pedido.id);

    if (!itens) return;

    const printWindow = window.open('', '_blank', 'width=400,height=600');
    if (!printWindow) return;

    const dataHora = formatDateTimeSaoPaulo(pedido.data);

    let html = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Comanda - ${pedido.cliente_nome}</title>
        <style>
          @page { margin: 0; }
          body {
            font-family: 'Courier New', Courier, monospace;
            width: 80mm;
            max-width: 300px;
            margin: 0 auto;
            padding: 15px 10px;
            font-size: 12px;
            color: #000;
            line-height: 1.3;
            text-align: center;
          }
          .center { text-align: center; }
          .bold { font-weight: bold; }
          .line { border-bottom: 2px dashed #000; margin: 8px 0; }
          .item-centered {
            text-align: center;
            font-size: 24px;
            font-weight: bold;
            text-transform: uppercase;
            margin-bottom: 10px;
          }
          .item-price-centered {
            font-size: 20px;
            font-weight: bold;
            margin-top: 3px;
          }
          .total { font-weight: bold; font-size: 26px; text-align: center; margin: 12px 0; }
        </style>
      </head>
      <body>
        <div class="center bold" style="font-size: 14px; margin-bottom: 3px;">TRAILER SUSHI JAPA</div>
        <div class="center" style="font-size: 10px; margin-bottom: 3px;">*** REIMPRESSÃO${pedido.numero_pedido ? ` #${pedido.numero_pedido}` : ''} ***</div>
        <div class="line"></div>
        <div class="center bold" style="text-transform: uppercase; font-size: 15px; margin-bottom: 3px;">CLIENTE: ${pedido.cliente_nome}</div>
        <div class="center" style="font-size: 11px;">DATA: ${dataHora}</div>
        <div class="line"></div>
    `;

    (itens as PedidoItem[]).forEach((item) => {
      html += `
        <div class="item-centered">
          ${item.quantidade}x ${item.produto_nome.toUpperCase()}
          <div class="item-price-centered">R$ ${Number(item.subtotal).toFixed(2)}</div>
        </div>
      `;
    });

    html += `
        <div class="line"></div>
        <div class="total">TOTAL: R$ ${Number(pedido.total).toFixed(2)}</div>
        <div class="line"></div>
        <div class="center bold" style="margin-top: 12px; font-size: 11px;">OBRIGADO PELA PREFERÊNCIA!</div>
        <script>
          window.onload = function() { window.print(); window.close(); }
        </script>
      </body>
      </html>
    `;

    printWindow.document.write(html);
    printWindow.document.close();
  };

  const pedidosConfirmados = pedidos.filter((p) => p.status === 'finalizado');
  const pedidosCancelados = pedidos.filter((p) => p.status === 'cancelado');
  const devolucoesPendentes = pedidosCancelados.filter(
    (p) => p.devolucao_financeira_status === 'pendente' || p.devolucao_financeira_pendente
  );
  const totalConfirmado = pedidosConfirmados.reduce((acc, p) => acc + Number(p.total), 0);

  const editNovoTotal = Number(
    editItens.reduce((acc, i) => acc + i.quantidade * i.preco_unitario, 0).toFixed(2)
  );
  const editDiferencaFinanceira = editModalPedido
    ? Number((editNovoTotal - Number(editModalPedido.total)).toFixed(2))
    : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row justify-between md:items-end gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-100">Pedidos do Dia</h1>
          <p className="text-gray-400">
            Acompanhamento, edição e cancelamento seguro com devolução automática de estoque
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 bg-gray-900 border border-gray-800 p-3 rounded-xl">
          <div className="flex items-center gap-2">
            <Calendar size={16} className="text-red-500" />
            <input
              type="date"
              value={dataFiltro}
              onChange={(e) => e.target.value && setDataFiltro(e.target.value)}
              className="bg-gray-950 border border-gray-800 rounded-lg px-3 py-1.5 text-sm text-gray-100 focus:outline-none focus:border-red-500"
            />
          </div>

          <div className="flex items-center gap-2">
            <Filter size={16} className="text-gray-400" />
            <select
              value={statusFiltro}
              onChange={(e) => setStatusFiltro(e.target.value as StatusFiltro)}
              className="bg-gray-950 border border-gray-800 rounded-lg px-3 py-1.5 text-sm text-gray-100 focus:outline-none focus:border-red-500 cursor-pointer"
            >
              <option value="todos">Todos os status</option>
              <option value="finalizado">Finalizados</option>
              <option value="cancelado">Cancelados</option>
              <option value="aberto">Abertos</option>
            </select>
          </div>
        </div>
      </div>

      {/* Resumo consistente do dia filtrado */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
          <p className="text-xs text-gray-400">Vendas Confirmadas</p>
          <p className="text-2xl font-bold text-green-400">
            R$ {totalConfirmado.toFixed(2)}{' '}
            <span className="text-xs font-normal text-gray-400">
              ({pedidosConfirmados.length} pedido{pedidosConfirmados.length === 1 ? '' : 's'})
            </span>
          </p>
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
          <p className="text-xs text-gray-400">Pedidos Cancelados (Estornados)</p>
          <p className="text-2xl font-bold text-red-400">{pedidosCancelados.length}</p>
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-xl p-4">
          <p className="text-xs text-gray-400">Devoluções Financeiras Pendentes</p>
          <p className="text-2xl font-bold text-yellow-400">{devolucoesPendentes.length}</p>
        </div>
      </div>

      {feedbackBanner && (
        <div
          className={`p-4 rounded-xl border flex items-center justify-between text-sm ${
            feedbackBanner.type === 'success'
              ? 'bg-green-950/40 border-green-500/30 text-green-300'
              : 'bg-red-950/40 border-red-500/30 text-red-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedbackBanner.type === 'success' ? (
              <CheckCircle2 size={18} />
            ) : (
              <AlertTriangle size={18} />
            )}
            <span>{feedbackBanner.text}</span>
          </div>
          <button
            onClick={() => setFeedbackBanner(null)}
            className="text-gray-400 hover:text-white cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
      )}

      <div className="bg-gray-900 border border-gray-800 rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-950 border-b border-gray-800">
                <th className="p-4 text-gray-400 font-medium">Hora</th>
                <th className="p-4 text-gray-400 font-medium">Pedido / Cliente</th>
                <th className="p-4 text-gray-400 font-medium">Forma Pagto</th>
                <th className="p-4 text-gray-400 font-medium">Total</th>
                <th className="p-4 text-gray-400 font-medium">Status</th>
                <th className="p-4 text-gray-400 font-medium text-right">Ações</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={6} className="p-4 text-center text-gray-500">
                    Carregando...
                  </td>
                </tr>
              ) : pedidos.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-4 text-center text-gray-500">
                    Nenhum pedido encontrado para os filtros selecionados.
                  </td>
                </tr>
              ) : (
                pedidos.map((pedido) => {
                  const isCancelado = pedido.status === 'cancelado';
                  const hasRefundPending =
                    isCancelado &&
                    (pedido.devolucao_financeira_status === 'pendente' ||
                      pedido.devolucao_financeira_pendente);

                  return (
                    <tr
                      key={pedido.id}
                      className={`border-b border-gray-800 hover:bg-gray-800/50 ${
                        isCancelado ? 'opacity-70' : ''
                      }`}
                    >
                      <td className="p-4 text-gray-300">{formatTimeSaoPaulo(pedido.data)}</td>
                      <td className="p-4">
                        <div className="font-bold text-gray-100 flex items-center gap-2">
                          <span>
                            {pedido.numero_pedido ? `#${pedido.numero_pedido} · ` : ''}
                            {pedido.cliente_nome}
                          </span>
                          {pedido.origem_estoque === 'legado' && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-800 text-gray-400 border border-gray-700 font-normal">
                              Histórico
                            </span>
                          )}
                        </div>
                        {isCancelado && pedido.motivo_cancelamento && (
                          <div className="text-xs text-red-400 mt-0.5">
                            Motivo: {pedido.motivo_cancelamento}
                          </div>
                        )}
                      </td>
                      <td className="p-4 text-gray-300">{pedido.forma_pagamento || '-'}</td>
                      <td
                        className={`p-4 font-bold ${
                          isCancelado ? 'text-gray-500 line-through' : 'text-green-400'
                        }`}
                      >
                        R$ {Number(pedido.total).toFixed(2)}
                      </td>
                      <td className="p-4 space-y-1">
                        <span
                          className={`inline-block px-2 py-1 rounded-full text-xs font-medium ${
                            pedido.status === 'finalizado'
                              ? 'bg-green-900/30 text-green-400'
                              : isCancelado
                                ? 'bg-red-900/30 text-red-400'
                                : 'bg-yellow-900/30 text-yellow-400'
                          }`}
                        >
                          {pedido.status.toUpperCase()}
                        </span>
                        {hasRefundPending && (
                          <div>
                            <button
                              type="button"
                              onClick={() => void handleConfirmarDevolucaoFinanceira(pedido)}
                              className="text-[11px] bg-yellow-500/15 text-yellow-300 border border-yellow-500/30 px-2 py-0.5 rounded-md hover:bg-yellow-500/25 cursor-pointer"
                            >
                              Devolução financeira pendente · Marcar devolvido
                            </button>
                          </div>
                        )}
                        {isCancelado && pedido.devolucao_financeira_status === 'devolvido' && (
                          <div className="text-[11px] text-green-400">
                            Devolução financeira concluída
                          </div>
                        )}
                      </td>
                      <td className="p-4 text-right whitespace-nowrap space-x-1">
                        <button
                          onClick={() => void visualizarPedido(pedido)}
                          title="Visualizar"
                          className="p-2 text-blue-400 hover:bg-blue-400/10 rounded-lg transition-colors cursor-pointer"
                        >
                          <Eye size={18} />
                        </button>
                        {pedido.status === 'finalizado' && (
                          <button
                            onClick={() => void reimprimirPedido(pedido)}
                            title="Reimprimir"
                            className="p-2 text-gray-400 hover:bg-gray-400/10 rounded-lg transition-colors cursor-pointer"
                          >
                            <Printer size={18} />
                          </button>
                        )}
                        {!isCancelado && (
                          <button
                            onClick={() => void abrirModalEdicao(pedido)}
                            title="Editar pedido (ajusta apenas diferença no estoque)"
                            className="p-2 text-yellow-400 hover:bg-yellow-400/10 rounded-lg transition-colors cursor-pointer"
                          >
                            <Edit2 size={18} />
                          </button>
                        )}
                        {!isCancelado && (
                          <button
                            onClick={() => void abrirModalCancelamento(pedido)}
                            title="Deletar / Cancelar pedido (devolve automaticamente ao estoque)"
                            className="p-2 text-red-400 hover:bg-red-400/10 rounded-lg transition-colors cursor-pointer"
                          >
                            <Trash2 size={18} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal Visualização */}
      {isModalOpen && pedidoSelecionado && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-gray-800 rounded-2xl w-full max-w-lg p-6 shadow-xl flex flex-col max-h-[90vh]">
            <div className="flex justify-between items-center mb-6">
              <div>
                <h2 className="text-2xl font-bold text-gray-100">
                  Detalhes do Pedido{' '}
                  {pedidoSelecionado.numero_pedido ? `#${pedidoSelecionado.numero_pedido}` : ''}
                </h2>
                <p className="text-gray-400">{formatDateTimeSaoPaulo(pedidoSelecionado.data)}</p>
              </div>
              <button
                onClick={() => setIsModalOpen(false)}
                className="text-gray-400 hover:text-white p-2 cursor-pointer"
              >
                <X size={24} />
              </button>
            </div>

            <div className="bg-gray-950 rounded-xl p-4 mb-4 space-y-2">
              <div>
                <p className="text-sm text-gray-400 mb-0.5">Cliente</p>
                <p className="text-lg font-bold text-white">{pedidoSelecionado.cliente_nome}</p>
              </div>

              <div className="flex items-center gap-3 flex-wrap">
                <span
                  className={`px-2 py-1 rounded-full text-xs font-medium ${
                    pedidoSelecionado.status === 'finalizado'
                      ? 'bg-green-900/30 text-green-400'
                      : 'bg-red-900/30 text-red-400'
                  }`}
                >
                  {pedidoSelecionado.status.toUpperCase()}
                </span>
                <span className="text-gray-300 text-sm border border-gray-700 px-2 py-1 rounded-md">
                  {pedidoSelecionado.forma_pagamento}
                </span>
              </div>

              {pedidoSelecionado.observacao && (
                <p className="text-xs text-gray-300">
                  <strong>Observação:</strong> {pedidoSelecionado.observacao}
                </p>
              )}

              {pedidoSelecionado.status === 'cancelado' && (
                <div className="mt-2 pt-2 border-t border-gray-800 text-xs space-y-1">
                  <p className="text-red-400">
                    <strong>Motivo do cancelamento:</strong>{' '}
                    {pedidoSelecionado.motivo_cancelamento || 'Não informado'}
                  </p>
                  {pedidoSelecionado.cancelado_por && (
                    <p className="text-gray-400">
                      Cancelado por: {pedidoSelecionado.cancelado_por}
                    </p>
                  )}
                  {pedidoSelecionado.devolucao_financeira_obs && (
                    <p className="text-yellow-300">
                      <strong>Financeiro:</strong> {pedidoSelecionado.devolucao_financeira_obs}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto mb-4 border border-gray-800 rounded-xl">
              <table className="w-full text-left">
                <thead className="bg-gray-950">
                  <tr>
                    <th className="p-3 text-gray-400 font-medium text-sm rounded-tl-xl">Item</th>
                    <th className="p-3 text-gray-400 font-medium text-sm text-center">Qtd</th>
                    <th className="p-3 text-gray-400 font-medium text-sm text-right rounded-tr-xl">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {loadingItens ? (
                    <tr>
                      <td colSpan={3} className="p-4 text-center text-gray-500">
                        Carregando itens...
                      </td>
                    </tr>
                  ) : itensPedido.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="p-4 text-center text-gray-500">
                        Nenhum item.
                      </td>
                    </tr>
                  ) : (
                    itensPedido.map((item) => (
                      <tr key={item.id} className="border-t border-gray-800">
                        <td className="p-3 text-gray-300 font-medium">{item.produto_nome}</td>
                        <td className="p-3 text-gray-400 text-center">{item.quantidade}x</td>
                        <td className="p-3 text-gray-300 text-right">
                          R$ {Number(item.subtotal).toFixed(2)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="bg-gray-950 p-4 rounded-xl flex justify-between items-center mb-6 border border-gray-800">
              <span className="text-gray-400 font-medium">Total do Pedido</span>
              <span className="text-2xl font-bold text-green-400">
                R$ {Number(pedidoSelecionado.total).toFixed(2)}
              </span>
            </div>

            <div className="flex justify-end gap-3">
              {pedidoSelecionado.status === 'finalizado' && (
                <button
                  onClick={() => void reimprimirPedido(pedidoSelecionado)}
                  className="px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold flex items-center gap-2 cursor-pointer"
                >
                  <Printer size={20} /> Reimprimir
                </button>
              )}
              <button
                onClick={() => setIsModalOpen(false)}
                className="px-5 py-2.5 rounded-lg text-gray-300 bg-gray-800 hover:bg-gray-700 cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Cancelamento / Exclusão Segura */}
      {cancelModalPedido && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-red-500/40 rounded-2xl w-full max-w-xl p-6 shadow-2xl flex flex-col max-h-[90vh] overflow-y-auto space-y-4">
            <div className="flex justify-between items-start">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-red-500/15 text-red-400">
                  <RotateCcw size={22} />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white">Cancelar / Deletar Pedido</h2>
                  <p className="text-xs text-gray-400">
                    Cliente: {cancelModalPedido.cliente_nome} · R${' '}
                    {Number(cancelModalPedido.total).toFixed(2)} ({cancelModalPedido.forma_pagamento})
                  </p>
                </div>
              </div>
              <button
                disabled={cancelProcessando}
                onClick={() => setCancelModalPedido(null)}
                className="text-gray-400 hover:text-white p-1 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <div className="text-xs bg-gray-950 border border-gray-800 rounded-xl p-3 text-gray-300">
              O pedido <strong>não será apagado fisicamente</strong>: seu status mudará para{' '}
              <span className="text-red-400 font-semibold">CANCELADO</span> e todo o histórico será
              preservado.
            </div>

            {/* Alerta obrigatório para pedidos históricos (pré-migração) sem comprovação de baixa */}
            {isCancelPedidoLegado && (
              <div className="bg-amber-950/30 border border-amber-500/40 rounded-xl p-3 space-y-2 text-xs">
                <p className="font-bold text-amber-300 flex items-center gap-1.5">
                  <AlertTriangle size={14} /> Pedido anterior à migração (sem baixa comprovada no
                  histórico)
                </p>
                <p className="text-amber-200/90">
                  Para evitar criação artificial de estoque, escolha como tratar os itens deste
                  pedido histórico:
                </p>
                <label className="flex items-start gap-2 text-gray-200 cursor-pointer">
                  <input
                    type="radio"
                    name="legado-modo"
                    checked={cancelLegadoModo === 'nao_devolver_sem_baixa'}
                    onChange={() => setCancelLegadoModo('nao_devolver_sem_baixa')}
                    className="mt-0.5 accent-amber-500"
                  />
                  <span>
                    <strong>Não devolver ao estoque</strong> (recomendado quando não há certeza se a
                    baixa original ocorreu).
                  </span>
                </label>
                <label className="flex items-start gap-2 text-gray-200 cursor-pointer">
                  <input
                    type="radio"
                    name="legado-modo"
                    checked={cancelLegadoModo === 'confirmar_baixa_verificada'}
                    onChange={() => setCancelLegadoModo('confirmar_baixa_verificada')}
                    className="mt-0.5 accent-amber-500"
                  />
                  <span>
                    <strong>Baixa original verificada manualmente</strong> — devolver itens ao
                    estoque existente da data original.
                  </span>
                </label>
              </div>
            )}

            {/* Alerta obrigatório para data anterior / caixa encerrado */}
            {cancelPrecisaRetroativo && (
              <div className="bg-red-950/30 border border-red-500/40 rounded-xl p-3 space-y-2 text-xs">
                <p className="font-bold text-red-300 flex items-center gap-1.5">
                  <AlertTriangle size={14} />{' '}
                  {cancelCaixaEncerrado
                    ? 'Caixa deste dia já está encerrado'
                    : `Pedido de data anterior (${formatDateBRSaoPaulo(cancelModalPedido.data_operacional || getDataOperacionalFromISO(cancelModalPedido.data))})`}
                </p>
                <p className="text-red-200/90">
                  O fechamento histórico em <strong>vendas_diarias</strong> será preservado intacto e
                  um registro de estorno pós-fechamento será gravado para auditoria financeira.
                </p>
                <label className="flex items-center gap-2 text-gray-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cancelPermitirRetroativo}
                    onChange={(e) => setCancelPermitirRetroativo(e.target.checked)}
                    className="accent-red-500"
                  />
                  <span>Confirmo que desejo cancelar este pedido retroativamente.</span>
                </label>
              </div>
            )}

            {/* Itens e opção de registrar perda (quando houver devolução de estoque) */}
            {(!isCancelPedidoLegado || cancelLegadoModo === 'confirmar_baixa_verificada') && (
              <div className="space-y-2">
                <label className="block text-sm font-semibold text-gray-200">
                  Destino dos itens (devolução ao estoque ou perda)
                </label>
                <p className="text-xs text-gray-400">
                  Por padrão, todas as unidades retornam ao estoque. Caso algum alimento já tenha sido
                  preparado e não possa voltar ao estoque físico, informe a quantidade como perda:
                </p>
                <div className="border border-gray-800 rounded-xl divide-y divide-gray-800 bg-gray-950">
                  {cancelItens.map((item) => {
                    const perda = cancelPerdas[item.produto_id] || 0;
                    const devolver = item.quantidade - perda;
                    return (
                      <div
                        key={item.id}
                        className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-sm"
                      >
                        <div>
                          <p className="font-bold text-gray-100">{item.produto_nome}</p>
                          <p className="text-xs text-gray-400">
                            Vendido: {item.quantidade}x ·{' '}
                            <span className="text-green-400">Devolver: {devolver}</span>
                            {perda > 0 && (
                              <span className="text-orange-400"> · Perda: {perda}</span>
                            )}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-gray-400">Perda (já preparado):</span>
                          <input
                            type="number"
                            min={0}
                            max={item.quantidade}
                            value={perda}
                            onChange={(e) => {
                              const val = Math.max(
                                0,
                                Math.min(item.quantidade, parseInt(e.target.value, 10) || 0)
                              );
                              setCancelPerdas((prev) => ({ ...prev, [item.produto_id]: val }));
                            }}
                            className="w-16 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-center text-gray-100"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Motivo obrigatório */}
            <div>
              <label className="block text-sm font-semibold text-gray-200 mb-1">
                Motivo do cancelamento / exclusão *
              </label>
              <textarea
                rows={2}
                required
                placeholder="Ex.: Cliente desistiu, pedido lançado errado, troca de item..."
                value={cancelMotivo}
                onChange={(e) => setCancelMotivo(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-xl p-3 text-sm text-gray-100 focus:outline-none focus:border-red-500"
              />
            </div>

            {/* Controle de devolução financeira */}
            <div className="bg-yellow-950/20 border border-yellow-500/30 rounded-xl p-3 space-y-2">
              <label className="flex items-start gap-2.5 text-sm text-gray-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={cancelPagamentoRecebido}
                  onChange={(e) => setCancelPagamentoRecebido(e.target.checked)}
                  className="mt-1 accent-yellow-500"
                />
                <span>
                  <strong>O pagamento já foi recebido</strong> ({cancelModalPedido.forma_pagamento})
                  — registrar necessidade de devolução financeira ao cliente.
                </span>
              </label>
              {cancelPagamentoRecebido && (
                <div className="space-y-1.5 pl-6">
                  <p className="text-xs text-yellow-300">
                    Atenção: o sistema não realiza estorno automático de PIX ou cartão. A devolução
                    ficará registrada como pendente até você confirmar o estorno manual.
                  </p>
                  <input
                    type="text"
                    placeholder="Observação da devolução (opcional, ex.: chave PIX ou dinheiro devolvido)"
                    value={cancelObsFinanceira}
                    onChange={(e) => setCancelObsFinanceira(e.target.value)}
                    className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-xs text-gray-100"
                  />
                </div>
              )}
            </div>

            <label className="flex items-center gap-2.5 text-sm text-gray-200 cursor-pointer">
              <input
                type="checkbox"
                checked={cancelConfirmado}
                onChange={(e) => setCancelConfirmado(e.target.checked)}
                className="accent-red-500 w-4 h-4"
              />
              <span>Confirmo que desejo cancelar este pedido e executar o estorno no Supabase.</span>
            </label>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={cancelProcessando}
                onClick={() => setCancelModalPedido(null)}
                className="px-4 py-2.5 rounded-xl bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm font-medium cursor-pointer"
              >
                Voltar
              </button>
              <button
                type="button"
                disabled={
                  cancelProcessando ||
                  !cancelMotivo.trim() ||
                  !cancelConfirmado ||
                  (cancelPrecisaRetroativo && !cancelPermitirRetroativo)
                }
                onClick={() => void confirmarCancelamento()}
                className="px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-40 cursor-pointer"
              >
                {cancelProcessando ? 'Cancelando...' : 'Confirmar Cancelamento e Devolução'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Edição de Pedido */}
      {editModalPedido && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-gray-800 rounded-2xl w-full max-w-2xl p-6 shadow-2xl flex flex-col max-h-[90vh] overflow-y-auto space-y-4">
            <div className="flex justify-between items-start">
              <div>
                <h2 className="text-xl font-bold text-white">
                  Editar Pedido{' '}
                  {editModalPedido.numero_pedido ? `#${editModalPedido.numero_pedido}` : ''}
                </h2>
                <p className="text-xs text-gray-400">
                  Somente a diferença entre as quantidades antigas e novas será movimentada no
                  estoque (versão atual: {editModalPedido.versao ?? 1}).
                </p>
              </div>
              <button
                disabled={editProcessando}
                onClick={() => setEditModalPedido(null)}
                className="text-gray-400 hover:text-white p-1 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            {editPrecisaRetroativo && (
              <div className="bg-red-950/30 border border-red-500/40 rounded-xl p-3 space-y-2 text-xs">
                <p className="font-bold text-red-300 flex items-center gap-1.5">
                  <AlertTriangle size={14} />{' '}
                  {editCaixaEncerrado
                    ? 'Caixa deste dia já está encerrado'
                    : 'Pedido de data anterior'}
                </p>
                <p className="text-red-200/90">
                  O caixa encerrado será preservado intacto e qualquer diferença financeira será
                  registrada em ajustes pós-fechamento.
                </p>
                <label className="flex items-center gap-2 text-gray-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editPermitirRetroativo}
                    onChange={(e) => setEditPermitirRetroativo(e.target.checked)}
                    className="accent-red-500"
                  />
                  <span>Confirmo que desejo editar este pedido retroativamente.</span>
                </label>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-gray-400 mb-1">Cliente</label>
                <input
                  type="text"
                  value={editClienteNome}
                  onChange={(e) => setEditClienteNome(e.target.value)}
                  className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1">Forma de Pagamento</label>
                <select
                  value={editFormaPagamento}
                  onChange={(e) => setEditFormaPagamento(e.target.value)}
                  className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
                >
                  <option value="Dinheiro">Dinheiro</option>
                  <option value="Pix">Pix</option>
                  <option value="Cartão de Crédito">Cartão de Crédito</option>
                  <option value="Cartão de Débito">Cartão de Débito</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs text-gray-400 mb-1">Observação do pedido</label>
              <input
                type="text"
                value={editObservacao}
                onChange={(e) => setEditObservacao(e.target.value)}
                placeholder="Observação preservada do pedido (opcional)"
                className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              />
            </div>

            <div className="flex gap-2">
              <select
                value={novoProdutoId}
                onChange={(e) => setNovoProdutoId(e.target.value)}
                className="flex-1 bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              >
                <option value="">Adicionar produto ao pedido...</option>
                {produtosDisponiveis.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nome} — R$ {p.preco.toFixed(2)} ({p.estoque_atual} disp.)
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!novoProdutoId}
                onClick={adicionarProdutoNaEdicao}
                className="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-sm font-semibold text-gray-100 disabled:opacity-40 cursor-pointer"
              >
                Adicionar
              </button>
            </div>

            <div className="border border-gray-800 rounded-xl divide-y divide-gray-800 bg-gray-950">
              {editItens.map((item) => {
                const delta = item.quantidade - item.quantidade_original;
                return (
                  <div
                    key={item.produto_id}
                    className="p-3 flex items-center justify-between gap-3 text-sm"
                  >
                    <div className="flex-1">
                      <p className="font-bold text-gray-100">{item.produto_nome}</p>
                      <p className="text-xs text-gray-400">
                        Original: {item.quantidade_original}x · R${' '}
                        {item.preco_unitario.toFixed(2)} un.
                        {delta > 0 && (
                          <span className="text-red-400 ml-2">
                            (Descontar +{delta} do estoque)
                          </span>
                        )}
                        {delta < 0 && (
                          <span className="text-green-400 ml-2">
                            (Devolver {Math.abs(delta)} ao estoque)
                          </span>
                        )}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 bg-gray-900 rounded-lg p-1 border border-gray-800">
                      <button
                        type="button"
                        onClick={() => alterarQtdEdicao(item.produto_id, -1)}
                        className="p-1 hover:bg-gray-800 rounded text-gray-300 cursor-pointer"
                      >
                        <Minus size={14} />
                      </button>
                      <span className="w-6 text-center font-bold">{item.quantidade}</span>
                      <button
                        type="button"
                        onClick={() => alterarQtdEdicao(item.produto_id, 1)}
                        className="p-1 hover:bg-gray-800 rounded text-gray-300 cursor-pointer"
                      >
                        <Plus size={14} />
                      </button>
                    </div>

                    <span className="w-24 text-right font-bold text-gray-200">
                      R$ {(item.quantidade * item.preco_unitario).toFixed(2)}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="bg-gray-950 border border-gray-800 rounded-xl p-3 flex flex-wrap justify-between items-center gap-2 text-sm">
              <div>
                <span className="text-gray-400">Anterior: </span>
                <strong className="text-gray-200">
                  R$ {Number(editModalPedido.total).toFixed(2)}
                </strong>
              </div>
              <div>
                <span className="text-gray-400">Novo Total: </span>
                <strong className="text-green-400">R$ {editNovoTotal.toFixed(2)}</strong>
              </div>
              <div>
                <span className="text-gray-400">Diferença: </span>
                <strong
                  className={
                    editDiferencaFinanceira > 0
                      ? 'text-green-400'
                      : editDiferencaFinanceira < 0
                        ? 'text-yellow-400'
                        : 'text-gray-400'
                  }
                >
                  {editDiferencaFinanceira >= 0 ? '+' : '-'}R${' '}
                  {Math.abs(editDiferencaFinanceira).toFixed(2)}
                </strong>
              </div>
            </div>

            <div>
              <label className="block text-sm font-semibold text-gray-200 mb-1">
                Motivo da edição *
              </label>
              <input
                type="text"
                placeholder="Ex.: Cliente alterou quantidade de Hot Roll"
                value={editMotivo}
                onChange={(e) => setEditMotivo(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-xl px-3 py-2.5 text-sm text-gray-100 focus:outline-none focus:border-red-500"
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={editProcessando}
                onClick={() => setEditModalPedido(null)}
                className="px-4 py-2.5 rounded-xl bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm font-medium cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={
                  editProcessando ||
                  !editMotivo.trim() ||
                  editItens.length === 0 ||
                  (editPrecisaRetroativo && !editPermitirRetroativo)
                }
                onClick={() => void salvarEdicaoPedido()}
                className="px-5 py-2.5 rounded-xl bg-[#00c996] hover:bg-[#00a87d] text-white text-sm font-bold disabled:opacity-40 cursor-pointer"
              >
                {editProcessando ? 'Salvando...' : 'Salvar Alterações'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
