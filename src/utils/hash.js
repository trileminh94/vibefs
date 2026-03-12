import { ZERO_BLOCK_HASH, BLOCK_SIZE } from '../constants.js';

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function isAllZero(chunk) {
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] !== 0) return false;
  }
  return true;
}

export async function hashChunk(chunk) {
  if (chunk.length === BLOCK_SIZE && isAllZero(chunk)) return ZERO_BLOCK_HASH;
  const digest = await crypto.subtle.digest('SHA-256', chunk);
  return bufToHex(digest);
}

/**
 * Hash an array of chunks with a concurrency window of 4.
 * All-zero BLOCK_SIZE chunks are short-circuited to ZERO_BLOCK_HASH.
 */
export async function hashChunks(chunks) {
  const WINDOW = 4;
  const results = new Array(chunks.length);
  let next = 0;

  async function worker() {
    while (next < chunks.length) {
      const i = next++;
      results[i] = await hashChunk(chunks[i]);
    }
  }

  const workers = Array.from(
    { length: Math.min(WINDOW, chunks.length) },
    worker,
  );
  await Promise.all(workers);
  return results;
}
