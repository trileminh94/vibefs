/**
 * IndexedFS v4.2
 * Distributed, Content-Addressable, RLE-Optimized Browser File System
 *
 * Usage:
 *   import * as fs from './index.js';
 *   await fs.init();
 *   await fs.mkdir('/docs');
 *   await fs.write('/docs/hello.txt', 0, new TextEncoder().encode('hello'));
 *   const stream = fs.read('/docs/hello.txt');
 */

export { init, mkdir, rm, mv, write, read, stat, ls, setVisible, FSError } from './src/fs.js';
