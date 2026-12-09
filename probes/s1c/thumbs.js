export function paintFixture(g, width, height, id) {
  const gradient = g.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, 'hsl(' + id * 47 % 360 + ' 53% 41%)');
  gradient.addColorStop(.35, '#f2edfa');
  gradient.addColorStop(1, 'hsl(' + (id * 47 + 115) % 360 + ' 43% 68%)');
  g.fillStyle = gradient;
  g.fillRect(0, 0, width, height);
  const unit = width / 780;
  g.font = 'bold ' + 47 * unit + 'px system-ui';
  g.fillStyle = '#fff';
  g.fillText('浏览记录 ' + (id + 1), 40 * unit, 72 * unit);
  for (let row = 0, y = 125 * unit; y < height; row++, y += 198 * unit) {
    g.fillStyle = '#ffffffed';
    g.fillRect(35 * unit, y, width - 70 * unit, 171 * unit);
    g.fillStyle = 'hsl(' + (id * 31 + row * 53) % 360 + ' 61% 52%)';
    g.fillRect(52 * unit, y + 18 * unit, 144 * unit, 136 * unit);
    for (let i = 0; i < 25; i++) {
      g.fillStyle = 'hsla(' + (id * 11 + row * 37 + i * 23) % 360 + ' 68% 54% / .6)';
      g.fillRect((52 + i * 37 % 114) * unit, y + (21 + i * 29 % 105) * unit, 30 * unit, 28 * unit);
    }
    g.fillStyle = '#243148';
    g.font = 'bold ' + 33 * unit + 'px system-ui';
    g.fillText('分类 ' + (row + 1) + ' · 内容摘要', 220 * unit, y + 55 * unit);
    g.font = 22 * unit + 'px system-ui';
    g.fillText('浏览项目并查看详细信息', 220 * unit, y + 92 * unit);
    g.fillStyle = '#6774af';
    g.fillRect(220 * unit, y + 123 * unit, (110 + (row * 73 + id * 17) % 280) * unit, 12 * unit);
  }
}

const MiB = 1024 ** 2;
const width = 780, height = 1688;
export const budget = 64 * MiB;

async function makeFixtures(say) {
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const photos = [];
  for (let id = 0; id < 60; id++) {
    say('生成缩略图 ' + (id + 1) + '/60');
    paintFixture(g, width, height, id);
    const original = g.getImageData(0, 0, width, height);
    const image = g.createImageData(width, height);
    let strength = .125 + id % 12 * .0055;
    let jpeg;
    for (let attempt = 0; attempt < 5; attempt++) {
      image.data.set(original.data);
      let seed = 1013 + id * 971;
      for (let offset = 0; offset < image.data.length; offset += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = ((seed >>> 24) - 128) * strength;
        image.data[offset] += noise;
        image.data[offset + 1] += noise;
        image.data[offset + 2] += noise;
      }
      g.putImageData(image, 0, 0);
      jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: .8 });
      if (jpeg.size >= 150000 && jpeg.size <= 400000) break;
      strength *= jpeg.size < 150000 ? 1.3 : .75;
    }
    if (jpeg.size < 150000 || jpeg.size > 400000) throw new Error('缩略图大小超出 150–400 KB');
    photos.push(jpeg);
  }
  return photos;
}

export async function prepareThumbs(say) {
  const photos = await makeFixtures(say);
  const sources = new Map(photos.map((blob, id) => [id, Promise.resolve(blob)]));
  const sizes = photos.map(photo => photo.size);
  return {
    sizes: [Math.min(...sizes), Math.max(...sizes)],
    source(id) {
      if (!sources.has(id)) sources.set(id, fetch(id).then(response => {
        if (!response.ok) throw new Error('读取缩略图失败：' + response.status);
        return response.blob();
      }).catch(error => {
        sources.delete(id);
        throw error;
      }));
      return sources.get(id);
    },
  };
}

// 三家共享按可见区域、缩放与 DPR 分档的位图预算，优先保留中心板。
const bitmapResource = (blob, width, height) => createImageBitmap(blob, {
  resizeWidth: width, resizeHeight: height, resizeQuality: 'medium',
});

export function thumbCache(photos, invalidate, resource = bitmapResource) {
  const resident = new Map(), pending = new Map(), failed = new Set();
  const byBoard = new Map();
  let wanted = new Set(), used = 0, reserved = 0, peak = 0, evictions = 0, decodes = 0;
  let visible = 0, missing = 0, closed = false;
  function update(boards, camera, size, liveIds) {
    byBoard.clear();
    wanted = new Set();
    if (camera.s < .12) return;
    const needed = new Map();
    const level = [195, 390, 780].find(w => w >= 390 * camera.s * size.dpr) ?? 780;
    const h = height * level / width;
    const bytes = level * h * 4;
    for (const b of boards) {
      if (liveIds.has(b.id) || b.thumb == null) continue;
      const key = JSON.stringify([b.thumb, level]);
      byBoard.set(b.id, key);
      visible++;
      if (!resident.has(key)) missing++;
      if (needed.size < Math.floor(budget / bytes) && !needed.has(key)) needed.set(key, b.thumb);
    }
    wanted = new Set(needed.keys());
    for (const [key, source] of needed) {
      if (pending.size >= 4) break;
      if (resident.has(key) || pending.has(key) || failed.has(key)) continue;
      for (const [old, bitmap] of resident) {
        if (used + reserved + bytes <= budget) break;
        if (wanted.has(old)) continue;
        resident.delete(old);
        used -= bitmap.width * bitmap.height * 4;
        bitmap.close();
        evictions++;
      }
      if (used + reserved + bytes > budget) break;
      reserved += bytes;
      peak = Math.max(peak, used + reserved);
      const task = photos.source(source).then(blob => resource(blob, level, h)).then(bitmap => {
        decodes++;
        if (closed || !wanted.has(key)) bitmap.close();
        else {
          resident.set(key, bitmap);
          used += bytes;
        }
      }).catch(() => failed.add(key)).finally(() => {
        reserved -= bytes;
        pending.delete(key);
        if (!closed) invalidate();
      });
      pending.set(key, task);
    }
  }
  return {
    update,
    get: id => resident.get(byBoard.get(id)),
    stats: () => ({ budgetBytes: budget, peakBytes: peak, residentBytes: used, evictions, decodes,
      missingRatio: visible ? missing / visible : null, failed: failed.size }),
    async dispose() {
      closed = true;
      for (const bitmap of resident.values()) bitmap.close();
      resident.clear();
      await Promise.all(pending.values());
    },
  };
}
