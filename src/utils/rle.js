/**
 * RLE helpers for the `blocks` array on file entries.
 *
 * A BlockRef is either:
 *   - string  — a unique block (single occurrence), value is the SHA-256 hash
 *   - { h: string, r: number } — a repeated run of `r` identical blocks
 */

export function rleHash(ref) {
  return typeof ref === 'string' ? ref : ref.h;
}

export function rleCount(ref) {
  return typeof ref === 'string' ? 1 : ref.r;
}

/** Total number of logical blocks represented by a BlockRef array. */
export function rleLength(blocks) {
  let n = 0;
  for (const ref of blocks) n += rleCount(ref);
  return n;
}

/** Return the hash for logical block index `idx`, or null if out of range. */
export function rleGetHash(blocks, idx) {
  let pos = 0;
  for (const ref of blocks) {
    const c = rleCount(ref);
    if (idx < pos + c) return rleHash(ref);
    pos += c;
  }
  return null;
}

/**
 * Merge adjacent identical hashes into compact RLE form.
 * Input can be a mix of strings and { h, r } objects (e.g. after rleReplace).
 */
export function rleNormalize(blocks) {
  const out = [];
  for (const ref of blocks) {
    const h = rleHash(ref);
    const c = rleCount(ref);
    if (c === 0) continue;
    if (out.length > 0 && rleHash(out[out.length - 1]) === h) {
      const prev = out[out.length - 1];
      const prevC = rleCount(prev);
      out[out.length - 1] = { h, r: prevC + c };
    } else {
      out.push(c === 1 ? h : { h, r: c });
    }
  }
  return out;
}

/**
 * Replace logical blocks [startIdx, endIdx) with `newHashes` (flat string[]).
 * Correctly handles partial overlaps with existing RLE runs (the "shatter" step).
 * Returns a normalized BlockRef[].
 */
export function rleReplace(blocks, startIdx, endIdx, newHashes) {
  const prefix = [];
  const suffix = [];
  let pos = 0;

  for (const ref of blocks) {
    const h = rleHash(ref);
    const c = rleCount(ref);
    const refEnd = pos + c;

    if (refEnd <= startIdx) {
      // Entirely before the write range — keep as-is.
      prefix.push(ref);
    } else if (pos >= endIdx) {
      // Entirely after the write range — keep as-is.
      suffix.push(ref);
    } else {
      // This run overlaps the write range; split out the portions outside it.
      if (pos < startIdx) {
        const lead = startIdx - pos;
        prefix.push(lead === 1 ? h : { h, r: lead });
      }
      if (refEnd > endIdx) {
        const trail = refEnd - endIdx;
        suffix.push(trail === 1 ? h : { h, r: trail });
      }
    }
    pos = refEnd;
  }

  // newHashes covers exactly [startIdx, endIdx); concat and normalize.
  return rleNormalize([...prefix, ...newHashes, ...suffix]);
}

/**
 * Extract the hashes for logical blocks [startIdx, endIdx) as a flat string[].
 * Returns fewer than (endIdx - startIdx) entries if the array is shorter.
 */
export function rleExtract(blocks, startIdx, endIdx) {
  const result = [];
  let pos = 0;
  for (const ref of blocks) {
    const h = rleHash(ref);
    const c = rleCount(ref);
    const refEnd = pos + c;
    if (refEnd <= startIdx) { pos = refEnd; continue; }
    if (pos >= endIdx) break;
    const lo = Math.max(0, startIdx - pos);
    const hi = Math.min(c, endIdx - pos);
    for (let i = lo; i < hi; i++) result.push(h);
    pos = refEnd;
  }
  return result;
}
