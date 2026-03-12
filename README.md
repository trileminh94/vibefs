# IndexedFS v4.2

A distributed, content-addressable, RLE-optimized file system that runs entirely in the browser, built on IndexedDB, WebLocks, and BroadcastChannel.

---

## Features

- **Content-addressable storage** — blocks are stored by their SHA-256 hash; identical content is never written twice
- **RLE metadata** — the block map uses run-length encoding so sparse and repetitive files have near-zero metadata overhead
- **Atomic writes** — every mutation touches all three IndexedDB stores in a single transaction; there is no partial-write state
- **WebLocks concurrency** — concurrent writes to the same file and concurrent structural changes (mkdir/rm/mv) are safely serialized
- **Cross-tab sync** — a BroadcastChannel invalidation message is broadcast after every write so other tabs can stay coherent
- **Stream-native reads** — `read()` returns a `ReadableStream` with a 3-block high-water mark; blocks are pulled from IndexedDB lazily as the consumer requests them
- **Deferred GC** — blocks whose reference count drops to zero are reclaimed in the background during `requestIdleCallback`, keeping write latency low

---

## Architecture

### Storage — Triple-Store Model

All state lives in a single IndexedDB database (`IndexedFS`) with three object stores:

| Store | Key | Value |
|---|---|---|
| `entries` | `id` (UUID) | `{ id, name, parentId, type, size, ctime, mtime, version, blocks }` |
| `blocks` | `hash` | `{ hash, data: Uint8Array }` |
| `ref_counts` | `hash` | `{ hash, count: number }` |

Every operation that touches more than one store does so inside a single IDB transaction, guaranteeing atomicity.

### Block Metadata — RLE Encoding

The `blocks` field on a file entry is an array of `BlockRef` values:

```js
type BlockRef = string              // unique block — the SHA-256 hash itself
              | { h: string, r: number }  // repeated run of r identical blocks
```

After every write the array is re-normalized: adjacent identical hashes are merged into a single `{ h, r }` object. A 1 GB file of zeros needs exactly one entry in its block map regardless of how many 128 KB chunks it spans.

### Constants

| Name | Value |
|---|---|
| `BLOCK_SIZE` | 131 072 bytes (128 KiB) |
| `ZERO_BLOCK_HASH` | SHA-256 of 128 KiB of `0x00` (pre-computed literal) |
| `ROOT_ID` | `00000000-0000-0000-0000-000000000000` |

### Concurrency — WebLocks Hierarchy

| Operation | Locks acquired |
|---|---|
| File write / RMW | Shared on `parentId` + Exclusive on file `id` |
| mkdir / rm | Exclusive on `parentId` |
| mv (same dir) | Exclusive on `parentId` |
| mv (across dirs) | Exclusive on both parent IDs, acquired in lexicographic UUID order to prevent deadlocks |

Locks are held until the IDB transaction fires `oncomplete` **and** the BroadcastChannel invalidation message has been sent.

### Write Pipeline

```
1. RMW       — fetch boundary blocks for unaligned writes (offset % 128KB ≠ 0)
2. Shatter   — split any RLE run that overlaps the write range into individual entries
3. Hash      — crypto.subtle.digest('SHA-256') with a concurrency window of 4
4. Dedup     — all-zero chunks are mapped to ZERO_BLOCK_HASH without calling crypto.subtle
5. Commit    — single atomic transaction:
                 · increment ref_counts for incoming hashes
                 · decrement ref_counts for replaced hashes
                 · put block data only if hash not already present
                 · rleReplace + rleNormalize the entry's blocks array
                 · update size / mtime / version on the entry
```

### Read Pipeline

`read()` returns a `ReadableStream<Uint8Array>`. Blocks are pulled from IndexedDB only as the consumer requests data. The high-water mark is 3 blocks, providing a one-block read-ahead buffer without holding megabytes of RAM. Unaligned start and end offsets are handled with `Uint8Array.prototype.subarray()` — no extra copies.

### Garbage Collection

Reference counts are decremented synchronously during writes and deletes, but the physical block data is never deleted during a write transaction. A background sweep runs during `requestIdleCallback`, processes up to 50 zero-ref-count hashes per idle slot, and re-checks the count inside a read-write transaction before deleting to guard against races.

---

## Module Map

