import { ZERO_BLOCK_HASH } from './constants.js';
import { idbGet, idbDel, txDone } from './db/transaction.js';

const GC_BATCH_SIZE = 50; // max blocks reclaimed per idle callback

/**
 * Schedule the first GC sweep. Re-schedules itself if more work remains.
 * Runs during browser idle time to avoid blocking the main thread (spec §4.2).
 */
export function scheduleGC(db) {
  requestIdleCallback(deadline => runGC(db, deadline));
}

async function runGC(db, deadline) {
  try {
    const hadMore = await sweepBatch(db, deadline);
    // Always re-schedule; the next sweep will be a no-op if nothing is pending.
    requestIdleCallback(d => runGC(db, d));
    void hadMore; // may use this to tune scheduling frequency in the future
  } catch {
    // Non-critical path — reschedule silently on error.
    requestIdleCallback(d => runGC(db, d));
  }
}

/**
 * Sweep up to GC_BATCH_SIZE zero-ref-count blocks.
 * Returns true if there may be more work remaining.
 */
async function sweepBatch(db, deadline) {
  // Collect candidates in a readonly pass first.
  const candidates = await collectZeroRefHashes(db, GC_BATCH_SIZE + 1);
  if (candidates.length === 0) return false;

  const toDelete = candidates.slice(0, GC_BATCH_SIZE);
  const hadMore = candidates.length > GC_BATCH_SIZE;

  // Delete in a single readwrite transaction.
  const tx = db.transaction(['blocks', 'ref_counts'], 'readwrite');
  const blocksStore = tx.objectStore('blocks');
  const rcStore = tx.objectStore('ref_counts');

  for (const hash of toDelete) {
    // Re-check under the write transaction to guard against concurrent writes
    // that may have incremented the ref_count between our read and delete.
    const rc = await idbGet(rcStore, hash);
    if (rc && rc.count <= 0) {
      await idbDel(blocksStore, hash);
      await idbDel(rcStore, hash);
    }
  }

  await txDone(tx);
  return hadMore;
}

async function collectZeroRefHashes(db, limit) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('ref_counts', 'readonly');
    const store = tx.objectStore('ref_counts');
    const results = [];
    const req = store.openCursor();

    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor || results.length >= limit) {
        resolve(results);
        return;
      }
      const { hash, count } = cursor.value;
      if (count <= 0 && hash !== ZERO_BLOCK_HASH) results.push(hash);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}
