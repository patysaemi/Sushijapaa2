import { useState } from 'react';
import { RefreshCw, AlertTriangle, X, Trash2 } from 'lucide-react';
import { useConnection } from '../contexts/ConnectionContext';

export default function ConnectionIndicator() {
  const {
    connectionState,
    pendingOrders,
    isSyncing,
    lastSyncMessage,
    triggerSync,
    discardPendingOrder,
  } = useConnection();
  const [openQueue, setOpenQueue] = useState(false);

  const badgeConfig =
    connectionState === 'online'
      ? {
          dotClass: 'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.6)]',
          borderClass: 'border-green-500/20 bg-green-950/30 text-green-300',
          label: 'Conectado',
        }
      : connectionState === 'syncing'
        ? {
            dotClass: 'bg-yellow-400 animate-pulse shadow-[0_0_8px_rgba(250,204,21,0.6)]',
            borderClass: 'border-yellow-500/30 bg-yellow-950/30 text-yellow-300',
            label: isSyncing
              ? 'Sincronizando...'
              : `Sincronização pendente (${pendingOrders.length})`,
          }
        : {
            dotClass: 'bg-red-500 animate-pulse shadow-[0_0_8px_rgba(239,68,68,0.7)]',
            borderClass: 'border-red-500/30 bg-red-950/40 text-red-300',
            label:
              pendingOrders.length > 0
                ? `Desconectado (${pendingOrders.length} pendente${pendingOrders.length > 1 ? 's' : ''})`
                : 'Desconectado',
          };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpenQueue((v) => !v)}
        title="Status da conexão com o Supabase e fila de sincronização"
        className={`flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs font-medium transition-colors cursor-pointer ${badgeConfig.borderClass}`}
      >
        <span className={`w-2.5 h-2.5 rounded-full ${badgeConfig.dotClass}`} />
        <span>{badgeConfig.label}</span>
      </button>

      {openQueue && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpenQueue(false)} />
          <div className="absolute right-0 mt-2 w-96 max-w-[90vw] bg-gray-900 border border-gray-800 rounded-2xl shadow-2xl z-50 p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-gray-800 pb-2">
              <div className="flex items-center gap-2">
                <span className={`w-2.5 h-2.5 rounded-full ${badgeConfig.dotClass}`} />
                <h4 className="text-sm font-bold text-gray-100">Conexão e Fila Offline</h4>
              </div>
              <button
                type="button"
                onClick={() => setOpenQueue(false)}
                className="text-gray-400 hover:text-white p-1"
              >
                <X size={16} />
              </button>
            </div>

            {lastSyncMessage && (
              <div className="text-xs bg-gray-950 border border-gray-800 rounded-lg p-2.5 text-gray-300">
                {lastSyncMessage}
              </div>
            )}

            {pendingOrders.length === 0 ? (
              <p className="text-xs text-gray-400 py-2">
                Nenhum pedido aguardando sincronização. Todos os registros estão sincronizados com o Supabase.
              </p>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto">
                <p className="text-[11px] text-yellow-400 bg-yellow-500/10 border border-yellow-500/20 rounded-lg p-2">
                  Pedidos pendentes ainda <strong>não são contabilizados</strong> como vendas confirmadas até a confirmação definitiva do Supabase.
                </p>

                {pendingOrders.map((item) => (
                  <div
                    key={item.client_order_id}
                    className="bg-gray-950 border border-gray-800 rounded-xl p-3 space-y-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-gray-100">{item.cliente_nome}</span>
                      <span className="font-bold text-gray-200">R$ {item.total.toFixed(2)}</span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-gray-400">
                      <span>{item.forma_pagamento} • {item.itens.length} item(ns)</span>
                      <span
                        className={`px-1.5 py-0.5 rounded font-medium ${
                          item.status === 'erro_estoque' || item.status === 'erro_conflito'
                            ? 'bg-red-900/40 text-red-400'
                            : 'bg-yellow-900/40 text-yellow-300'
                        }`}
                      >
                        {item.status === 'erro_estoque'
                          ? 'Estoque insuficiente'
                          : item.status === 'erro_conflito'
                            ? 'Conflito ID'
                            : `Pendente (${item.tentativas}x)`}
                      </span>
                    </div>
                    {item.ultimo_erro && (
                      <div className="text-[11px] text-red-400 flex items-start gap-1.5 pt-1">
                        <AlertTriangle size={12} className="mt-0.5 flex-shrink-0" />
                        <span>{item.ultimo_erro}</span>
                      </div>
                    )}
                    {(item.status === 'erro_estoque' || item.status === 'erro_conflito') && (
                      <div className="pt-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm('Remover este pedido com erro da fila pendente? Ele não foi registrado no Supabase.')) {
                              void discardPendingOrder(item.client_order_id);
                            }
                          }}
                          className="text-[11px] text-red-400 hover:text-red-300 flex items-center gap-1 cursor-pointer"
                        >
                          <Trash2 size={12} /> Remover da fila
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="pt-1 flex justify-end">
              <button
                type="button"
                disabled={isSyncing || pendingOrders.length === 0}
                onClick={() => void triggerSync()}
                className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-xs font-semibold text-gray-200 flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
              >
                <RefreshCw size={13} className={isSyncing ? 'animate-spin' : ''} />
                {isSyncing ? 'Sincronizando...' : 'Sincronizar agora'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
