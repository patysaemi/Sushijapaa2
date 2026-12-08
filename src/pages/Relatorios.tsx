import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import {
  buscarAjustesPosFechamento,
  fecharCaixaAtomico,
} from '../lib/orderService';
import {
  formatDateBRSaoPaulo,
  formatDateTimeSaoPaulo,
  getHojeSaoPaulo,
  getSaoPauloRangeBoundsISO,
} from '../lib/timezone';
import {
  Calendar,
  DollarSign,
  ShoppingBag,
  Send,
  AlertCircle,
  CheckCircle2,
  MessageCircle,
  Ban,
  Lock,
} from 'lucide-react';
import type {
  FinanceiroAjustePosFechamento,
  Pedido,
  PedidoItem,
  VendaDiaria,
} from '../types/database';

export default function Relatorios() {
  const hoje = getHojeSaoPaulo();
  const [dataInicio, setDataInicio] = useState(hoje);
  const [dataFim, setDataFim] = useState(hoje);

  const [loading, setLoading] = useState(false);
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [pedidosCancelados, setPedidosCancelados] = useState<Pedido[]>([]);
  const [itens, setItens] = useState<PedidoItem[]>([]);
  const [caixaEncerrado, setCaixaEncerrado] = useState<VendaDiaria | null>(null);
  const [ajustesPosFechamento, setAjustesPosFechamento] = useState<
    FinanceiroAjustePosFechamento[]
  >([]);

  const [enviandoN8n, setEnviandoN8n] = useState(false);
  const [n8nStatus, setN8nStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [enviandoWhats, setEnviandoWhats] = useState(false);
  const [whatsStatus, setWhatsStatus] = useState<'idle' | 'success' | 'error'>('idle');

  const fetchRelatorio = useCallback(async () => {
    if (!dataInicio || !dataFim) return;

    setLoading(true);

    const { startISO, endISO } = getSaoPauloRangeBoundsISO(dataInicio, dataFim);

    const [
      { data: pedidosData, error: pedidosError },
      { data: canceladosData },
      ajustesData,
      caixaResp,
    ] = await Promise.all([
      supabase
        .from('pedidos')
        .select('*')
        .gte('data', startISO)
        .lte('data', endISO)
        .eq('status', 'finalizado'),
      supabase
        .from('pedidos')
        .select('*')
        .gte('data', startISO)
        .lte('data', endISO)
        .eq('status', 'cancelado'),
      buscarAjustesPosFechamento(dataInicio, dataFim),
      dataInicio === dataFim
        ? supabase.from('vendas_diarias').select('*').eq('data', dataInicio).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (pedidosError) {
      console.error('Erro ao buscar pedidos no relatório:', pedidosError);
    }

    setPedidosCancelados((canceladosData as Pedido[]) || []);
    setAjustesPosFechamento(ajustesData);
    setCaixaEncerrado((caixaResp.data as VendaDiaria) || null);

    if (pedidosData) {
      const confirmados = pedidosData as Pedido[];
      setPedidos(confirmados);

      const pedidoIds = confirmados.map((p) => p.id);

      if (pedidoIds.length > 0) {
        const { data: itensData } = await supabase
          .from('pedido_itens')
          .select('*')
          .in('pedido_id', pedidoIds);

        if (itensData) setItens(itensData as PedidoItem[]);
        else setItens([]);
      } else {
        setItens([]);
      }
    }

    setLoading(false);
  }, [dataInicio, dataFim]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void fetchRelatorio();
    });
    return () => {
      active = false;
    };
  }, [fetchRelatorio]);

  useEffect(() => {
    const channel = supabase
      .channel('relatorios-pedidos-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos' }, () => {
        void fetchRelatorio();
      })
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'financeiro_ajustes_pos_fechamento' },
        () => {
          void fetchRelatorio();
        }
      )
      .subscribe();

    const onSynced = () => void fetchRelatorio();
    window.addEventListener('sushi-japa-orders-synced', onSynced);

    return () => {
      void supabase.removeChannel(channel);
      window.removeEventListener('sushi-japa-orders-synced', onSynced);
    };
  }, [fetchRelatorio]);

  // Cálculos estritamente sobre vendas confirmadas ('finalizado')
  const faturamentoTotal = Number(
    pedidos.reduce((acc, p) => acc + Number(p.total || 0), 0).toFixed(2)
  );
  const ticketMedio = pedidos.length > 0 ? faturamentoTotal / pedidos.length : 0;

  const valorEstornadoCancelamentos = Number(
    pedidosCancelados.reduce((acc, p) => acc + Number(p.total || 0), 0).toFixed(2)
  );
  const devolucoesFinanceirasPendentes = pedidosCancelados.filter(
    (p) => p.devolucao_financeira_status === 'pendente' || p.devolucao_financeira_pendente
  ).length;

  const pagamentos = pedidos.reduce((acc, p) => {
    const forma = p.forma_pagamento || 'Outro';
    acc[forma] = Number(((acc[forma] || 0) + Number(p.total || 0)).toFixed(2));
    return acc;
  }, {} as Record<string, number>);

  const produtosVendidos = itens.reduce((acc, item) => {
    const nome = item.produto_nome;
    if (!acc[nome]) acc[nome] = { qtd: 0, receita: 0 };
    acc[nome].qtd += Number(item.quantidade || 0);
    acc[nome].receita = Number((acc[nome].receita + Number(item.subtotal || 0)).toFixed(2));
    return acc;
  }, {} as Record<string, { qtd: number; receita: number }>);

  const topProdutos = Object.entries(produtosVendidos)
    .sort((a, b) => b[1].qtd - a[1].qtd)
    .slice(0, 10);

  const salvarRelatorio = async () => {
    if (dataInicio !== dataFim) {
      alert(
        'Para fechar o caixa de um dia específico sem sobrescrever outros dias, selecione a mesma Data Inicial e Data Final.'
      );
      return;
    }

    let confirmarSobrescrita = false;
    if (caixaEncerrado) {
      const confirmar = window.confirm(
        `Já existe um caixa encerrado salvo para ${formatDateBRSaoPaulo(dataInicio)} (R$ ${Number(caixaEncerrado.faturamento_total || 0).toFixed(2)}, ${caixaEncerrado.total_pedidos} pedidos). Deseja atualizar explicitamente este fechamento?`
      );
      if (!confirmar) return;
      confirmarSobrescrita = true;
    }

    setEnviandoN8n(true);
    setN8nStatus('idle');

    try {
      const salvo = await fecharCaixaAtomico({
        data: dataInicio,
        confirmarSobrescrita,
      });
      setCaixaEncerrado(salvo);
      setN8nStatus('success');
    } catch (error: unknown) {
      console.error('Erro ao fechar caixa:', error);
      alert(error instanceof Error ? error.message : 'Erro ao fechar caixa.');
      setN8nStatus('error');
    } finally {
      setEnviandoN8n(false);
      setTimeout(() => setN8nStatus('idle'), 5000);
    }
  };

  const enviarWhatsApp = async () => {
    const webhookUrl = localStorage.getItem('n8n_webhook_url');

    if (!webhookUrl) {
      alert('Por favor, configure a URL do webhook do n8n nas Configurações.');
      return;
    }

    setEnviandoWhats(true);
    setWhatsStatus('idle');

    try {
      const payload = {
        event: 'relatorio_financeiro',
        dataInicio,
        dataFim,
        faturamentoTotal,
        ticketMedio,
        totalPedidos: pedidos.length,
        totalCancelados: pedidosCancelados.length,
        valorEstornadoCancelamentos,
        pagamentos,
        topProdutos: topProdutos.map(([nome, dados]) => ({
          nome,
          quantidade: dados.qtd,
          receita: dados.receita,
        })),
      };

      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error('Erro na requisição pro webhook');
      }

      setWhatsStatus('success');
    } catch (error) {
      console.error('Erro ao enviar whatsapp:', error);
      setWhatsStatus('error');
    } finally {
      setEnviandoWhats(false);
      setTimeout(() => setWhatsStatus('idle'), 5000);
    }
  };

  return (
    <div className="space-y-6 pb-10">
      <div className="flex flex-col md:flex-row justify-between md:items-end gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-100">Relatórios Financeiros</h1>
          <p className="text-gray-400">
            Analise os resultados oficiais confirmados (fuso America/Sao_Paulo)
          </p>
        </div>

        <div className="flex items-end gap-4 bg-gray-900 p-4 rounded-xl border border-gray-800">
          <div>
            <label
              className="block text-xs font-medium text-gray-400 mb-1 cursor-pointer"
              htmlFor="data-inicio"
            >
              Data Inicial
            </label>
            <input
              id="data-inicio"
              type="date"
              value={dataInicio}
              onChange={(e) => setDataInicio(e.target.value)}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker();
                } catch {
                  // navegador sem showPicker
                }
              }}
              className="bg-gray-950 border border-gray-800 rounded-lg p-2 text-gray-100 text-sm cursor-pointer w-full"
            />
          </div>
          <div>
            <label
              className="block text-xs font-medium text-gray-400 mb-1 cursor-pointer"
              htmlFor="data-fim"
            >
              Data Final
            </label>
            <input
              id="data-fim"
              type="date"
              value={dataFim}
              onChange={(e) => setDataFim(e.target.value)}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker();
                } catch {
                  // navegador sem showPicker
                }
              }}
              className="bg-gray-950 border border-gray-800 rounded-lg p-2 text-gray-100 text-sm cursor-pointer w-full"
            />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-4">
        <button
          onClick={() => void salvarRelatorio()}
          disabled={enviandoN8n || loading}
          className="bg-[#00c996] hover:bg-[#00a87d] text-white px-5 py-3 rounded-xl font-bold flex items-center gap-2 transition-all disabled:opacity-50 cursor-pointer"
        >
          <Send size={20} />
          {enviandoN8n ? 'Salvando...' : 'FECHAR CAIXA'}
        </button>

        <button
          onClick={() => void enviarWhatsApp()}
          disabled={enviandoWhats || loading}
          className="bg-[#25D366] hover:bg-[#128C7E] text-white px-5 py-3 rounded-xl font-bold flex items-center gap-2 transition-all disabled:opacity-50 cursor-pointer"
        >
          <MessageCircle size={20} />
          {enviandoWhats ? 'Enviando...' : 'ENVIAR WHATSAPP'}
        </button>

        {n8nStatus === 'success' && (
          <div className="flex items-center gap-2 text-green-400 bg-green-500/10 px-4 py-3 rounded-xl">
            <CheckCircle2 size={20} /> Caixa fechado com sucesso! (Salvo no banco)
          </div>
        )}
        {n8nStatus === 'error' && (
          <div className="flex items-center gap-2 text-red-400 bg-red-500/10 px-4 py-3 rounded-xl">
            <AlertCircle size={20} /> Erro ao fechar caixa.
          </div>
        )}

        {whatsStatus === 'success' && (
          <div className="flex items-center gap-2 text-green-400 bg-green-500/10 px-4 py-3 rounded-xl">
            <CheckCircle2 size={20} /> Relatório enviado pro WhatsApp!
          </div>
        )}
        {whatsStatus === 'error' && (
          <div className="flex items-center gap-2 text-red-400 bg-red-500/10 px-4 py-3 rounded-xl">
            <AlertCircle size={20} /> Erro ao enviar WhatsApp.
          </div>
        )}
      </div>

      {/* Registro preservado de Caixa Encerrado para a data única selecionada */}
      {caixaEncerrado && dataInicio === dataFim && (
        <div className="bg-gray-900/80 border border-emerald-500/30 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-xl bg-emerald-500/15 text-emerald-400">
              <Lock size={18} />
            </div>
            <div>
              <p className="font-bold text-emerald-300">
                Caixa Encerrado em {formatDateBRSaoPaulo(caixaEncerrado.data)} (preservado)
              </p>
              <p className="text-xs text-gray-400">
                Fechado em{' '}
                {caixaEncerrado.fechado_em
                  ? formatDateTimeSaoPaulo(caixaEncerrado.fechado_em)
                  : formatDateTimeSaoPaulo(caixaEncerrado.created_at)}
                {caixaEncerrado.fechado_por ? ` por ${caixaEncerrado.fechado_por}` : ''}
              </p>
            </div>
          </div>
          <div className="text-right">
            <p className="text-xs text-gray-400">Valor do Fechamento Original</p>
            <p className="font-bold text-gray-100">
              R$ {Number(caixaEncerrado.faturamento_total || 0).toFixed(2)} (
              {caixaEncerrado.total_pedidos} pedidos)
            </p>
          </div>
        </div>
      )}

      {loading ? (
        <div className="text-center p-10 text-gray-500">Carregando relatório...</div>
      ) : (
        <>
          {/* Cards de Resumo */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <div className="flex items-center gap-3 mb-4">
                <div className="bg-green-500/20 p-3 rounded-xl">
                  <DollarSign className="text-green-500" size={24} />
                </div>
                <h3 className="text-gray-400 font-medium">Faturamento Total</h3>
              </div>
              <p className="text-3xl font-bold text-gray-100">R$ {faturamentoTotal.toFixed(2)}</p>
            </div>

            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <div className="flex items-center gap-3 mb-4">
                <div className="bg-blue-500/20 p-3 rounded-xl">
                  <ShoppingBag className="text-blue-500" size={24} />
                </div>
                <h3 className="text-gray-400 font-medium">Pedidos Confirmados</h3>
              </div>
              <p className="text-3xl font-bold text-gray-100">{pedidos.length}</p>
            </div>

            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <div className="flex items-center gap-3 mb-4">
                <div className="bg-purple-500/20 p-3 rounded-xl">
                  <Calendar className="text-purple-500" size={24} />
                </div>
                <h3 className="text-gray-400 font-medium">Ticket Médio</h3>
              </div>
              <p className="text-3xl font-bold text-gray-100">R$ {ticketMedio.toFixed(2)}</p>
            </div>

            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <div className="flex items-center gap-3 mb-4">
                <div className="bg-red-500/20 p-3 rounded-xl">
                  <Ban className="text-red-400" size={24} />
                </div>
                <h3 className="text-gray-400 font-medium">Estornos / Cancelados</h3>
              </div>
              <p className="text-2xl font-bold text-red-400">
                R$ {valorEstornadoCancelamentos.toFixed(2)}
              </p>
              <p className="text-xs text-gray-400 mt-1">
                {pedidosCancelados.length} cancelado(s)
                {devolucoesFinanceirasPendentes > 0
                  ? ` · ${devolucoesFinanceirasPendentes} devol. pendente(s)`
                  : ''}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Formas de Pagamento */}
            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <h3 className="text-xl font-bold text-white mb-6">Receita por Pagamento</h3>
              <div className="space-y-4">
                {Object.keys(pagamentos).length === 0 ? (
                  <p className="text-gray-500 text-sm">Nenhum dado no período.</p>
                ) : (
                  Object.entries(pagamentos).map(([forma, valor]) => (
                    <div
                      key={forma}
                      className="flex justify-between items-center p-3 bg-gray-950 rounded-lg"
                    >
                      <span className="font-medium text-gray-300">{forma}</span>
                      <span className="font-bold text-green-400">R$ {valor.toFixed(2)}</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Top Produtos */}
            <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
              <h3 className="text-xl font-bold text-white mb-6">Top 10 Produtos Mais Vendidos</h3>
              <div className="space-y-3 max-h-80 overflow-y-auto pr-2">
                {topProdutos.length === 0 ? (
                  <p className="text-gray-500 text-sm">Nenhum dado no período.</p>
                ) : (
                  topProdutos.map(([nome, dados], index) => (
                    <div
                      key={nome}
                      className="flex items-center gap-4 p-3 bg-gray-950 rounded-lg"
                    >
                      <div className="w-8 h-8 flex items-center justify-center bg-gray-800 rounded-full font-bold text-gray-400 text-sm">
                        {index + 1}º
                      </div>
                      <div className="flex-1">
                        <p className="font-bold text-gray-200">{nome}</p>
                        <p className="text-xs text-gray-500">{dados.qtd} unidades vendidas</p>
                      </div>
                      <span className="font-bold text-green-400">
                        R$ {dados.receita.toFixed(2)}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Ajustes e Estornos Posteriores ao Fechamento de Caixa */}
          {ajustesPosFechamento.length > 0 && (
            <div className="bg-gray-900 border border-yellow-500/30 p-6 rounded-2xl space-y-4">
              <div>
                <h3 className="text-lg font-bold text-yellow-300">
                  Estornos e Alterações Posteriores ao Fechamento de Caixa
                </h3>
                <p className="text-xs text-gray-400">
                  Registros auditados de cancelamentos ou edições realizados após o caixa do dia ter
                  sido encerrado (o fechamento original permanece preservado).
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="bg-gray-950 border-b border-gray-800 text-xs text-gray-400">
                      <th className="p-3">Registro</th>
                      <th className="p-3">Caixa Orig.</th>
                      <th className="p-3">Pedido</th>
                      <th className="p-3">Tipo</th>
                      <th className="p-3 text-right">Diferença</th>
                      <th className="p-3">Usuário</th>
                      <th className="p-3">Motivo</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ajustesPosFechamento.map((aj) => (
                      <tr key={aj.id} className="border-b border-gray-800">
                        <td className="p-3 text-xs text-gray-300 whitespace-nowrap">
                          {formatDateTimeSaoPaulo(aj.data_registro)}
                        </td>
                        <td className="p-3 text-xs text-gray-300">
                          {formatDateBRSaoPaulo(aj.data_caixa_original)}
                        </td>
                        <td className="p-3 text-xs text-gray-200">
                          {aj.pedido_numero ? `#${aj.pedido_numero}` : aj.pedido_id.slice(0, 8)}
                        </td>
                        <td className="p-3 text-xs text-yellow-300">
                          {aj.tipo === 'cancelamento_pos_fechamento'
                            ? 'Cancelamento pós-caixa'
                            : 'Edição pós-caixa'}
                        </td>
                        <td
                          className={`p-3 text-right font-bold ${
                            Number(aj.diferenca_financeira) < 0 ? 'text-red-400' : 'text-green-400'
                          }`}
                        >
                          {Number(aj.diferenca_financeira) >= 0 ? '+' : '-'}R${' '}
                          {Math.abs(Number(aj.diferenca_financeira)).toFixed(2)}
                        </td>
                        <td className="p-3 text-xs text-gray-400">{aj.usuario_responsavel}</td>
                        <td className="p-3 text-xs text-gray-300">{aj.motivo}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
