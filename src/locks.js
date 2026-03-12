/**
 * WebLocks hierarchy — spec §2.1
 *
 * Lock names are namespaced with 'ifs:' to avoid collisions.
 * Locks are held until the callback resolves, so callers must ensure
 * the callback does not resolve until BOTH:
 *   1. The IndexedDB transaction oncomplete has fired.
 *   2. The BroadcastChannel invalidation message has been sent.
 */

const lock = (name, mode, fn) =>
  navigator.locks.request(`ifs:${name}`, { mode }, fn);

/**
 * File write / RMW:
 * Shared lock on parentId + exclusive lock on fileId.
 */
export function lockForFileWrite(parentId, fileId, fn) {
  return lock(parentId, 'shared', () => lock(fileId, 'exclusive', fn));
}

/**
 * Structural changes (mkdir, rm):
 * Exclusive lock on parentId.
 */
export function lockForStructural(parentId, fn) {
  return lock(parentId, 'exclusive', fn);
}

/**
 * Atomic move, potentially across directories.
 * Acquires exclusive locks on both parent IDs sorted lexicographically
 * to prevent deadlocks.
 */
export function lockForMove(srcParentId, dstParentId, fn) {
  if (srcParentId === dstParentId) {
    return lock(srcParentId, 'exclusive', fn);
  }
  const [first, second] = [srcParentId, dstParentId].sort();
  return lock(first, 'exclusive', () => lock(second, 'exclusive', fn));
}
