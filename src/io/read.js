import { BLOCK_SIZE, ZERO_BLOCK_HASH } from '../constants.js';
import { rleGetHash } from '../utils/rle.js';
import { idbGet } from '../db/transaction.js';

/**
 * Stream-native read (spec §3.2).
 *
 * Returns a ReadableStream that lazily fetches blocks from IDB as the
 * consumer pulls data. Backpressure: highWaterMark of 3 (blocks).
 * Zero-copy slicing via Uint8Array.subarray for unaligned offsets.
 *
 * @param {IDBDatabase} db
 * @param {object} entry
 * @param {number} offset  - byte offset to start reading
 * @param {number} length  - number of bytes to read (Infinity = to EOF)
 * @returns {ReadableStream<Uint8Array>}
 */
export function createReadStream(db, entry, offset, length) {
  const clampedOffset = Math.min(offset, entry.size);
  const readLength =
    length === Infinity
      ? entry.size - clampedOffset
      : Math.min(length, entry.size - clampedOffset);

  // Closure state shared between start and pull.
  let blockIdx = Math.floor(clampedOffset / BLOCK_SIZE);
  const startBlockIdx = blockIdx;
  const startByteInBlock = clampedOffset % BLOCK_SIZE;
  let bytesRemaining = readLength;

  return new ReadableStream(
    {
      pull: async (controller) => {
        if (bytesRemaining <= 0) {
          controller.close();
          return;
        }

        try {
          const hash = rleGetHash(entry.blocks, blockIdx);
          let blockData;

          if (!hash || hash === ZERO_BLOCK_HASH) {
            // Virtual zero block — return zeros without an IDB round-trip.
            blockData = new Uint8Array(BLOCK_SIZE);
          } else {
            const tx = db.transaction('blocks', 'readonly');
            const block = await idbGet(tx.objectStore('blocks'), hash);
            blockData = block?.data ?? new Uint8Array(BLOCK_SIZE);
          }

          // Unaligned start: only on the very first block of the stream.
          const byteStart = blockIdx === startBlockIdx ? startByteInBlock : 0;
          const bytesToRead = Math.min(BLOCK_SIZE - byteStart, bytesRemaining);

          // Zero-copy slice — subarray shares the underlying ArrayBuffer.
          const slice = blockData.subarray(byteStart, byteStart + bytesToRead);
          controller.enqueue(slice);

          bytesRemaining -= bytesToRead;
          blockIdx++;

          if (bytesRemaining <= 0) controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    },
    // highWaterMark: 3 blocks — ReadableStream counts chunks, not bytes.
    // Each pull enqueues exactly one block, so this provides a 3-block buffer.
    { highWaterMark: 3 },
  );
}
