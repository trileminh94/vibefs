import { ROOT_ID } from '../constants.js';
import { idbGet, idbPut, txDone } from './transaction.js';

const DB_NAME = 'IndexedFS';
const DB_VERSION = 1;

export function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = ({ target: { result: db } }) => {
      if (!db.objectStoreNames.contains('entries')) {
        const es = db.createObjectStore('entries', { keyPath: 'id' });
        es.createIndex('by_parent', 'parentId');
      }
      if (!db.objectStoreNames.contains('blocks')) {
        db.createObjectStore('blocks', { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains('ref_counts')) {
        db.createObjectStore('ref_counts', { keyPath: 'hash' });
      }
    };

    req.onsuccess = ({ target: { result } }) => resolve(result);
    req.onerror = ({ target: { error } }) => reject(error);
  });
}

/** Ensure the root directory entry exists. */
export async function ensureRoot(db) {
  const tx = db.transaction('entries', 'readwrite');
  const store = tx.objectStore('entries');
  const existing = await idbGet(store, ROOT_ID);
  if (!existing) {
    const now = Date.now();
    await idbPut(store, {
      id: ROOT_ID,
      name: '',
      parentId: null,
      type: 'directory',
      size: 0,
      ctime: now,
      mtime: now,
      version: 0,
      blocks: [],
    });
  }
  await txDone(tx);
}