```
index.js                  re-exports the public API
src/
  fs.js                   public API (init, mkdir, rm, mv, write, read, stat, ls)
  constants.js            BLOCK_SIZE, ROOT_ID, ZERO_BLOCK_HASH
  locks.js                WebLocks wrappers (lockForFileWrite / Structural / Move)
  channel.js              BroadcastChannel send/receive helpers
  inode-cache.js          in-memory inode tree; hybrid-lazy hydration + stale marking
  gc.js                   deferred GC via requestIdleCallback
  db/
    schema.js             openDB() + ensureRoot()
    transaction.js        Promise wrappers for IDB requests and transactions
  io/
    write.js              full RMW → hash → commit pipeline
    read.js               ReadableStream factory (entry-level, no path resolution)
  utils/
    rle.js                rleNormalize, rleReplace, rleExtract, rleGetHash
    hash.js               hashChunks() with concurrency window, zero-block fast path
    uuid.js               crypto.randomUUID() wrapper
```

---

## Usage

### Setup

Serve the project from any static HTTP server (ES modules require `http://` or `https://`):

```bash
python3 -m http.server 4321
# open http://localhost:4321/demo.html
```

### API

```js
import * as fs from './index.js';

// Call once on startup.
await fs.init();
```

#### `mkdir(path)`

```js
await fs.mkdir('/projects/src');
```

#### `write(path, offset, data)`

Creates the file if it does not exist. `data` is a `Uint8Array` or `ArrayBuffer`.

```js
const enc = new TextEncoder();

// Write from the beginning.
await fs.write('/projects/src/main.js', 0, enc.encode('console.log("hello")'));

// Overwrite a range mid-file (RMW for unaligned offsets is automatic).
await fs.write('/projects/src/main.js', 12, enc.encode('world'));
```

#### `read(path, offset?, length?)`

Returns a `ReadableStream<Uint8Array>`. Pipe it anywhere streams are accepted.

```js
const stream = fs.read('/projects/src/main.js');
const text = await new Response(stream).text();

// Read a slice.
const chunk = fs.read('/big.bin', 131072, 65536); // offset 128 KB, 64 KB long
```

#### `stat(path)`

```js
const info = await fs.stat('/projects/src/main.js');
// { id, name, parentId, type, size, ctime, mtime, version }
```

#### `ls(path)`

```js
const entries = await fs.ls('/projects/src');
// [ { id, name, type, size, ctime, mtime, version }, … ]
```

#### `rm(path, { recursive? })`

```js
await fs.rm('/projects/src/main.js');
await fs.rm('/projects', { recursive: true });
```

#### `mv(srcPath, dstPath)`

```js
await fs.mv('/projects/src/main.js', '/projects/src/index.js');
await fs.mv('/projects/src', '/projects/lib'); // rename a directory
```

#### `setVisible(id, visible)` *(UI integration)*

Informs the cache that a directory is currently visible on screen. When `true` and the tab is focused, stale invalidations from other tabs cause an immediate eviction and re-fetch rather than a lazy one.

```js
fs.setVisible(directoryId, true);
```

---

## Demo App

`demo.html` is a self-contained single-page app that exercises the full API.

**Terminal commands**

```
mkdir /foo/bar
write /foo/bar/hello.txt 0 'hello, world'
write /foo/bar/hello.txt 7 'IndexedFS'
read  /foo/bar/hello.txt
ls    /foo/bar
stat  /foo/bar/hello.txt
mv    /foo/bar/hello.txt /foo/bar/HELLO.txt
rm -r /foo
demo                          run a scripted walkthrough
clear
help
```

The left sidebar shows a live file tree that updates after every mutation. Clicking a file reads it immediately. The editor panel at the bottom lets you write arbitrary text content to any path at any byte offset.

---

## Browser Compatibility

Requires a browser that supports:

- [IndexedDB](https://caniuse.com/indexeddb) — storage
- [Web Locks API](https://caniuse.com/web-locks) — concurrency
- [BroadcastChannel](https://caniuse.com/broadcastchannel) — cross-tab sync
- [SubtleCrypto](https://caniuse.com/cryptography) — SHA-256 hashing
- [ReadableStream](https://caniuse.com/streams) — streaming reads
- [ES Modules](https://caniuse.com/es6-module) — module system

All of the above are available in Chrome 89+, Firefox 90+, and Safari 15.4+.
