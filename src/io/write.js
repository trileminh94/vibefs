import { BLOCK_SIZE, ZERO_BLOCK_HASH } from '../constants.js';
import { hashChunks } from '../utils/hash.js';
import { rleReplace, rleExtract, rleLength } from '../utils/rle.js';
import { idbGet, idbPut, txDone } from '../db/transaction.js';

/**
 * Write pipeline (spec §3.1):
 *   1. RMW  — fetch boundary blocks for unaligned writes
 *   2. Shatter — handled by rleReplace internals
 *   3. Parallel Hashing — concurrency window 4
 *   4. Deduplication — zero-chunk → ZERO_BLOCK_HASH
 *   5. Commit — single atomic 3-store transaction
 *
 * @param {IDBDatabase} db
 * @param {object} entry  - current entry record (pre-fetched under lock)
 * @param {number} offset - byte offset to start writing
 * @param {Uint8Array} data
 * @returns {object} updated entry
 */
export async function writeFile(db, entry, offset, data) {
  const endByte = offset + data.length;
  const blockStart = Math.floor(offset / BLOCK_SIZE);
  const blockEnd = Math.ceil(endByte / BLOCK_SIZE) || blockStart + 1;
  const numBlocks = blockEnd - blockStart;

  // ── 1. RMW Stage ──────────────────────────────────────────────────────────
  // Collect existing hashes for the affected range, padded with ZERO_BLOCK_HASH
  // for positions beyond the current end of file.
  const existingHashes = [];
  for (let i = blockStart; i < blockEnd; i++) {
    existingHashes.push(rleExtract(entry.blocks, i, i + 1)[0] ?? ZERO_BLOCK_HASH);
  }

  // Build chunk buffers. Start with existing block data for boundary blocks.
  const chunks = Array.from({ length: numBlocks }, () => new Uint8Array(BLOCK_SIZE));

  const startByteInBlock = offset % BLOCK_SIZE;
  const endByteInBlock = endByte % BLOCK_SIZE; // 0 means block-aligned end

  const needLeadBoundary = startByteInBlock !== 0;
  const needTailBoundary = endByteInBlock !== 0 && numBlocks > 1;
  const isSingleUnaligned = numBlocks === 1 && (startByteInBlock !== 0 || endByteInBlock !== 0);

  // Fetch boundary block data from IDB BEFORE opening the write transaction.
  const fetchBlockData = async (chunkIdx, hash) => {
    if (hash === ZERO_BLOCK_HASH) return; // already zeros
    const tx = db.transaction('blocks', 'readonly');
    const block = await idbGet(tx.objectStore('blocks'), hash);
    if (block?.data) chunks[chunkIdx].set(block.data);
  };

  if (isSingleUnaligned || needLeadBoundary) {
    await fetchBlockData(0, existingHashes[0]);
  }
  if (!isSingleUnaligned && needTailBoundary) {
    await fetchBlockData(numBlocks - 1, existingHashes[numBlocks - 1]);
  }

  // ── 2. Overlay new data onto chunks ───────────────────────────────────────
  let dataOffset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const chunkByteStart = i === 0 ? startByteInBlock : 0;
    const chunkByteEnd =
      i === numBlocks - 1 && endByteInBlock !== 0 ? endByteInBlock : BLOCK_SIZE;
    const len = chunkByteEnd - chunkByteStart;
    chunks[i].set(data.subarray(dataOffset, dataOffset + len), chunkByteStart);
    dataOffset += len;
  }

  // ── 3 & 4. Parallel hashing with zero-block deduplication ─────────────────
  const newHashes = await hashChunks(chunks); // already maps all-zero to ZERO_BLOCK_HASH

  // ── 5. Commit — single atomic transaction across all three stores ──────────
  const tx = db.transaction(['entries', 'blocks', 'ref_counts'], 'readwrite');
  const entriesStore = tx.objectStore('entries');
  const blocksStore = tx.objectStore('blocks');
  const rcStore = tx.objectStore('ref_counts');

  // Increment ref_counts for incoming hashes.
  for (const hash of newHashes) {
    if (hash === ZERO_BLOCK_HASH) continue; // zero block is virtual; not ref-counted
    const rc = await idbGet(rcStore, hash);
    await idbPut(rcStore, { hash, count: (rc?.count ?? 0) + 1 });
  }

  // Decrement ref_counts for replaced hashes.
  for (const hash of existingHashes) {
    if (hash === ZERO_BLOCK_HASH) continue;
    const rc = await idbGet(rcStore, hash);
    if (rc) await idbPut(rcStore, { hash, count: rc.count - 1 });
  }

  // Persist new block data only when not already present (deduplication).
  for (let i = 0; i < numBlocks; i++) {
    const hash = newHashes[i];
    if (hash === ZERO_BLOCK_HASH) continue; // zero blocks are never stored physically
    const existing = await idbGet(blocksStore, hash);
    if (!existing) await idbPut(blocksStore, { hash, data: chunks[i] });
  }

  // Update the entry: replace blocks in range, re-normalize, update metadata.
  const newSize = Math.max(entry.size, endByte);
  const newBlocks = rleReplace(entry.blocks, blockStart, blockEnd, newHashes);

  // If the file grew beyond blockEnd, the rleReplace suffix already handles
  // the unchanged trailing blocks. If it shrank (truncate via overwrite) we
  // let newSize govern logical length; physical blocks beyond newSize will
  // be GC'd when the entry is eventually deleted or truncated explicitly.
  const updatedEntry = {
    ...entry,
    size: newSize,
    mtime: Date.now(),
    version: (entry.version ?? 0) + 1,
    blocks: newBlocks,
  };

  await idbPut(entriesStore, updatedEntry);
  await txDone(tx);

  return updatedEntry;
}
