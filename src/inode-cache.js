import { ROOT_ID } from './constants.js';
import { idbGet, idbIndexGetAll, txDone } from './db/transaction.js';
import { onInvalidation } from './channel.js';

/**
 * In-memory inode cache with hybrid-lazy hydration (spec §4.1).
 *
 * Each cache node: { entry, childrenById: Map<name,id>|null, stale: boolean }
 * - childrenById === null means children not yet loaded from IDB.
 * - stale === true means entry data needs a re-fetch before use.
 */
export class InodeCache {
  constructor(db) {
    this._db = db;
    this._nodes = new Map(); // id -> { entry, childrenById, stale }
    this._visibleDirs = new Set(); // directory ids currently "visible" in UI

    onInvalidation(id => this._markStale(id));
  }

  /** Boot: hydrate ROOT_ID and level-1 children. */
  async boot() {
    const tx = this._db.transaction('entries', 'readonly');
    const store = tx.objectStore('entries');
    const root = await idbGet(store, ROOT_ID);
    if (root) {
      this._nodes.set(ROOT_ID, { entry: root, childrenById: null, stale: false });
      const children = await idbIndexGetAll(store, 'by_parent', ROOT_ID);
      const childrenById = new Map();
      for (const child of children) {
        this._nodes.set(child.id, { entry: child, childrenById: null, stale: false });
        childrenById.set(child.name, child.id);
      }
      this._nodes.get(ROOT_ID).childrenById = childrenById;
    }
    await txDone(tx);
  }

  /** Signal that a directory is currently visible in the UI. */
  setVisible(id, visible) {
    visible ? this._visibleDirs.add(id) : this._visibleDirs.delete(id);
  }

  /** Mark an inode stale. Eagerly evicts if tab is focused and dir is visible. */
  _markStale(id) {
    const node = this._nodes.get(id);
    if (!node) return;
    if (document.hasFocus() && this._visibleDirs.has(id)) {
      // Eagerly evict so the next access forces a re-fetch.
      this._nodes.delete(id);
    } else {
      node.stale = true;
    }
  }

  /** Invalidate a node (called after local writes). */
  invalidate(id) {
    this._nodes.delete(id);
  }

  /** Upsert a freshly written entry into the cache. */
  upsert(entry) {
    const existing = this._nodes.get(entry.id);
    if (existing) {
      existing.entry = entry;
      existing.stale = false;
    } else {
      this._nodes.set(entry.id, { entry, childrenById: null, stale: false });
    }
  }

  /** Upsert and also register it as a child of its parent. */
  upsertChild(entry) {
    this.upsert(entry);
    const parent = this._nodes.get(entry.parentId);
    if (parent?.childrenById) {
      parent.childrenById.set(entry.name, entry.id);
    }
  }

  /** Remove an entry from the cache. */
  evict(id) {
    const node = this._nodes.get(id);
    if (node?.entry?.parentId) {
      const parent = this._nodes.get(node.entry.parentId);
      parent?.childrenById?.delete(node.entry.name);
    }
    this._nodes.delete(id);
  }

  /**
   * Resolve a path to its entry. Returns null if not found.
   * Performs lazy loading of directory branches from IDB as needed.
   */
  async resolve(path) {
    const parts = path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    let current = await this._getEntry(ROOT_ID);
    if (!current) return null;

    for (const name of parts) {
      if (current.type !== 'directory') return null;
      const childEntry = await this._getChild(current.id, name);
      if (!childEntry) return null;
      current = childEntry;
    }
    return current;
  }

  /** Resolve the parent directory entry and leaf name for a given path. */
  async resolveParts(path) {
    const parts = path.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    if (parts.length === 0) {
      const root = await this._getEntry(ROOT_ID);
      return { parent: root, name: '' };
    }
    const name = parts[parts.length - 1];
    const parentParts = parts.slice(0, -1);
    let parent = await this._getEntry(ROOT_ID);
    for (const seg of parentParts) {
      if (!parent || parent.type !== 'directory') return { parent: null, name };
      parent = await this._getChild(parent.id, seg);
    }
    return { parent, name };
  }

  /** Get all child entries for a directory. */
  async getChildren(parentId) {
    const node = this._nodes.get(parentId);
    if (node && node.childrenById !== null && !node.stale) {
      const children = [];
      for (const childId of node.childrenById.values()) {
        const child = this._nodes.get(childId);
        if (child) children.push(child.entry);
      }
      return children;
    }
    // Load from IDB.
    return this._loadChildren(parentId);
  }

  async _getEntry(id) {
    const node = this._nodes.get(id);
    if (node && !node.stale) return node.entry;
    // Re-fetch from IDB.
    const tx = this._db.transaction('entries', 'readonly');
    const entry = await idbGet(tx.objectStore('entries'), id);
    if (entry) {
      if (node) { node.entry = entry; node.stale = false; }
      else this._nodes.set(id, { entry, childrenById: null, stale: false });
    }
    return entry;
  }

  async _getChild(parentId, name) {
    const node = this._nodes.get(parentId);
    if (node && node.childrenById !== null && !node.stale) {
      const childId = node.childrenById.get(name);
      if (!childId) return null;
      return this._getEntry(childId);
    }
    // Lazy load this directory's children.
    await this._loadChildren(parentId);
    const updated = this._nodes.get(parentId);
    const childId = updated?.childrenById?.get(name);
    if (!childId) return null;
    return this._getEntry(childId);
  }

  async _loadChildren(parentId) {
    const tx = this._db.transaction('entries', 'readonly');
    const store = tx.objectStore('entries');
    const children = await idbIndexGetAll(store, 'by_parent', parentId);
    const childrenById = new Map();
    for (const child of children) {
      childrenById.set(child.name, child.id);
      const existing = this._nodes.get(child.id);
      if (existing) { existing.entry = child; existing.stale = false; }
      else this._nodes.set(child.id, { entry: child, childrenById: null, stale: false });
    }
    const node = this._nodes.get(parentId);
    if (node) { node.childrenById = childrenById; node.stale = false; }
    return children;
  }
}
