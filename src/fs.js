/**
 * IndexedFS v4.2 — Public API
 *
 * Call `init()` once before any other operation.
 * All mutating operations acquire the appropriate WebLock for the duration of
 * the IndexedDB transaction + BroadcastChannel invalidation (spec §2.2).
 */

import { ROOT_ID } from './constants.js';
import { openDB, ensureRoot } from './db/schema.js';
import { idbGet, idbPut, idbDel, idbIndexGetAll, txDone } from './db/transaction.js';
import { lockForFileWrite, lockForStructural, lockForMove } from './locks.js';
import { InodeCache } from './inode-cache.js';
import { sendInvalidation } from './channel.js';
import { writeFile } from './io/write.js';
import { createReadStream } from './io/read.js';
import { scheduleGC } from './gc.js';
import { uuid } from './utils/uuid.js';

let _db = null;
let _cache = null;

// ── Lifecycle ──────────────────────────────────────────────────────────────

export async function init() {
  _db = await openDB();
  await ensureRoot(_db);
  _cache = new InodeCache(_db);
  await _cache.boot();
  scheduleGC(_db);
}

// ── mkdir ──────────────────────────────────────────────────────────────────

export async function mkdir(path) {
  assertReady();
  const { parent, name } = await _cache.resolveParts(path);
  if (!parent) throw new FSError('ENOENT', `No such directory: ${parentOf(path)}`);
  if (parent.type !== 'directory') throw new FSError('ENOTDIR', path);

  return lockForStructural(parent.id, async () => {
    const children = await _cache.getChildren(parent.id);
    if (children.some(c => c.name === name)) {
      throw new FSError('EEXIST', path);
    }

    const now = Date.now();
    const entry = {
      id: uuid(),
      name,
      parentId: parent.id,
      type: 'directory',
      size: 0,
      ctime: now,
      mtime: now,
      version: 0,
      blocks: [],
    };

    const tx = _db.transaction('entries', 'readwrite');
    await idbPut(tx.objectStore('entries'), entry);
    await txDone(tx);

    _cache.upsertChild(entry);
    sendInvalidation(parent.id);
    return stripBlocks(entry);
  });
}

// ── rm ─────────────────────────────────────────────────────────────────────

export async function rm(path, { recursive = false } = {}) {
  assertReady();
  const entry = await _cache.resolve(path);
  if (!entry) throw new FSError('ENOENT', path);
  if (entry.id === ROOT_ID) throw new FSError('EPERM', 'Cannot remove root');

  const parent = await getEntry(entry.parentId);

  return lockForStructural(parent.id, async () => {
    if (entry.type === 'directory') {
      const children = await _cache.getChildren(entry.id);
      if (children.length > 0 && !recursive) {
        throw new FSError('ENOTEMPTY', path);
      }
      if (recursive) {
        await _rmRecursive(entry);
        return;
      }
    }

    await _rmSingle(entry);
    _cache.evict(entry.id);
    sendInvalidation(parent.id);
  });
}

async function _rmRecursive(dirEntry) {
  // Collect entire subtree depth-first.
  const toDelete = [];
  await _collectSubtree(dirEntry, toDelete);

  // Build a single transaction that decrements all ref_counts and removes
  // all entries. Physical block deletion is deferred to GC.
  const tx = _db.transaction(['entries', 'blocks', 'ref_counts'], 'readwrite');
  const entriesStore = tx.objectStore('entries');
  const rcStore = tx.objectStore('ref_counts');

  for (const e of toDelete) {
    if (e.type === 'file') {
      await _decrementRefs(rcStore, e.blocks);
    }
    await idbDel(entriesStore, e.id);
    _cache.evict(e.id);
  }

  await txDone(tx);
  sendInvalidation(dirEntry.parentId);
}

async function _collectSubtree(entry, out) {
  out.push(entry);
  if (entry.type === 'directory') {
    const children = await _cache.getChildren(entry.id);
    for (const child of children) await _collectSubtree(child, out);
  }
}

async function _rmSingle(entry) {
  const tx = _db.transaction(['entries', 'blocks', 'ref_counts'], 'readwrite');
  const entriesStore = tx.objectStore('entries');
  const rcStore = tx.objectStore('ref_counts');

  if (entry.type === 'file') {
    await _decrementRefs(rcStore, entry.blocks);
  }
  await idbDel(entriesStore, entry.id);
  await txDone(tx);
}

async function _decrementRefs(rcStore, blocks) {
  // Count occurrences per hash (each block position is one reference).
  const counts = new Map();
  for (const ref of blocks) {
    const h = typeof ref === 'string' ? ref : ref.h;
    const c = typeof ref === 'string' ? 1 : ref.r;
    counts.set(h, (counts.get(h) ?? 0) + c);
  }
  for (const [hash, dec] of counts) {
    const rc = await idbGet(rcStore, hash);
    if (rc) await idbPut(rcStore, { hash, count: rc.count - dec });
  }
}

// ── mv ─────────────────────────────────────────────────────────────────────

