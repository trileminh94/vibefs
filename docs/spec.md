# Specification: IndexedFS v4.2 (The Final Gold Standard)

**Distributed, Content-Addressable, RLE-Optimized Browser File System**

This specification represents the complete, edge-case-hardened architecture for IndexedFS. It integrates high-concurrency safety, memory-efficient metadata management, and stream-native I/O for a production-grade browser environment.

---

## 1. Storage Architecture (Triple-Store Model)

All Object Stores must exist within a single IndexedDB database. Every operation that modifies state across these stores must be executed within a single, atomic IndexedDB transaction.

| Store | Key Path | Value Schema |
|---|---|---|
| `entries` | `id` (UUID) | `{ id, name, parentId, type, size, ctime, mtime, version, blocks: BlockRef[] }` |
| `blocks` | `hash` | `{ hash, data: Uint8Array }` |
| `ref_counts` | `hash` | `{ hash, count: number }` |

### 1.1 Metadata Optimization (RLE)

To support massive sparse files without metadata bloat, the `blocks` array uses Run-Length Encoding (RLE).

- **Unique Block:** A string representing the SHA-256 hash.
- **Repeated Block:** An object `{ h: string, r: number }` where `h` is the hash and `r` is the repetition count.
- **Normalization:** After any write, adjacent identical hashes must be merged back into a single RLE object.

### 1.2 Global Constants

- `BLOCK_SIZE`: 131,072 bytes (128KB).
- `ZERO_BLOCK_HASH`: Pre-computed SHA-256 of 128KB of `0x00`.
- `ROOT_ID`: `00000000-0000-0000-0000-000000000000`.

---

## 2. Concurrency & WebLocks Hierarchy

The Web Locks API bridges the gap between database atomicity and logical application state (Read-Modify-Write).

### 2.1 Locking Rules

- **File Write/RMW:** Acquire Shared lock on `parentId` + Exclusive lock on file `id`.
- **Structural Change (mkdir/rm/mv):** Acquire Exclusive lock on `parentId`.
- **Atomic Move (Across Folders):** Acquire Exclusive locks on both `sourceParentId` and `targetParentId`. To prevent deadlocks, sort parent UUIDs lexicographically and acquire them in order.

### 2.2 Scope of Possession

The lock must be held until:

1. The IndexedDB transaction `oncomplete` event fires.
2. The BroadcastChannel invalidation message is sent.

---

## 3. The I/O Pipeline

### 3.1 Write & Hashing Pipeline

1. **RMW Stage:** Fetch boundary blocks if the write is not aligned to 128KB.
2. **Shatter Stage:** If writing into an RLE-encoded span, "shatter" the repeated block object into unique blocks for the modification range.
3. **Parallel Hashing:** Process chunks through `crypto.subtle.digest` with a concurrency window of 4.
4. **Deduplication:** Automatically map all-zero chunks to `ZERO_BLOCK_HASH`.
5. **Commit:**
   - Increment `ref_counts` for new/incoming hashes.
   - Decrement `ref_counts` for replaced hashes.
   - Write raw data to `blocks` store only if the hash is not already present.
   - Re-normalize the `blocks` array (merge adjacent identical entries).

### 3.2 Stream-Native Read

`read(path, offset, length)` returns a `ReadableStream`.

- **Backpressure:** Maintain a `highWaterMark` of 3 blocks to prevent memory overflow.
- **Lazy Pull:** Blocks are fetched from IndexedDB only as the stream consumer requests data.
- **Zero-Copy Slicing:** Use `Uint8Array.prototype.subarray()` for unaligned offsets.

---

## 4. Scalability & Sync Logic

### 4.1 Hybrid-Lazy Hydration

- **Boot:** Hydrate `ROOT_ID` and level-1 children only.
- **Lazy Load:** Load directory branches into the in-memory tree only when a path is accessed.
- **Stale Management:** When a BroadcastChannel message arrives, mark the specific Inode as stale. Only re-fetch if the tab is focused and the directory is visible.

### 4.2 Deferred Garbage Collection (GC)

Physical deletion of blocks with `ref_count === 0` is decoupled from the write pipeline.

A background worker triggers a sweep during `requestIdleCallback` to reclaim space.

---

## 5. Summary of Key Implementation Priorities

- **Atomicity:** Ensure the 3-store transaction is truly atomic; never split metadata updates from data persistence.
- **Deduplication:** Content-addressing is the core value; `ref_counts` must be accurate to prevent data loss.
- **Efficiency:** The RLE "shattering" and "normalization" logic is what allows this FS to handle database-like workloads.
