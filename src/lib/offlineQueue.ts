import type { CartDraftRecord, PendingOrderRecord } from '../types/database';

const DB_NAME = 'sushi_japa_offline_v1';
const DB_VERSION = 2;
const STORE_PENDING = 'pending_orders';
const STORE_DRAFTS = 'cart_drafts';
const STORE_STOCK_OPS = 'stock_operation_ids';

const LS_PENDING_PREFIX = 'sushi_japa_pending_orders_v1:';
const LS_DRAFT_PREFIX = 'sushi_japa_cart_draft_v1:';
const LS_STOCK_OP_PREFIX = 'sushi_japa_stock_op_v1:';

export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function hasIndexedDB(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_PENDING)) {
        const store = db.createObjectStore(STORE_PENDING, { keyPath: 'client_order_id' });
        store.createIndex('user_id', 'user_id', { unique: false });
        store.createIndex('created_at', 'created_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_DRAFTS)) {
        db.createObjectStore(STORE_DRAFTS, { keyPath: 'user_id' });
      }
      if (!db.objectStoreNames.contains(STORE_STOCK_OPS)) {
        db.createObjectStore(STORE_STOCK_OPS, { keyPath: 'op_key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Erro ao abrir IndexedDB'));
  });
}

const memoryPending = new Map<string, PendingOrderRecord>();
const memoryDrafts = new Map<string, CartDraftRecord>();
const memoryStockOps = new Map<string, string>();

function hasLocalStorage(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage !== null;
  } catch {
    return false;
  }
}

/**
 * Persiste e reutiliza o mesmo UUID de operação de estoque (entrada, perda, ajuste,
 * estoque inicial, conferência) antes do primeiro envio e em todas as tentativas de reenvio.
 */
export async function getOrCreateStockOperationId(
  userId: string,
  operationScopeKey: string
): Promise<string> {
  const fullKey = `${userId}:${operationScopeKey}`;

  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      const existing = await new Promise<string | null>((resolve, reject) => {
        const tx = db.transaction(STORE_STOCK_OPS, 'readonly');
        const req = tx.objectStore(STORE_STOCK_OPS).get(fullKey);
        req.onsuccess = () => resolve((req.result as { operation_id?: string } | undefined)?.operation_id ?? null);
        req.onerror = () => reject(req.error);
      });
      if (existing) {
        db.close();
        return existing;
      }
      const newId = generateUUID();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_STOCK_OPS, 'readwrite');
        tx.objectStore(STORE_STOCK_OPS).put({
          op_key: fullKey,
          operation_id: newId,
          created_at: new Date().toISOString(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return newId;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    const existing = localStorage.getItem(`${LS_STOCK_OP_PREFIX}${fullKey}`);
    if (existing) return existing;
    const newId = generateUUID();
    localStorage.setItem(`${LS_STOCK_OP_PREFIX}${fullKey}`, newId);
    return newId;
  }

  const existing = memoryStockOps.get(fullKey);
  if (existing) return existing;
  const newId = generateUUID();
  memoryStockOps.set(fullKey, newId);
  return newId;
}

export async function clearStockOperationId(
  userId: string,
  operationScopeKey: string
): Promise<void> {
  const fullKey = `${userId}:${operationScopeKey}`;

  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_STOCK_OPS, 'readwrite');
        tx.objectStore(STORE_STOCK_OPS).delete(fullKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    localStorage.removeItem(`${LS_STOCK_OP_PREFIX}${fullKey}`);
  } else {
    memoryStockOps.delete(fullKey);
  }
}

export async function saveCartDraft(draft: CartDraftRecord): Promise<void> {
  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_DRAFTS, 'readwrite');
        tx.objectStore(STORE_DRAFTS).put(draft);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    localStorage.setItem(`${LS_DRAFT_PREFIX}${draft.user_id}`, JSON.stringify(draft));
  } else {
    memoryDrafts.set(draft.user_id, draft);
  }
}

export async function loadCartDraft(userId: string): Promise<CartDraftRecord | null> {
  if (!userId) return null;

  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      const result = await new Promise<CartDraftRecord | null>((resolve, reject) => {
        const tx = db.transaction(STORE_DRAFTS, 'readonly');
        const req = tx.objectStore(STORE_DRAFTS).get(userId);
        req.onsuccess = () => resolve((req.result as CartDraftRecord) || null);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return result;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    const raw = localStorage.getItem(`${LS_DRAFT_PREFIX}${userId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CartDraftRecord;
    } catch {
      return null;
    }
  }

  return memoryDrafts.get(userId) || null;
}

export async function clearCartDraft(userId: string): Promise<void> {
  if (!userId) return;

  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_DRAFTS, 'readwrite');
        tx.objectStore(STORE_DRAFTS).delete(userId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    localStorage.removeItem(`${LS_DRAFT_PREFIX}${userId}`);
  } else {
    memoryDrafts.delete(userId);
  }
}

export async function upsertPendingOrder(order: PendingOrderRecord): Promise<void> {
  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_PENDING, 'readwrite');
        tx.objectStore(STORE_PENDING).put(order);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    const current = await getPendingOrders(order.user_id);
    const filtered = current.filter((item) => item.client_order_id !== order.client_order_id);
    filtered.push(order);
    localStorage.setItem(`${LS_PENDING_PREFIX}${order.user_id}`, JSON.stringify(filtered));
  } else {
    memoryPending.set(order.client_order_id, order);
  }
}

export async function getPendingOrders(userId: string): Promise<PendingOrderRecord[]> {
  if (!userId) return [];

  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      const items = await new Promise<PendingOrderRecord[]>((resolve, reject) => {
        const tx = db.transaction(STORE_PENDING, 'readonly');
        const index = tx.objectStore(STORE_PENDING).index('user_id');
        const req = index.getAll(userId);
        req.onsuccess = () => resolve((req.result as PendingOrderRecord[]) || []);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return items.sort((a, b) => a.created_at.localeCompare(b.created_at));
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    const raw = localStorage.getItem(`${LS_PENDING_PREFIX}${userId}`);
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as PendingOrderRecord[];
      return list.sort((a, b) => a.created_at.localeCompare(b.created_at));
    } catch {
      return [];
    }
  }

  return Array.from(memoryPending.values())
    .filter((item) => item.user_id === userId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function removePendingOrder(userId: string, clientOrderId: string): Promise<void> {
  if (hasIndexedDB()) {
    try {
      const db = await openDB();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_PENDING, 'readwrite');
        tx.objectStore(STORE_PENDING).delete(clientOrderId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return;
    } catch {
      // fallback abaixo
    }
  }

  if (hasLocalStorage()) {
    const current = await getPendingOrders(userId);
    const filtered = current.filter((item) => item.client_order_id !== clientOrderId);
    localStorage.setItem(`${LS_PENDING_PREFIX}${userId}`, JSON.stringify(filtered));
  } else {
    memoryPending.delete(clientOrderId);
  }
}

export async function clearOfflineMemoryForTests(): Promise<void> {
  memoryPending.clear();
  memoryDrafts.clear();
  memoryStockOps.clear();
}