export async function mv(srcPath, dstPath) {
  assertReady();
  const src = await _cache.resolve(srcPath);
  if (!src) throw new FSError('ENOENT', srcPath);
  if (src.id === ROOT_ID) throw new FSError('EPERM', 'Cannot move root');

  const { parent: dstParent, name: dstName } = await _cache.resolveParts(dstPath);
  if (!dstParent) throw new FSError('ENOENT', `No such directory: ${parentOf(dstPath)}`);
  if (dstParent.type !== 'directory') throw new FSError('ENOTDIR', dstPath);

  return lockForMove(src.parentId, dstParent.id, async () => {
    const siblings = await _cache.getChildren(dstParent.id);
    if (siblings.some(c => c.name === dstName)) {
      throw new FSError('EEXIST', dstPath);
    }

    const updated = {
      ...src,
      name: dstName,
      parentId: dstParent.id,
      mtime: Date.now(),
    };

    const tx = _db.transaction('entries', 'readwrite');
    await idbPut(tx.objectStore('entries'), updated);
    await txDone(tx);

    _cache.evict(src.id);
    _cache.upsertChild(updated);
    sendInvalidation(src.parentId);
    if (src.parentId !== dstParent.id) sendInvalidation(dstParent.id);
    return stripBlocks(updated);
  });
}

// ── write ──────────────────────────────────────────────────────────────────

export async function write(path, offset, data) {
  assertReady();
  const dataBytes = data instanceof Uint8Array ? data : new Uint8Array(data);

  let entry = await _cache.resolve(path);
  let parent;

  if (!entry) {
    // Auto-create file.
    const { parent: p, name } = await _cache.resolveParts(path);
    if (!p) throw new FSError('ENOENT', `No such directory: ${parentOf(path)}`);
    if (p.type !== 'directory') throw new FSError('ENOTDIR', parentOf(path));
    parent = p;

    const now = Date.now();
    entry = {
      id: uuid(),
      name,
      parentId: parent.id,
      type: 'file',
      size: 0,
      ctime: now,
      mtime: now,
      version: 0,
      blocks: [],
    };

    // Persist stub entry so other tabs can see it immediately.
    const tx = _db.transaction('entries', 'readwrite');
    await idbPut(tx.objectStore('entries'), entry);
    await txDone(tx);
    _cache.upsertChild(entry);
  } else {
    if (entry.type !== 'file') throw new FSError('EISDIR', path);
    parent = await getEntry(entry.parentId);
  }

  return lockForFileWrite(parent.id, entry.id, async () => {
    // Re-fetch under lock to get the latest version.
    const tx0 = _db.transaction('entries', 'readonly');
    const fresh = await idbGet(tx0.objectStore('entries'), entry.id);
    const current = fresh ?? entry;

    const updatedEntry = await writeFile(_db, current, offset, dataBytes);
    _cache.upsert(updatedEntry);
    sendInvalidation(updatedEntry.id);
    return stripBlocks(updatedEntry);
  });
}

// ── read ───────────────────────────────────────────────────────────────────

/**
 * Returns a ReadableStream<Uint8Array>.
 * Path resolution is async and happens on the first pull; errors surface
 * as stream errors.
 */
export function read(path, offset = 0, length = Infinity) {
  assertReady();
  const db = _db;
  const cache = _cache;

  // innerReader is set up once path resolution succeeds in start().
  let innerReader = null;

  return new ReadableStream(
    {
      start: async (controller) => {
        try {
          const entry = await cache.resolve(path);
          if (!entry) throw new FSError('ENOENT', path);
          if (entry.type !== 'file') throw new FSError('EISDIR', path);
          const inner = createReadStream(db, entry, offset, length);
          innerReader = inner.getReader();
        } catch (err) {
          controller.error(err);
        }
      },

      pull: async (controller) => {
        if (!innerReader) return; // error already surfaced in start
        const { done, value } = await innerReader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },

      cancel: () => innerReader?.cancel(),
    },
    { highWaterMark: 3 },
  );
}

// ── stat / ls ──────────────────────────────────────────────────────────────

export async function stat(path) {
  assertReady();
  const entry = await _cache.resolve(path);
  if (!entry) throw new FSError('ENOENT', path);
  return stripBlocks(entry);
}

export async function ls(path) {
  assertReady();
  const entry = await _cache.resolve(path);
  if (!entry) throw new FSError('ENOENT', path);
  if (entry.type !== 'directory') throw new FSError('ENOTDIR', path);
  const children = await _cache.getChildren(entry.id);
  return children.map(stripBlocks);
}

// ── setVisible (UI integration hook) ──────────────────────────────────────

/**
 * Inform the cache that a directory is currently visible in the UI.
 * This enables eager stale-eviction when a BroadcastChannel invalidation
 * arrives while the tab is focused (spec §4.1).
 */
export function setVisible(id, visible) {
  _cache?.setVisible(id, visible);
}

// ── Helpers ────────────────────────────────────────────────────────────────

function assertReady() {
  if (!_db || !_cache) throw new Error('IndexedFS not initialized. Call init() first.');
}

async function getEntry(id) {
  const tx = _db.transaction('entries', 'readonly');
  return idbGet(tx.objectStore('entries'), id);
}

function parentOf(path) {
  const parts = path.replace(/\/+$/, '').split('/');
  parts.pop();
  return parts.join('/') || '/';
}

/** Remove internal `blocks` array before returning entries to callers. */
function stripBlocks({ id, name, parentId, type, size, ctime, mtime, version }) {
  return { id, name, parentId, type, size, ctime, mtime, version };
}

export class FSError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'FSError';
  }
}
