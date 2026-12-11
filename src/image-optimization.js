import { createHash } from 'node:crypto';
import convertHeic from 'heic-convert';
import sharp from 'sharp';

const defaults = { maxWidth: 2000, maxHeight: 2000, maxBytes: 300 * 1024, quality: 82, minQuality: 30 };

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
}

function copyResult(result) {
  return { ...result, bytes: Buffer.from(result.bytes), roi: { ...result.roi } };
}

// Instance-scoped LRU cache. Nothing is cached unless the caller passes an instance.
export function createImageOptimizationCache(maxEntries = 32) {
  positiveInteger(maxEntries, 'maxEntries');
  const entries = new Map();
  return {
    get(key) {
      const value = entries.get(key);
      if (!value) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return copyResult(value);
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, copyResult(value));
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    clear() { entries.clear(); },
    get size() { return entries.size; },
  };
}

export function checksumImage(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Image must be a Buffer');
  return createHash('sha256').update(bytes).digest('hex');
}

async function imageSource(bytes, mimeType) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new TypeError('Image must be a nonempty Buffer');
  if (mimeType === 'image/heic' || mimeType === 'image/heif') {
    return Buffer.from(await convertHeic({ buffer: bytes, format: 'JPEG', quality: 0.9 }));
  }
  return bytes;
}

// A 64-bit difference hash; compare hashes with hammingDistance, not string equality.
export async function perceptualHash(bytes, { mimeType } = {}) {
  const source = await imageSource(bytes, mimeType);
  const { data } = await sharp(source).rotate().resize(9, 8, { fit: 'fill' })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  let hash = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    hash = (hash << 1n) | BigInt(data[y * 9 + x] > data[y * 9 + x + 1]);
  }
  return hash.toString(16).padStart(16, '0');
}

export function hammingDistance(first, second) {
  if (!/^[0-9a-f]{16}$/i.test(first) || !/^[0-9a-f]{16}$/i.test(second)) throw new TypeError('Expected two 64-bit hex hashes');
  let bits = BigInt(`0x${first}`) ^ BigInt(`0x${second}`);
  let count = 0;
  while (bits) { bits &= bits - 1n; count++; }
  return count;
}

// Heuristic ROI: the half-size area with the strongest local contrast.
// It is advisory; compression never crops away the rest of the image.
export async function detectImageRoi(bytes, { mimeType } = {}) {
  const source = await imageSource(bytes, mimeType);
  const metadata = await sharp(source).rotate().toBuffer({ resolveWithObject: true });
  const { width, height } = metadata.info;
  const side = 64;
  const { data } = await sharp(metadata.data).resize(side, side, { fit: 'fill', kernel: 'nearest' })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  const score = Array.from({ length: side * side }, (_, index) => {
    const x = index % side;
    const y = Math.floor(index / side);
    return (x ? Math.abs(data[index] - data[index - 1]) : 0)
      + (y ? Math.abs(data[index] - data[index - side]) : 0);
  });
  const span = 32;
  let best = { x: 16, y: 16, score: 0 };
  for (let y = 0; y <= side - span; y++) for (let x = 0; x <= side - span; x++) {
    let sum = 0;
    for (let row = y; row < y + span; row++) for (let col = x; col < x + span; col++) sum += score[row * side + col];
    if (sum > best.score) best = { x, y, score: sum };
  }
  const left = Math.round(best.x * width / side);
  const top = Math.round(best.y * height / side);
  return { left, top, width: Math.max(1, Math.min(width - left, Math.round(width / 2))), height: Math.max(1, Math.min(height - top, Math.round(height / 2))) };
}

export async function compressAndResizeImage(bytes, options = {}) {
  const { maxWidth, maxHeight, maxBytes, quality, minQuality } = { ...defaults, ...options };
  for (const [name, value] of Object.entries({ maxWidth, maxHeight, maxBytes, quality, minQuality })) positiveInteger(value, name);
  if (quality > 100 || minQuality > quality) throw new RangeError('Invalid JPEG quality range');
  const source = await imageSource(bytes, options.mimeType);
  let scale = 1;
  while (scale >= 0.125) {
    const width = Math.max(1, Math.round(maxWidth * scale));
    const height = Math.max(1, Math.round(maxHeight * scale));
    for (let q = quality; q >= minQuality; q = Math.max(minQuality, q - 12)) {
      const output = await sharp(source).rotate().resize({ width, height, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: q, mozjpeg: true }).toBuffer({ resolveWithObject: true });
      if (output.data.length <= maxBytes) return { bytes: output.data, mimeType: 'image/jpeg', width: output.info.width, height: output.info.height };
      if (q === minQuality) break;
    }
    scale /= 2;
  }
  throw new RangeError('Image cannot fit within maxBytes');
}

// Standalone entry point. A caller can decide later when to invoke it.
export async function optimizeImage(bytes, options = {}) {
  const { cache, ...settings } = options;
  const checksum = checksumImage(bytes);
  const key = `${checksum}:${JSON.stringify({ ...defaults, ...settings })}`;
  const cached = cache?.get(key);
  if (cached) return cached;
  const [hash, roi, compressed] = await Promise.all([
    perceptualHash(bytes, settings), detectImageRoi(bytes, settings), compressAndResizeImage(bytes, settings),
  ]);
  const result = { ...compressed, checksum, perceptualHash: hash, roi };
  cache?.set(key, result);
  return result;
}
