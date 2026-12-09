const originalWidth = 780;
const originalHeight = 1688;
const mids = new WeakMap();

async function resizeJPEG(blob, width, height) {
  const bitmap = await createImageBitmap(blob, { resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' });
  try {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: .85 });
  } finally {
    bitmap.close();
  }
}

export async function prepareMips(photos, boards, say) {
  const start = performance.now();
  const ids = [...new Set(boards.map(board => board.thumb).filter(id => id != null))];
  let bytes = 0, failedMips = 0;
  for (const [i, id] of ids.entries()) {
    say('准备三档图 ' + (i + 1) + '/' + ids.length);
    try {
      const blob = await photos.source(id);
      const levels = new Map();
      for (const width of [195, 390, originalWidth]) {
        // 合成页的原 JPEG 已是最高档。
        const mip = typeof id === 'number' && width === originalWidth
          ? blob : await resizeJPEG(blob, width, originalHeight * width / originalWidth);
        levels.set(width, mip);
        if (mip !== blob) bytes += mip.size;
      }
      mids.set(blob, levels);
    } catch {
      failedMips++;
    }
  }
  return { prepMipMs: performance.now() - start, extraMipBytes: bytes, failedMips };
}

export async function imageResource(original, width, height) {
  const h = Math.round(height);
  const blob = mids.get(original)?.get(width) ?? await resizeJPEG(original, width, h);
  const src = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = src;
    await image.decode();
    return { src, width, height: h, close: () => URL.revokeObjectURL(src) };
  } catch (error) {
    URL.revokeObjectURL(src);
    throw error;
  }
}
