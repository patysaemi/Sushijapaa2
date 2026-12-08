import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import {
  ajustarEstoqueAtomico,
  buscarConferenciaEstoque,
  buscarMovimentacoesEstoque,
} from '../lib/orderService';
import {
  clearStockOperationId,
  getOrCreateStockOperationId,
} from '../lib/offlineQueue';
import {
  formatDateBRSaoPaulo,
  formatDateTimeSaoPaulo,
  getHojeSaoPaulo,
} from '../lib/timezone';
import {
  Save,
  Search,
  AlertCircle,
  AlertTriangle,
  History,
  ClipboardCheck,
  Package,
  PlusCircle,
  MinusCircle,
  CheckCircle2,
  X,
  RefreshCw,
} from 'lucide-react';
import type {
  Produto,
  Categoria,
  EstoqueMovimentacao,
  ConferenciaEstoqueItem,
  TipoMovimentacaoEstoque,
} from '../types/database';

type TabEstoque = 'atual' | 'movimentacoes' | 'conferencia';

const TIPO_LABEL: Record<TipoMovimentacaoEstoque, { label: string; color: string }> = {
  estoque_inicial: { label: 'Estoque inicial', color: 'bg-blue-900/40 text-blue-300' },
  entrada: { label: 'Entrada', color: 'bg-emerald-900/40 text-emerald-300' },
  venda: { label: 'Venda', color: 'bg-purple-900/40 text-purple-300' },
  cancelamento: { label: 'Cancelamento', color: 'bg-orange-900/40 text-orange-300' },
  devolucao: { label: 'Devolução', color: 'bg-green-900/40 text-green-300' },
  edicao: { label: 'Edição', color: 'bg-yellow-900/40 text-yellow-300' },
  perda: { label: 'Perda', color: 'bg-red-900/40 text-red-300' },
  ajuste_manual: { label: 'Ajuste manual', color: 'bg-cyan-900/40 text-cyan-300' },
};

