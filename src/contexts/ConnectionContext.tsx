import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type { ReactNode } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from './AuthContext';
import { getPendingOrders, removePendingOrder } from '../lib/offlineQueue';
import { syncPendingOrdersQueue, verificarStatusSistema } from '../lib/orderService';
import type { PendingOrderRecord, SistemaStatus } from '../types/database';

export type ConnectionState = 'online' | 'syncing' | 'offline';

type ConnectionContextType = {
  isOnline: boolean;
  connectionState: ConnectionState;
  pendingOrders: PendingOrderRecord[];
  isSyncing: boolean;
  lastSyncMessage: string | null;
  sistemaStatus: SistemaStatus | null;
  frontendDesatualizado: boolean;
  refreshPendingOrders: () => Promise<void>;
  triggerSync: () => Promise<void>;
  discardPendingOrder: (clientOrderId: string) => Promise<void>;
};

const ConnectionContext = createContext<ConnectionContextType | undefined>(undefined);

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingOrders, setPendingOrders] = useState<PendingOrderRecord[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncMessage, setLastSyncMessage] = useState<string | null>(null);
  const [sistemaStatus, setSistemaStatus] = useState<SistemaStatus | null>(null);
  const [frontendDesatualizado, setFrontendDesatualizado] = useState(false);
  const syncingRef = useRef(false);

  const refreshPendingOrders = useCallback(async () => {
    if (!userId) {
      setPendingOrders([]);
      return;
    }
    const list = await getPendingOrders(userId);
    setPendingOrders(list);
  }, [userId]);

  const checkSystemCompatibility = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await verificarStatusSistema();
      if (res) {
        setSistemaStatus(res.status);
        setFrontendDesatualizado(!res.frontendCompativel);
      }
    } catch {
      // ignora em caso de queda temporária
    }
  }, [userId]);

  const checkSupabaseReachable = useCallback(async (): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsOnline(false);
      return false;
    }
    try {
      const { error } = await supabase.from('categorias').select('id').limit(1);
      if (
        error &&
        (error.message?.toLowerCase().includes('fetch') ||
          error.message?.toLowerCase().includes('network'))
      ) {
        setIsOnline(false);
        return false;
      }
      setIsOnline(true);
      return true;
    } catch {
      setIsOnline(false);
      return false;
    }
  }, []);

  const triggerSync = useCallback(async () => {
    if (!userId || syncingRef.current) return;

    const currentQueue = await getPendingOrders(userId);
    setPendingOrders(currentQueue);

    const hasPendingToSend = currentQueue.some(
      (item) => item.status === 'pendente' || item.status === 'enviando'
    );
    if (!hasPendingToSend) return;

    const reachable = await checkSupabaseReachable();
    if (!reachable) return;

    syncingRef.current = true;
    setIsSyncing(true);
    try {
      const summary = await syncPendingOrdersQueue(userId);
      await refreshPendingOrders();

      if (summary.confirmados.length > 0) {
        setLastSyncMessage(
          `${summary.confirmados.length} pedido(s) pendente(s) confirmado(s) no Supabase.`
        );
        window.dispatchEvent(new CustomEvent('sushi-japa-orders-synced', { detail: summary }));
      } else if (summary.errosEstoque.length > 0) {
        setLastSyncMessage(
          `Atenção: ${summary.errosEstoque.length} pedido(s) pendente(s) com estoque insuficiente.`
        );
      } else if (summary.errosConflito.length > 0) {
        setLastSyncMessage(
          `Atenção: ${summary.errosConflito.length} pedido(s) pendente(s) rejeitado(s) por conflito de identificador.`
        );
      }
    } finally {
      syncingRef.current = false;
      setIsSyncing(false);
    }
  }, [userId, checkSupabaseReachable, refreshPendingOrders]);

  const discardPendingOrder = useCallback(
    async (clientOrderId: string) => {
      if (!userId) return;
      await removePendingOrder(userId, clientOrderId);
      await refreshPendingOrders();
    },
    [userId, refreshPendingOrders]
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      void refreshPendingOrders();
      void checkSystemCompatibility();
    });
    return () => {
      active = false;
    };
  }, [refreshPendingOrders, checkSystemCompatibility]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      void checkSystemCompatibility();
      void triggerSync();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    const interval = window.setInterval(() => {
      void checkSupabaseReachable().then((ok) => {
        if (ok) {
          void checkSystemCompatibility();
          void triggerSync();
        }
      });
    }, 20000);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.clearInterval(interval);
    };
  }, [checkSupabaseReachable, checkSystemCompatibility, triggerSync]);

  useEffect(() => {
    if (!userId || !isOnline) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (active) void triggerSync();
    });
    return () => {
      active = false;
    };
  }, [userId, isOnline, triggerSync]);

  const connectionState: ConnectionState = !isOnline
    ? 'offline'
    : isSyncing || pendingOrders.length > 0
      ? 'syncing'
      : 'online';

  return (
    <ConnectionContext.Provider
      value={{
        isOnline,
        connectionState,
        pendingOrders,
        isSyncing,
        lastSyncMessage,
        sistemaStatus,
        frontendDesatualizado,
        refreshPendingOrders,
        triggerSync,
        discardPendingOrder,
      }}
    >
      {children}
    </ConnectionContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useConnection() {
  const ctx = useContext(ConnectionContext);
  if (!ctx) {
    throw new Error('useConnection deve ser usado dentro de ConnectionProvider');
  }
  return ctx;
}
