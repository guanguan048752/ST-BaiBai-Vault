/**
 * Vault 私有 IndexedDB：向量缓存与 L0 锚点共用同一个库，避免重复 open 不同版本互相打架。
 *
 * 为什么锚点不进 chat_metadata：一张场景卡约 200～300 字，几千层楼会把聊天文件撑到数 MB，
 * 每次 saveChat 都要整份回写。MemoryVault 也是把 anchors/chunks/vectors 放本地库（Dexie）。
 * 但锚点要能随记忆包导出、删档时清干净，所以由 anchors.ts 显式读写，不做隐式缓存。
 */
const DB_NAME = 'baibai_vault_vectors';
const DB_VERSION = 2;
export const VECTOR_STORE = 'vectors';
export const ANCHOR_STORE = 'anchors';
type StoreName = typeof VECTOR_STORE | typeof ANCHOR_STORE;

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** IndexedDB 不可用（隐私模式 / 测试环境）时的内存兜底，保证功能不崩。 */
const memoryFallback = new Map<string, unknown>();

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(VECTOR_STORE)) db.createObjectStore(VECTOR_STORE);
        if (!db.objectStoreNames.contains(ANCHOR_STORE)) db.createObjectStore(ANCHOR_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbPromise;
}

function fbKey(store: StoreName, key: string): string { return `${store}|${key}`; }

export async function getVaultKV<T>(store: StoreName, key: string): Promise<T | null> {
  const fk = fbKey(store, key);
  if (memoryFallback.has(fk)) return memoryFallback.get(fk) as T;
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const r = db.transaction(store, 'readonly').objectStore(store).get(key);
      r.onsuccess = () => resolve((r.result ?? null) as T | null);
      r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

export async function putVaultKV(store: StoreName, key: string, value: unknown): Promise<void> {
  memoryFallback.set(fbKey(store, key), value);
  const db = await openDb();
  if (!db) return;
  try { db.transaction(store, 'readwrite').objectStore(store).put(value, key); } catch { /* 配额满：内存兜底 */ }
}

export async function deleteVaultKV(store: StoreName, key: string): Promise<void> {
  memoryFallback.delete(fbKey(store, key));
  const db = await openDb();
  if (!db) return;
  try { db.transaction(store, 'readwrite').objectStore(store).delete(key); } catch { /* ignore */ }
}

/** 列出某个前缀下的全部键值（IndexedDB getAll + 本地过滤，数量级是楼层数，足够）。 */
export async function listVaultKV<T>(store: StoreName, prefix: string): Promise<Array<{ key: string; value: T }>> {
  const fromMemory = [...memoryFallback.entries()]
    .filter(([k]) => k.startsWith(`${store}|${prefix}`))
    .map(([k, v]) => ({ key: k.slice(store.length + 1), value: v as T }));
  const db = await openDb();
  if (!db) return fromMemory;
  return new Promise(resolve => {
    try {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => {
        const keysReq = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
        keysReq.onsuccess = () => {
          const keys = keysReq.result as IDBValidKey[];
          const out = fromMemory.length ? fromMemory : [];
          const seen = new Set(out.map(x => x.key));
          (req.result as unknown[]).forEach((v, i) => {
            const k = String(keys[i] ?? '');
            if (k.startsWith(prefix) && !seen.has(k)) out.push({ key: k, value: v as T });
          });
          resolve(out);
        };
        keysReq.onerror = () => resolve(fromMemory);
      };
      req.onerror = () => resolve(fromMemory);
    } catch { resolve(fromMemory); }
  });
}

/** 按前缀清空某个 store（本聊天的向量缓存 / 锚点），返回删掉的条数。 */
export async function clearVaultKV(store: StoreName, prefix: string): Promise<number> {
  const rows = await listVaultKV(store, prefix);
  for (const { key } of rows) await deleteVaultKV(store, key);
  return rows.length;
}

/** FNV-1a：给正文/文档算短指纹，用来判断「原文变了，锚点要重新提取」。 */
export function vaultHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}