export default function Estoque() {
  const { user } = useAuth();
  const userId = user?.id || 'anon';
  const usuarioLabel = user?.email || 'operador';
  const navigate = useNavigate();

  const hoje = getHojeSaoPaulo();

  const [activeTab, setActiveTab] = useState<TabEstoque>('atual');

  // --- Aba 1: Estoque Atual ---
  const [produtos, setProdutos] = useState<Produto[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [estoque, setEstoque] = useState<Record<string, number>>({});
  const [estoqueOriginal, setEstoqueOriginal] = useState<Record<string, number>>({});
  const [estoqueVersao, setEstoqueVersao] = useState<Record<string, number>>({});
  const [possuiRegistroHoje, setPossuiRegistroHoje] = useState<Record<string, boolean>>({});
  const [dirtyIds, setDirtyIds] = useState<Record<string, boolean>>({});

  const [loading, setLoading] = useState(true);
  const [salvando, setSalvando] = useState(false);
  const [busca, setBusca] = useState('');
  const [categoriaFiltro, setCategoriaFiltro] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Modal de navegação com alterações não salvas
  const [showSaveModal, setShowSaveModal] = useState(false);
  const [pendingNavPath, setPendingNavPath] = useState<string | null>(null);

  // Modal de Entrada / Perda avulsa (com operation_id persistido antes do envio)
  const [movRapidaModal, setMovRapidaModal] = useState<{
    produto: Produto;
    tipo: 'entrada' | 'perda';
    scopeKey: string;
  } | null>(null);
  const [movRapidaQtd, setMovRapidaQtd] = useState('1');
  const [movRapidaMotivo, setMovRapidaMotivo] = useState('');
  const [movRapidaSalvando, setMovRapidaSalvando] = useState(false);

  // --- Aba 2: Movimentações ---
  const [movDataFiltro, setMovDataFiltro] = useState(hoje);
  const [movProdutoFiltro, setMovProdutoFiltro] = useState('');
  const [movTipoFiltro, setMovTipoFiltro] = useState<TipoMovimentacaoEstoque | ''>('');
  const [movimentacoes, setMovimentacoes] = useState<EstoqueMovimentacao[]>([]);
  const [loadingMov, setLoadingMov] = useState(false);

  // --- Aba 3: Conferência de Estoque ---
  const [confDataFiltro, setConfDataFiltro] = useState(hoje);
  const [confBusca, setConfBusca] = useState('');
  const [conferenciaItens, setConferenciaItens] = useState<ConferenciaEstoqueItem[]>([]);
  const [estoqueFisicoInput, setEstoqueFisicoInput] = useState<Record<string, string>>({});
  const [loadingConf, setLoadingConf] = useState(false);
  const [ajusteConfModal, setAjusteConfModal] = useState<{
    item: ConferenciaEstoqueItem;
    fisico: number;
    divergencia: number;
    scopeKey: string;
  } | null>(null);
  const [ajusteConfMotivo, setAjusteConfMotivo] = useState('');
  const [ajusteConfSalvando, setAjusteConfSalvando] = useState(false);

  const isDirty = Object.keys(dirtyIds).length > 0;

  const fetchData = useCallback(async () => {
    setLoading(true);
    const [{ data: cats }, { data: prods }, { data: estHoje }] = await Promise.all([
      supabase.from('categorias').select('*').order('nome'),
      supabase.from('produtos').select('*').eq('ativo', true).order('nome'),
      supabase.from('estoque_dia').select('*').eq('data', hoje),
    ]);

    if (cats) setCategorias(cats as Categoria[]);
    if (prods) setProdutos(prods as Produto[]);

    const estoqueMap: Record<string, number> = {};
    const versaoMap: Record<string, number> = {};
    const registroMap: Record<string, boolean> = {};

    if (estHoje) {
      estHoje.forEach(
        (item: { produto_id: string; quantidade_atual: number; versao?: number }) => {
          estoqueMap[item.produto_id] = item.quantidade_atual;
          versaoMap[item.produto_id] = item.versao ?? 1;
          registroMap[item.produto_id] = true;
        }
      );
    }

    if (prods) {
      prods.forEach((p: { id: string }) => {
        if (estoqueMap[p.id] === undefined) {
          estoqueMap[p.id] = 0;
          versaoMap[p.id] = 1;
          registroMap[p.id] = false;
        }
      });
    }

    setEstoqueOriginal(estoqueMap);
    setEstoqueVersao(versaoMap);
    setPossuiRegistroHoje(registroMap);
    setEstoque((prev) => {
      const merged: Record<string, number> = { ...estoqueMap };
      Object.keys(dirtyIds).forEach((pid) => {
        if (prev[pid] !== undefined) merged[pid] = prev[pid];
      });
      return merged;
    });
    setLoading(false);
  }, [hoje, dirtyIds]);

  const fetchMovimentacoes = useCallback(async () => {
    setLoadingMov(true);
    try {
      const rows = await buscarMovimentacoesEstoque({
        data: movDataFiltro || undefined,
        produtoId: movProdutoFiltro || undefined,
        tipo: movTipoFiltro,
      });
      setMovimentacoes(rows);
    } catch (err: unknown) {
      console.error('Erro ao carregar movimentações:', err);
    } finally {
      setLoadingMov(false);
    }
  }, [movDataFiltro, movProdutoFiltro, movTipoFiltro]);

  const fetchConferencia = useCallback(async () => {
    setLoadingConf(true);
    try {
      const rows = await buscarConferenciaEstoque(confDataFiltro);
      setConferenciaItens(rows);
    } catch (err: unknown) {
      console.error('Erro ao carregar conferência:', err);
    } finally {
      setLoadingConf(false);
    }
  }, [confDataFiltro]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void fetchData();
    });
    return () => {
      active = false;
    };
  }, [hoje]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      if (activeTab === 'movimentacoes') {
        void fetchMovimentacoes();
      } else if (activeTab === 'conferencia') {
        void fetchConferencia();
      }
    });
    return () => {
      active = false;
    };
  }, [activeTab, fetchMovimentacoes, fetchConferencia]);

  useEffect(() => {
    const channel = supabase
      .channel('estoque-page-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'estoque_dia' }, () => {
        void fetchData();
        if (activeTab === 'conferencia') void fetchConferencia();
      })
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'estoque_movimentacoes' },
        () => {
          if (activeTab === 'movimentacoes') void fetchMovimentacoes();
          if (activeTab === 'conferencia') void fetchConferencia();
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [activeTab, fetchData, fetchMovimentacoes, fetchConferencia]);

  useEffect(() => {
    const handleNavAttempt = (e: Event) => {
      if (isDirty) {
        e.preventDefault();
        const customEvent = e as CustomEvent<{ path: string }>;
        setPendingNavPath(customEvent.detail.path);
        setShowSaveModal(true);
      }
    };

    window.addEventListener('navigation-attempt', handleNavAttempt);
    return () => window.removeEventListener('navigation-attempt', handleNavAttempt);
  }, [isDirty]);

  const handleEstoqueChange = (produtoId: string, valor: string) => {
    const num = parseInt(valor, 10);
    const clean = Number.isNaN(num) || num < 0 ? 0 : num;
    setEstoque((prev) => ({ ...prev, [produtoId]: clean }));
    setDirtyIds((prev) => {
      const next = { ...prev };
      if (clean === (estoqueOriginal[produtoId] ?? 0) && possuiRegistroHoje[produtoId]) {
        delete next[produtoId];
      } else {
        next[produtoId] = true;
      }
      return next;
    });
  };

  /**
   * Salva SOMENTE os produtos efetivamente alterados pelo usuário, usando:
   * - UUID exclusivo persistido antes do envio (operation_id) para idempotência em oscilações;
   * - Controle de versão obrigatório (versaoEsperada) para impedir sobrescrita de vendas simultâneas.
   */
  const salvarEstoque = async (navigateAfterSave?: string) => {
    const idsParaSalvar = Object.keys(dirtyIds);
    if (idsParaSalvar.length === 0) {
      if (navigateAfterSave) navigate(navigateAfterSave);
      return;
    }

    setSalvando(true);
    setFeedback(null);

    try {
      let motivoAjuste = 'Atualização de estoque do dia';
      const temAjusteEmProdutoExistente = idsParaSalvar.some((id) => possuiRegistroHoje[id]);
      if (temAjusteEmProdutoExistente) {
        const informado = window.prompt(
          'Informe o motivo do ajuste manual para o histórico de movimentações:',
          'Ajuste de estoque do dia'
        );
        if (informado === null) {
          setSalvando(false);
          return;
        }
        if (!informado.trim()) {
          alert('O motivo é obrigatório para registrar o ajuste no histórico.');
          setSalvando(false);
          return;
        }
        motivoAjuste = informado.trim();
      }

      for (const produtoId of idsParaSalvar) {
        const novaQtd = estoque[produtoId] ?? 0;
        const jaTemRegistro = Boolean(possuiRegistroHoje[produtoId]);
        const scopeKey = `estoque-save:${hoje}:${produtoId}:${novaQtd}`;
        const operationId = await getOrCreateStockOperationId(userId, scopeKey);

        await ajustarEstoqueAtomico({
          operationId,
          produtoId,
          tipo: jaTemRegistro ? 'ajuste_manual' : 'estoque_inicial',
          quantidade: novaQtd,
          motivo: jaTemRegistro ? motivoAjuste : 'Definição de estoque inicial do dia',
          usuario: usuarioLabel,
          data: hoje,
          versaoEsperada: jaTemRegistro ? estoqueVersao[produtoId] ?? 1 : null,
        });

        await clearStockOperationId(userId, scopeKey);
      }

      setDirtyIds({});
      await fetchData();
      setFeedback({
        type: 'success',
        text: `${idsParaSalvar.length} produto(s) atualizado(s) com segurança e registrado(s) em Movimentações.`,
      });

      if (navigateAfterSave) {
        navigate(navigateAfterSave);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Erro ao salvar estoque.';
      // Em caso de conflito de versão (venda simultânea), recarrega saldos oficiais do Supabase
      if (msg.toLowerCase().includes('alterado por outra venda') || msg.toLowerCase().includes('versão')) {
        setDirtyIds({});
        await fetchData();
      }
      setFeedback({ type: 'error', text: msg });
      alert('Erro ao salvar estoque: ' + msg);
    } finally {
      setSalvando(false);
    }
  };

  const abrirMovRapida = async (produto: Produto, tipo: 'entrada' | 'perda') => {
    const scopeKey = `mov-rapida:${hoje}:${tipo}:${produto.id}`;
    // Garante geração e persistência do UUID da operação antes mesmo do primeiro envio
    await getOrCreateStockOperationId(userId, scopeKey);
    setMovRapidaModal({ produto, tipo, scopeKey });
    setMovRapidaQtd('1');
    setMovRapidaMotivo('');
  };

  const fecharMovRapida = async () => {
    if (movRapidaModal) {
      await clearStockOperationId(userId, movRapidaModal.scopeKey);
    }
    setMovRapidaModal(null);
  };

  const handleSalvarMovRapida = async () => {
    if (!movRapidaModal || movRapidaSalvando) return;
    const qtd = parseInt(movRapidaQtd, 10);
    if (Number.isNaN(qtd) || qtd <= 0) {
      alert('Informe uma quantidade maior que zero.');
      return;
    }
    if (!movRapidaMotivo.trim()) {
      alert('Informe o motivo da movimentação.');
      return;
    }

    setMovRapidaSalvando(true);
    setFeedback(null);
    try {
      const operationId = await getOrCreateStockOperationId(userId, movRapidaModal.scopeKey);

      const res = await ajustarEstoqueAtomico({
        operationId,
        produtoId: movRapidaModal.produto.id,
        tipo: movRapidaModal.tipo,
        quantidade: qtd,
        motivo: movRapidaMotivo.trim(),
        usuario: usuarioLabel,
        data: hoje,
      });

      await clearStockOperationId(userId, movRapidaModal.scopeKey);
      setMovRapidaModal(null);
      setMovRapidaQtd('1');
      setMovRapidaMotivo('');
      await fetchData();
      setFeedback({
        type: 'success',
        text: res.idempotente
          ? `Operação já registrada anteriormente no Supabase (duplicidade evitada).`
          : movRapidaModal.tipo === 'entrada'
            ? `Entrada de +${qtd} un. de ${movRapidaModal.produto.nome} registrada no estoque.`
            : `Perda de -${qtd} un. de ${movRapidaModal.produto.nome} registrada no estoque.`,
      });
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Erro ao registrar movimentação.');
    } finally {
      setMovRapidaSalvando(false);
    }
  };

  const abrirAjusteConferencia = async (item: ConferenciaEstoqueItem, fisico: number) => {
    const scopeKey = `conf:${confDataFiltro}:${item.produto_id}:${fisico}`;
    await getOrCreateStockOperationId(userId, scopeKey);
    setAjusteConfModal({
      item,
      fisico,
      divergencia: fisico - item.estoque_calculado,
      scopeKey,
    });
    setAjusteConfMotivo('');
  };

  const fecharAjusteConferencia = async () => {
    if (ajusteConfModal) {
      await clearStockOperationId(userId, ajusteConfModal.scopeKey);
    }
    setAjusteConfModal(null);
  };

  const handleAplicarAjusteConferencia = async () => {
    if (!ajusteConfModal || ajusteConfSalvando) return;
    if (!ajusteConfMotivo.trim()) {
      alert('A justificativa é obrigatória para aplicar ajuste de conferência.');
      return;
    }

    setAjusteConfSalvando(true);
    setFeedback(null);
    try {
      const operationId = await getOrCreateStockOperationId(userId, ajusteConfModal.scopeKey);

      await ajustarEstoqueAtomico({
        operationId,
        produtoId: ajusteConfModal.item.produto_id,
        tipo: 'ajuste_manual',
        quantidade: ajusteConfModal.fisico,
        motivo: `Conferência de estoque: ${ajusteConfMotivo.trim()}`,
        usuario: usuarioLabel,
        data: confDataFiltro,
        versaoEsperada: ajusteConfModal.item.estoque_versao ?? 1,
        registrarConferencia: true,
        estoqueCalculadoConferencia: ajusteConfModal.item.estoque_calculado,
      });

      await clearStockOperationId(userId, ajusteConfModal.scopeKey);
      setAjusteConfModal(null);
      setAjusteConfMotivo('');
      await Promise.all([fetchConferencia(), fetchData()]);
      setFeedback({
        type: 'success',
        text: `Ajuste de conferência aplicado para ${ajusteConfModal.item.produto_nome} e registrado no histórico.`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao aplicar ajuste.';
      if (msg.toLowerCase().includes('versão') || msg.toLowerCase().includes('alterado')) {
        await fetchConferencia();
      }
      alert(msg);
    } finally {
      setAjusteConfSalvando(false);
    }
  };

  const handleForceLeave = () => {
    setDirtyIds({});
    if (pendingNavPath) {
      navigate(pendingNavPath);
    }
  };

  const getCategoriaNome = (id: string) => {
    return categorias.find((c) => c.id === id)?.nome || 'Sem categoria';
  };

  const produtosFiltrados = produtos.filter((p) => {
    const matchBusca = p.nome.toLowerCase().includes(busca.toLowerCase());
    const matchCat = categoriaFiltro ? p.categoria_id === categoriaFiltro : true;
    return matchBusca && matchCat;
  });

  const conferenciaFiltrada = conferenciaItens.filter((item) =>
    item.produto_nome.toLowerCase().includes(confBusca.toLowerCase())
  );

  const possuiSaldoReferenciaMigracao = conferenciaItens.some(
    (i) => i.saldo_referencia_migracao !== null && i.saldo_referencia_migracao !== undefined
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row justify-between md:items-center gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-100">Estoque do Dia</h1>
          <p className="text-gray-400">
            Abasteça os itens disponíveis para venda hoje ({formatDateBRSaoPaulo(hoje)} ·
            America/Sao_Paulo)
          </p>
        </div>

        {activeTab === 'atual' && (
          <button
            onClick={() => void salvarEstoque()}
            disabled={salvando || !isDirty}
            className="bg-[#00c996] hover:bg-[#00a87d] text-white px-5 py-2.5 rounded-xl font-bold flex items-center gap-2 transition-all disabled:opacity-50 shadow-lg shadow-[#00c996]/20 cursor-pointer"
          >
            <Save size={20} />{' '}
            {salvando
              ? 'Salvando...'
              : isDirty
                ? `Salvar Alterações (${Object.keys(dirtyIds).length})`
                : 'Salvar Estoque'}
          </button>
        )}
      </div>

      {/* Abas dentro de Estoque do Dia */}
      <div className="flex flex-wrap gap-2 bg-gray-900 border border-gray-800 p-1.5 rounded-2xl w-fit">
        <button
          type="button"
          onClick={() => setActiveTab('atual')}
          className={`px-4 py-2 rounded-xl text-sm font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
            activeTab === 'atual'
              ? 'bg-red-500 text-white shadow-lg shadow-red-500/20'
              : 'text-gray-400 hover:text-white hover:bg-gray-800'
          }`}
        >
          <Package size={16} />
          Estoque Atual
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('movimentacoes')}
          className={`px-4 py-2 rounded-xl text-sm font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
            activeTab === 'movimentacoes'
              ? 'bg-red-500 text-white shadow-lg shadow-red-500/20'
              : 'text-gray-400 hover:text-white hover:bg-gray-800'
          }`}
        >
          <History size={16} />
          Movimentações
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('conferencia')}
          className={`px-4 py-2 rounded-xl text-sm font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
            activeTab === 'conferencia'
              ? 'bg-red-500 text-white shadow-lg shadow-red-500/20'
              : 'text-gray-400 hover:text-white hover:bg-gray-800'
          }`}
        >
          <ClipboardCheck size={16} />
          Conferência de Estoque
        </button>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl border flex items-center justify-between text-sm ${
            feedback.type === 'success'
              ? 'bg-green-950/40 border-green-500/30 text-green-300'
              : 'bg-red-950/40 border-red-500/30 text-red-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 size={18} />
            ) : (
              <AlertTriangle size={18} />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            onClick={() => setFeedback(null)}
            className="text-gray-400 hover:text-white cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* ===================== ABA 1: ESTOQUE ATUAL ===================== */}
      {activeTab === 'atual' && (
        <>
          <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex flex-col sm:flex-row gap-4">
            <div className="relative flex-1">
              <Search
                className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400"
                size={20}
              />
              <input
                type="text"
                placeholder="Buscar produto..."
                value={busca}
                onChange={(e) => setBusca(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg pl-10 pr-4 py-3 text-gray-100 focus:outline-none focus:border-red-500"
              />
            </div>
            <select
              value={categoriaFiltro}
              onChange={(e) => setCategoriaFiltro(e.target.value)}
              className="bg-gray-950 border border-gray-800 rounded-lg px-4 py-3 text-gray-100 focus:outline-none focus:border-red-500 sm:w-64"
            >
              <option value="">Todas as Categorias</option>
              {categorias.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.nome}
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="text-center text-gray-500 py-12">Carregando estoque...</div>
          ) : produtosFiltrados.length === 0 ? (
            <div className="text-center text-gray-500 py-12">Nenhum produto encontrado.</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {produtosFiltrados.map((produto) => {
                const qtd = estoque[produto.id] || 0;
                const alterado = Boolean(dirtyIds[produto.id]);
                return (
                  <div
                    key={produto.id}
                    className={`bg-gray-900 border rounded-xl p-4 flex flex-col gap-3 transition-colors ${
                      alterado
                        ? 'border-yellow-500/60'
                        : qtd <= 5
                          ? 'border-red-900/50'
                          : 'border-gray-800'
                    }`}
                  >
                    <div className="flex items-center gap-4">
                      {produto.imagem_url ? (
                        <img
                          src={produto.imagem_url}
                          alt={produto.nome}
                          className="w-16 h-16 rounded-lg object-cover"
                        />
                      ) : (
                        <div className="w-16 h-16 rounded-lg bg-gray-800 flex items-center justify-center text-xs text-gray-500">
                          Sem Img
                        </div>
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="text-xs text-red-400 font-bold mb-1">
                          {getCategoriaNome(produto.categoria_id)}
                        </div>
                        <h3 className="font-bold text-gray-100 line-clamp-1">{produto.nome}</h3>
                        {qtd <= 5 && (
                          <div className="text-xs text-red-500 flex items-center gap-1 mt-1">
                            <AlertCircle size={12} />{' '}
                            {qtd === 0 ? 'Sem estoque' : 'Estoque baixo'}
                          </div>
                        )}
                      </div>

                      <div className="w-24">
                        <input
                          type="number"
                          min="0"
                          value={qtd === 0 ? '' : qtd}
                          onChange={(e) => handleEstoqueChange(produto.id, e.target.value)}
                          placeholder="0"
                          className="w-full bg-gray-950 border border-gray-700 focus:border-red-500 rounded-lg p-3 text-center text-xl font-bold text-white outline-none"
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-2 border-t border-gray-800/80 text-xs">
                      <span className="text-gray-500">
                        {alterado
                          ? 'Alterado (pendente salvar)'
                          : `Saldo oficial (v${estoqueVersao[produto.id] ?? 1})`}
                      </span>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => void abrirMovRapida(produto, 'entrada')}
                          className="px-2 py-1 rounded-md bg-emerald-950/60 hover:bg-emerald-900/60 text-emerald-300 border border-emerald-500/20 flex items-center gap-1 cursor-pointer"
                        >
                          <PlusCircle size={12} /> Entrada
                        </button>
                        <button
                          type="button"
                          onClick={() => void abrirMovRapida(produto, 'perda')}
                          className="px-2 py-1 rounded-md bg-red-950/60 hover:bg-red-900/60 text-red-300 border border-red-500/20 flex items-center gap-1 cursor-pointer"
                        >
                          <MinusCircle size={12} /> Perda
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ===================== ABA 2: MOVIMENTAÇÕES ===================== */}
      {activeTab === 'movimentacoes' && (
        <div className="space-y-4">
          <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex flex-wrap items-end gap-4">
            <div>
              <label className="block text-xs text-gray-400 mb-1">Data</label>
              <input
                type="date"
                value={movDataFiltro}
                onChange={(e) => setMovDataFiltro(e.target.value)}
                className="bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              />
            </div>

            <div className="min-w-[200px] flex-1">
              <label className="block text-xs text-gray-400 mb-1">Produto</label>
              <select
                value={movProdutoFiltro}
                onChange={(e) => setMovProdutoFiltro(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              >
                <option value="">Todos os produtos</option>
                {produtos.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.nome}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-[180px]">
              <label className="block text-xs text-gray-400 mb-1">Tipo de operação</label>
              <select
                value={movTipoFiltro}
                onChange={(e) => setMovTipoFiltro(e.target.value as TipoMovimentacaoEstoque | '')}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              >
                <option value="">Todos os tipos</option>
                <option value="estoque_inicial">Estoque inicial</option>
                <option value="entrada">Entrada</option>
                <option value="venda">Venda</option>
                <option value="cancelamento">Cancelamento</option>
                <option value="devolucao">Devolução</option>
                <option value="edicao">Edição</option>
                <option value="perda">Perda</option>
                <option value="ajuste_manual">Ajuste manual</option>
              </select>
            </div>

            <button
              type="button"
              onClick={() => void fetchMovimentacoes()}
              className="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-sm text-gray-200 flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} /> Atualizar
            </button>
          </div>

          <div className="text-xs text-gray-400 bg-gray-900/60 border border-gray-800 rounded-xl px-4 py-2.5">
            Histórico imutável de auditoria: movimentações não podem ser editadas ou apagadas
            diretamente. Eventuais correções geram novas movimentações compensatórias.
          </div>

          <div className="bg-gray-900 border border-gray-800 rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-gray-950 border-b border-gray-800 text-xs text-gray-400">
                    <th className="p-3">Data / Horário</th>
                    <th className="p-3">Produto</th>
                    <th className="p-3">Tipo</th>
                    <th className="p-3 text-center">Saldo Ant.</th>
                    <th className="p-3 text-center">Movimentado</th>
                    <th className="p-3 text-center">Saldo Post.</th>
                    <th className="p-3 text-center">Pedido</th>
                    <th className="p-3">Usuário</th>
                    <th className="p-3">Motivo</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingMov ? (
                    <tr>
                      <td colSpan={9} className="p-6 text-center text-gray-500">
                        Carregando movimentações...
                      </td>
                    </tr>
                  ) : movimentacoes.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="p-6 text-center text-gray-500">
                        Nenhuma movimentação registrada para os filtros selecionados.
                      </td>
                    </tr>
                  ) : (
                    movimentacoes.map((m) => {
                      const badge = TIPO_LABEL[m.tipo] || {
                        label: m.tipo,
                        color: 'bg-gray-800 text-gray-300',
                      };
                      return (
                        <tr key={m.id} className="border-b border-gray-800 hover:bg-gray-800/40">
                          <td className="p-3 text-gray-300 whitespace-nowrap text-xs">
                            {formatDateTimeSaoPaulo(m.data_hora)}
                          </td>
                          <td className="p-3 font-semibold text-gray-100">{m.produto_nome}</td>
                          <td className="p-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded-full text-xs font-medium ${badge.color}`}
                            >
                              {badge.label}
                            </span>
                          </td>
                          <td className="p-3 text-center text-gray-400">{m.saldo_anterior}</td>
                          <td
                            className={`p-3 text-center font-bold ${
                              m.quantidade_movimentada > 0
                                ? 'text-green-400'
                                : m.quantidade_movimentada < 0
                                  ? 'text-red-400'
                                  : 'text-orange-400'
                            }`}
                          >
                            {m.quantidade_movimentada > 0
                              ? `+${m.quantidade_movimentada}`
                              : m.quantidade_movimentada}
                          </td>
                          <td className="p-3 text-center font-bold text-gray-100">
                            {m.saldo_posterior}
                          </td>
                          <td className="p-3 text-center text-xs text-gray-300">
                            {m.pedido_numero ? `#${m.pedido_numero}` : '-'}
                          </td>
                          <td className="p-3 text-xs text-gray-400">{m.usuario_responsavel}</td>
                          <td className="p-3 text-xs text-gray-300 max-w-xs">{m.motivo}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ===================== ABA 3: CONFERÊNCIA DE ESTOQUE ===================== */}
      {activeTab === 'conferencia' && (
        <div className="space-y-4">
          <div className="bg-gray-900 border border-gray-800 rounded-2xl p-4 flex flex-wrap items-end gap-4">
            <div>
              <label className="block text-xs text-gray-400 mb-1">Data da Conferência</label>
              <input
                type="date"
                value={confDataFiltro}
                onChange={(e) => e.target.value && setConfDataFiltro(e.target.value)}
                className="bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              />
            </div>

            <div className="flex-1 min-w-[200px]">
              <label className="block text-xs text-gray-400 mb-1">Filtrar produto</label>
              <input
                type="text"
                placeholder="Buscar produto na conferência..."
                value={confBusca}
                onChange={(e) => setConfBusca(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg px-3 py-2 text-sm text-gray-100"
              />
            </div>

            <button
              type="button"
              onClick={() => void fetchConferencia()}
              className="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-sm text-gray-200 flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} /> Recalcular
            </button>
          </div>

          {possuiSaldoReferenciaMigracao && (
            <div className="text-xs text-blue-300 bg-blue-950/30 border border-blue-500/30 rounded-xl px-4 py-2.5">
              Esta data possui <strong>saldo de referência capturado na migração</strong>: o estoque
              calculado considera integralmente tanto as operações anteriores quanto as posteriores à
              migração, sem inventar movimentações históricas.
            </div>
          )}

          <div className="bg-gray-900 border border-gray-800 rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-gray-950 border-b border-gray-800 text-xs text-gray-400">
                    <th className="p-3">Produto</th>
                    <th className="p-3 text-center">Inicial</th>
                    <th className="p-3 text-center">Entradas</th>
                    <th className="p-3 text-center">Vendas</th>
                    <th className="p-3 text-center">Devol.</th>
                    <th className="p-3 text-center">Perdas</th>
                    <th className="p-3 text-center">Ajustes</th>
                    <th className="p-3 text-center">Calculado</th>
                    <th className="p-3 text-center">Físico Informado</th>
                    <th className="p-3 text-center">Divergência</th>
                    <th className="p-3 text-right">Ação</th>
                  </tr>
                </thead>
                <tbody>
                  {loadingConf ? (
                    <tr>
                      <td colSpan={11} className="p-6 text-center text-gray-500">
                        Calculando conferência de estoque...
                      </td>
                    </tr>
                  ) : conferenciaFiltrada.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="p-6 text-center text-gray-500">
                        Nenhum produto encontrado para conferência.
                      </td>
                    </tr>
                  ) : (
                    conferenciaFiltrada.map((item) => {
                      const rawFisico = estoqueFisicoInput[item.produto_id];
                      const hasFisico = rawFisico !== undefined && rawFisico !== '';
                      const fisicoNum = hasFisico ? parseInt(rawFisico, 10) : null;
                      const divergencia =
                        fisicoNum !== null && !Number.isNaN(fisicoNum)
                          ? fisicoNum - item.estoque_calculado
                          : item.estoque_atual_sistema - item.estoque_calculado;
                      const temDivergencia = divergencia !== 0;

                      return (
                        <tr
                          key={item.produto_id}
                          className={`border-b border-gray-800 ${
                            temDivergencia ? 'bg-red-950/20' : 'hover:bg-gray-800/40'
                          }`}
                        >
                          <td className="p-3">
                            <div className="font-bold text-gray-100">{item.produto_nome}</div>
                            <div className="text-[11px] text-gray-500">{item.categoria_nome}</div>
                          </td>
                          <td className="p-3 text-center text-gray-300">{item.estoque_inicial}</td>
                          <td className="p-3 text-center text-emerald-400">+{item.entradas}</td>
                          <td className="p-3 text-center text-purple-300">-{item.vendas}</td>
                          <td className="p-3 text-center text-green-400">+{item.devolucoes}</td>
                          <td className="p-3 text-center text-orange-400">{item.perdas}</td>
                          <td className="p-3 text-center text-cyan-300">
                            {item.ajustes > 0 ? `+${item.ajustes}` : item.ajustes}
                          </td>
                          <td className="p-3 text-center font-bold text-white">
                            {item.estoque_calculado}
                          </td>
                          <td className="p-3 text-center">
                            <input
                              type="number"
                              min={0}
                              placeholder={String(item.estoque_atual_sistema)}
                              value={rawFisico ?? ''}
                              onChange={(e) =>
                                setEstoqueFisicoInput((prev) => ({
                                  ...prev,
                                  [item.produto_id]: e.target.value,
                                }))
                              }
                              className="w-20 bg-gray-950 border border-gray-700 focus:border-red-500 rounded-lg px-2 py-1.5 text-center font-bold text-gray-100"
                            />
                          </td>
                          <td className="p-3 text-center">
                            <span
                              className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                                temDivergencia
                                  ? 'bg-red-600/30 text-red-400 border border-red-500/40'
                                  : 'bg-green-900/30 text-green-400'
                              }`}
                            >
                              {divergencia > 0 ? `+${divergencia}` : divergencia}
                            </span>
                          </td>
                          <td className="p-3 text-right">
                            <button
                              type="button"
                              disabled={!hasFisico || fisicoNum === null || Number.isNaN(fisicoNum)}
                              onClick={() => {
                                if (fisicoNum === null || Number.isNaN(fisicoNum)) return;
                                void abrirAjusteConferencia(item, Math.max(0, fisicoNum));
                              }}
                              className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold disabled:opacity-30 cursor-pointer"
                            >
                              Ajustar
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Modal Entrada / Perda Rápida */}
      {movRapidaModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-gray-800 rounded-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex justify-between items-center">
              <h2 className="text-xl font-bold text-white">
                {movRapidaModal.tipo === 'entrada' ? 'Registrar Entrada' : 'Registrar Perda'}
              </h2>
              <button
                disabled={movRapidaSalvando}
                onClick={() => void fecharMovRapida()}
                className="text-gray-400 hover:text-white cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <p className="text-sm text-gray-300">
              Produto: <strong>{movRapidaModal.produto.nome}</strong> (Saldo atual:{' '}
              {estoqueOriginal[movRapidaModal.produto.id] ?? 0})
            </p>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Quantidade</label>
              <input
                type="number"
                min={1}
                value={movRapidaQtd}
                onChange={(e) => setMovRapidaQtd(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg p-3 text-gray-100"
              />
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Motivo / Justificativa *</label>
              <input
                type="text"
                placeholder={
                  movRapidaModal.tipo === 'entrada'
                    ? 'Ex.: Reposição durante o expediente'
                    : 'Ex.: Produto avariado ou descartado'
                }
                value={movRapidaMotivo}
                onChange={(e) => setMovRapidaMotivo(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-lg p-3 text-gray-100"
              />
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={movRapidaSalvando}
                onClick={() => void fecharMovRapida()}
                className="px-4 py-2 rounded-lg bg-gray-800 text-gray-300 text-sm cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={movRapidaSalvando || !movRapidaMotivo.trim()}
                onClick={() => void handleSalvarMovRapida()}
                className={`px-4 py-2 rounded-lg text-white text-sm font-bold disabled:opacity-40 cursor-pointer ${
                  movRapidaModal.tipo === 'entrada'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-red-600 hover:bg-red-700'
                }`}
              >
                {movRapidaSalvando ? 'Registrando...' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Ajuste de Conferência (Justificativa Obrigatória + Controle de Versão) */}
      {ajusteConfModal && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-red-500/40 rounded-2xl w-full max-w-md p-6 space-y-4">
            <div className="flex justify-between items-center">
              <h2 className="text-xl font-bold text-white">Ajustar Divergência</h2>
              <button
                disabled={ajusteConfSalvando}
                onClick={() => void fecharAjusteConferencia()}
                className="text-gray-400 hover:text-white cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <div className="bg-gray-950 border border-gray-800 rounded-xl p-3 text-sm space-y-1">
              <p className="font-bold text-white">{ajusteConfModal.item.produto_nome}</p>
              <p className="text-gray-400">
                Estoque calculado:{' '}
                <strong className="text-white">{ajusteConfModal.item.estoque_calculado}</strong>
              </p>
              <p className="text-gray-400">
                Estoque físico informado:{' '}
                <strong className="text-white">{ajusteConfModal.fisico}</strong>
              </p>
              <p
                className={
                  ajusteConfModal.divergencia !== 0
                    ? 'text-red-400 font-bold'
                    : 'text-green-400'
                }
              >
                Divergência:{' '}
                {ajusteConfModal.divergencia > 0
                  ? `+${ajusteConfModal.divergencia}`
                  : ajusteConfModal.divergencia}
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-200 mb-1">
                Justificativa obrigatória *
              </label>
              <textarea
                rows={3}
                placeholder="Explique o motivo da divergência encontrada na contagem física..."
                value={ajusteConfMotivo}
                onChange={(e) => setAjusteConfMotivo(e.target.value)}
                className="w-full bg-gray-950 border border-gray-800 rounded-xl p-3 text-sm text-gray-100 focus:outline-none focus:border-red-500"
              />
            </div>

            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={ajusteConfSalvando}
                onClick={() => void fecharAjusteConferencia()}
                className="px-4 py-2 rounded-lg bg-gray-800 text-gray-300 text-sm cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={ajusteConfSalvando || !ajusteConfMotivo.trim()}
                onClick={() => void handleAplicarAjusteConferencia()}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-40 cursor-pointer"
              >
                {ajusteConfSalvando ? 'Aplicando...' : 'Confirmar Ajuste'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Salvar Alterações ao sair da página */}
      {showSaveModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border-2 border-red-500 rounded-3xl w-full max-w-lg p-8 shadow-2xl shadow-red-500/20 text-center transform scale-100 transition-all">
            <div className="w-24 h-24 bg-red-500/10 rounded-full flex items-center justify-center mx-auto mb-6">
              <AlertTriangle size={48} className="text-red-500" />
            </div>

            <h2 className="text-3xl font-bold text-white mb-4">Atenção!</h2>
            <p className="text-xl text-gray-300 mb-8">
              Você alterou o estoque do dia mas{' '}
              <strong className="text-white">ainda não salvou</strong>.<br />
              Deseja salvar antes de sair?
            </p>

            <div className="flex flex-col gap-3">
              <button
                onClick={() => {
                  setShowSaveModal(false);
                  void salvarEstoque(pendingNavPath || undefined);
                }}
                disabled={salvando}
                className="w-full bg-red-600 hover:bg-red-700 text-white font-bold text-xl py-4 rounded-xl flex items-center justify-center gap-2 transition-all shadow-lg shadow-red-600/30 cursor-pointer"
              >
                <Save size={24} /> {salvando ? 'Salvando...' : 'Salvar e Sair'}
              </button>

              <button
                onClick={handleForceLeave}
                className="w-full bg-gray-800 hover:bg-gray-700 text-gray-300 font-bold text-lg py-4 rounded-xl transition-all cursor-pointer"
              >
                Sair sem salvar
              </button>

              <button
                onClick={() => setShowSaveModal(false)}
                className="mt-2 text-gray-500 hover:text-white underline text-sm cursor-pointer"
              >
                Cancelar e continuar na página
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
