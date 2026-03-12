/**
 * Promise wrappers for IndexedDB.
 *
 * IMPORTANT: IDB transactions auto-commit when no requests are outstanding
 * in the current microtask turn. Never `await` anything unrelated to IDB
 * (e.g., fetch, crypto.subtle) while a transaction is open. Complete all
 * async prep work BEFORE opening the commit transaction.
 */

/** Wrap a single IDBRequest in a Promise. */
export function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

/** Promise that resolves on transaction.oncomplete, rejects on error/abort. */
export function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
  });
}

export const idbGet = (store, key) => idbReq(store.get(key));
export const idbPut = (store, val) => idbReq(store.put(val));
export const idbDel = (store, key) => idbReq(store.delete(key));
export const idbGetAll = (store) => idbReq(store.getAll());
export const idbIndexGetAll = (store, index, key) =>
  idbReq(store.index(index).getAll(key));
export const idbCursorAll = (store) =>
  new Promise((resolve, reject) => {
    const results = [];
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) { results.push(cursor.value); cursor.continue(); }
      else resolve(results);
    };
    req.onerror = () => reject(req.error);
  });
