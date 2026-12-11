import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  checksumImage, perceptualHash, hammingDistance, detectImageRoi,
  compressAndResizeImage, createImageOptimizationCache, optimizeImage,
} from '../src/image-optimization.js';

async function gradient(reverse = false) {
  const width = 96;
  const height = 64;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = Math.round(255 * (reverse ? width - 1 - x : x) / (width - 1));
    data.fill(value, (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

test('checksum is exact while perceptual hash compares visual patterns', async () => {
  const first = await gradient();
  const reversed = await gradient(true);
  assert.equal(checksumImage(first).length, 64);
  assert.notEqual(checksumImage(first), checksumImage(reversed));
  const firstHash = await perceptualHash(first);
  assert.equal(firstHash, await perceptualHash(await sharp(first).jpeg({ quality: 80 }).toBuffer()));
  assert.ok(hammingDistance(firstHash, await perceptualHash(reversed)) > 0);
  assert.equal(hammingDistance(firstHash, firstHash), 0);
});

test('compression respects dimensions and byte limit without cropping', async () => {
  const input = await gradient();
  const output = await compressAndResizeImage(input, { maxWidth: 48, maxHeight: 48, maxBytes: 1000 });
  assert.equal(output.mimeType, 'image/jpeg');
  assert.equal(output.width, 48);
  assert.equal(output.height, 32);
  assert.ok(output.bytes.length <= 1000);
  await assert.rejects(compressAndResizeImage(input, { maxBytes: 1 }), /cannot fit/);
  await assert.rejects(compressAndResizeImage(input, { quality: 101 }), /quality/);
});

test('ROI locates the textured area and cache returns independent buffers', async () => {
  const width = 64;
  const height = 64;
  const data = Buffer.alloc(width * height * 3, 128);
  for (let y = 40; y < 64; y++) for (let x = 40; x < 64; x++) {
    const value = (x + y) % 2 ? 0 : 255;
    data.fill(value, (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  const input = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const roi = await detectImageRoi(input);
  assert.ok(roi.left >= 24 && roi.top >= 24);
  const cache = createImageOptimizationCache(1);
  const first = await optimizeImage(input, { cache });
  assert.equal(cache.size, 1);
  first.bytes.fill(0);
  first.roi.left = 0;
  const second = await optimizeImage(input, { cache });
  assert.notEqual(second.bytes[0], 0);
  assert.deepEqual(second.roi, roi);
  await optimizeImage(await gradient(), { cache });
  assert.equal(cache.size, 1);
});
