import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import {
  formatDateShortSaoPaulo,
  getDataOperacionalFromISO,
  getHojeSaoPaulo,
  getLastDaysSaoPaulo,
  getSaoPauloDayBoundsISO,
  getSaoPauloRangeBoundsISO,
} from '../lib/timezone';
import {
  TrendingUp,
  ShoppingBag,
  Banknote,
  Calendar as CalendarIcon,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';

type ChartPoint = {
  name: string;
  total: number;
};

export default function Dashboard() {
  const [data, setData] = useState<ChartPoint[]>([]);
  const [metrics, setMetrics] = useState({
    totalPedidos: 0,
    faturamento: 0,
    ticketMedio: 0,
  });
  const [selectedDateStr, setSelectedDateStr] = useState<string>(() => getHojeSaoPaulo());

  const fetchDashboardData = useCallback(async (dateStr: string) => {
    try {
      const { startISO, endISO } = getSaoPauloDayBoundsISO(dateStr);

      // Mesma fonte oficial dos relatórios: somente pedidos com status = 'finalizado'
      const { data: pedidos, error: pedidosError } = await supabase
        .from('pedidos')
        .select('id, total')
        .gte('data', startISO)
        .lte('data', endISO)
        .eq('status', 'finalizado');

      if (pedidosError) throw pedidosError;

      const totalPedidos = pedidos?.length || 0;
      const faturamento = Number(
        (pedidos?.reduce((acc, curr) => acc + Number(curr.total || 0), 0) || 0).toFixed(2)
      );
      const ticketMedio = totalPedidos > 0 ? faturamento / totalPedidos : 0;

      setMetrics({
        totalPedidos,
        faturamento,
        ticketMedio,
      });

      // Busca últimos 7 dias em uma única consulta no fuso oficial America/Sao_Paulo
      const last7Days = getLastDaysSaoPaulo(7);
      const { startISO: rangeStart, endISO: rangeEnd } = getSaoPauloRangeBoundsISO(
        last7Days[0],
        last7Days[last7Days.length - 1]
      );

      const { data: rangeOrders } = await supabase
        .from('pedidos')
        .select('total, data, data_operacional')
        .gte('data', rangeStart)
        .lte('data', rangeEnd)
        .eq('status', 'finalizado');

      const totalsByDay = new Map<string, number>();
      last7Days.forEach((d) => totalsByDay.set(d, 0));

      (rangeOrders || []).forEach(
        (ord: { total: number; data: string; data_operacional?: string | null }) => {
          const dayKey = ord.data_operacional || getDataOperacionalFromISO(ord.data);
          if (totalsByDay.has(dayKey)) {
            totalsByDay.set(
              dayKey,
              Number(((totalsByDay.get(dayKey) || 0) + Number(ord.total || 0)).toFixed(2))
            );
          }
        }
      );

      const chartData: ChartPoint[] = last7Days.map((dayStr) => ({
        name: formatDateShortSaoPaulo(dayStr),
        total: totalsByDay.get(dayStr) || 0,
      }));

      setData(chartData);
    } catch (error) {
      console.error('Erro ao buscar dados:', error);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void fetchDashboardData(selectedDateStr);
    });
    return () => {
      active = false;
    };
  }, [selectedDateStr, fetchDashboardData]);

  // Atualiza Dashboard imediatamente em caso de novas vendas, edições ou cancelamentos
  useEffect(() => {
    const channel = supabase
      .channel('dashboard-pedidos-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos' }, () => {
        void fetchDashboardData(selectedDateStr);
      })
      .subscribe();

    const onSynced = () => void fetchDashboardData(selectedDateStr);
    window.addEventListener('sushi-japa-orders-synced', onSynced);

    return () => {
      void supabase.removeChannel(channel);
      window.removeEventListener('sushi-japa-orders-synced', onSynced);
    };
  }, [selectedDateStr, fetchDashboardData]);

  const formatCurrency = (value: number) => {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    }).format(value);
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold text-gray-100">Dashboard</h1>
          <p className="text-gray-400">Resumo financeiro e de vendas (America/Sao_Paulo)</p>
        </div>
        <div className="flex items-center gap-2 bg-gray-900 border border-gray-800 p-2 rounded-lg">
          <CalendarIcon size={20} className="text-red-500" />
          <input
            type="date"
            className="bg-transparent border-none text-sm text-gray-100 focus:outline-none"
            value={selectedDateStr}
            onChange={(e) => {
              if (e.target.value) {
                setSelectedDateStr(e.target.value);
              }
            }}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl relative overflow-hidden group">
          <div className="absolute top-0 right-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
            <ShoppingBag size={64} className="text-red-500" />
          </div>
          <div className="relative z-10">
            <p className="text-gray-400 text-sm font-medium mb-1">Total de Pedidos</p>
            <h3 className="text-4xl font-bold text-gray-100">{metrics.totalPedidos}</h3>
          </div>
        </div>

        <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl relative overflow-hidden group">
          <div className="absolute top-0 right-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
            <Banknote size={64} className="text-red-500" />
          </div>
          <div className="relative z-10">
            <p className="text-gray-400 text-sm font-medium mb-1">Faturamento (Dia)</p>
            <h3 className="text-4xl font-bold text-green-500">
              {formatCurrency(metrics.faturamento)}
            </h3>
          </div>
        </div>

        <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl relative overflow-hidden group">
          <div className="absolute top-0 right-0 p-4 opacity-10 group-hover:opacity-20 transition-opacity">
            <TrendingUp size={64} className="text-red-500" />
          </div>
          <div className="relative z-10">
            <p className="text-gray-400 text-sm font-medium mb-1">Ticket Médio</p>
            <h3 className="text-4xl font-bold text-blue-400">
              {formatCurrency(metrics.ticketMedio)}
            </h3>
          </div>
        </div>
      </div>

      <div className="bg-gray-900 border border-gray-800 p-6 rounded-2xl">
        <h3 className="text-lg font-bold mb-6 text-gray-100">Faturamento dos últimos 7 dias</h3>
        <div className="h-80">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={data}>
              <defs>
                <linearGradient id="colorTotal" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#ef4444" stopOpacity={0.8} />
                  <stop offset="95%" stopColor="#ef4444" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="#374151" vertical={false} />
              <XAxis dataKey="name" stroke="#9ca3af" axisLine={false} tickLine={false} />
              <YAxis
                stroke="#9ca3af"
                axisLine={false}
                tickLine={false}
                tickFormatter={(value) => `R$ ${value}`}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#1f2937',
                  borderColor: '#374151',
                  borderRadius: '8px',
                }}
                itemStyle={{ color: '#f3f4f6' }}
                formatter={(value: unknown) => [formatCurrency(Number(value)), 'Faturamento']}
              />
              <Area
                type="monotone"
                dataKey="total"
                stroke="#ef4444"
                strokeWidth={3}
                fillOpacity={1}
                fill="url(#colorTotal)"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
