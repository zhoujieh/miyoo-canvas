import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORTRAIT_ID,
  PRESET_PORTRAITS,
  defaultPortraitForName,
  isPresetPortraitId,
  portraitById,
} from '../../src/review/review-portraits.mjs';
import {
  AUTHOR_PROFILE_KEY,
  LEGACY_AUTHOR_KEY,
  MAX_AVATAR_FILE_BYTES,
  isSafeAvatarDataUrl,
  loadAuthorProfile,
  prepareUploadedAvatar,
  resolveAuthorIdentity,
  saveAuthorProfile,
  validateAvatarFile,
} from '../../src/review/review-author.mjs';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
    dump: () => Object.fromEntries(map),
  };
}

// 合法 1x1 透明 PNG 数据（含完整 PNG 魔数头）
const VALID_TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const VALID_TINY_PNG_URL = 'data:image/png;base64,' + VALID_TINY_PNG_BASE64;

test('提供 6 款裁切完成的 MiYoo 圆形插画资源，且无本地或外部链接', () => {
  assert.equal(PRESET_PORTRAITS.length, 6);
  const assetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets');
  const ids = new Set();
  for (const preset of PRESET_PORTRAITS) {
    assert.ok(preset.id && !ids.has(preset.id));
    ids.add(preset.id);
    assert.equal(isPresetPortraitId(preset.id), true);
    assert.match(preset.src, /^\/ui\/portrait-miyoo-[1-6]\.png$/);
    assert.doesNotMatch(preset.src, /\/Users\/|http:|https:/i);
    const assetFile = path.join(assetsDir, path.basename(preset.src));
    const bytes = fs.readFileSync(assetFile);
    assert.ok(bytes.length > 100 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47, `合法 PNG 头：${assetFile}`);
  }
  assert.equal(portraitById('nonexistent').id, DEFAULT_PORTRAIT_ID);
  assert.ok(isPresetPortraitId(defaultPortraitForName('阿杰').id));
});

test('上传头像校验支持类型、大小与损坏图片拦截', async () => {
  assert.throws(() => validateAvatarFile(null), /选择图片/);
  assert.throws(() => validateAvatarFile({ type: 'image/svg+xml', size: 120 }), /仅支持 PNG、JPEG 或 WebP/);
  assert.throws(() => validateAvatarFile({ type: 'text/plain', size: 120 }), /仅支持 PNG、JPEG 或 WebP/);
  assert.throws(() => validateAvatarFile({ type: 'image/png', size: 0 }), /为空或已损坏/);
  assert.throws(() => validateAvatarFile({ type: 'image/png', size: MAX_AVATAR_FILE_BYTES + 1 }), /2 MiB/);

  await assert.rejects(
    () => prepareUploadedAvatar(
      { type: 'image/png', size: 1024 },
      { decodeImage: async () => { throw new Error('无法解码图片，文件可能已损坏'); } },
    ),
    /损坏/,
  );

  await assert.rejects(
    () => prepareUploadedAvatar(
      { type: 'image/png', size: 1024 },
      {
        decodeImage: async () => ({ width: 64, height: 64, close() {} }),
        renderCircle: () => ({ dataUrl: 'data:image/png;base64,bm90LWEtcG5n', mime: 'image/png' }),
      },
    ),
    /格式无效/,
  );

  const valid = await prepareUploadedAvatar(
    { type: 'image/png', size: 1024 },
    {
      decodeImage: async () => ({ width: 200, height: 120, close() {} }),
      renderCircle: () => ({ dataUrl: VALID_TINY_PNG_URL, mime: 'image/png', width: 128, height: 128 }),
    },
  );
  assert.equal(valid.kind, 'upload');
  assert.equal(valid.dataUrl, VALID_TINY_PNG_URL);
});

test('作者配置持久化、旧字符串数据回退及损坏 JSON/图片安全回退', () => {
  // 1. 仅存在旧版字符串作者键时平滑回退到默认插画并保留昵称
  const legacyStorage = createMemoryStorage({ [LEGACY_AUTHOR_KEY]: '阿杰' });
  const legacyProfile = loadAuthorProfile(legacyStorage);
  assert.equal(legacyProfile.name, '阿杰');
  assert.equal(legacyProfile.avatar.kind, 'preset');
  assert.equal(legacyProfile.avatar.id, DEFAULT_PORTRAIT_ID);
  assert.equal(legacyProfile.recoveredFromLegacy, true);
  assert.equal(legacyProfile.recoveredFromCorrupt, false);

  // 2. 存储被损坏的 JSON 时安全恢复，不崩溃
  const corruptJsonStorage = createMemoryStorage({
    [LEGACY_AUTHOR_KEY]: '产品同学',
    [AUTHOR_PROFILE_KEY]: '{broken-json',
  });
  const recoveredJson = loadAuthorProfile(corruptJsonStorage);
  assert.equal(recoveredJson.name, '产品同学');
  assert.equal(recoveredJson.avatar.id, DEFAULT_PORTRAIT_ID);
  assert.equal(recoveredJson.recoveredFromCorrupt, true);

  // 3. 存储中包含非法协议或伪造 dataUrl 时回退到预设头像
  const corruptImgStorage = createMemoryStorage({
    [AUTHOR_PROFILE_KEY]: JSON.stringify({
      name: '设计',
      avatar: { kind: 'upload', dataUrl: 'https://evil.example.com/avatar.png' },
    }),
  });
  const recoveredImg = loadAuthorProfile(corruptImgStorage);
  assert.equal(recoveredImg.name, '设计');
  assert.equal(recoveredImg.avatar.kind, 'preset');
  assert.equal(recoveredImg.recoveredFromCorrupt, true);

  // 4. 正常保存与二次加载一致，并同步写入旧昵称键
  const cleanStorage = createMemoryStorage();
  saveAuthorProfile(cleanStorage, {
    name: '阿杰',
    avatar: { kind: 'upload', dataUrl: VALID_TINY_PNG_URL, mime: 'image/png' },
  });
  assert.equal(cleanStorage.getItem(LEGACY_AUTHOR_KEY), '阿杰');
  const reloaded = loadAuthorProfile(cleanStorage);
  assert.equal(reloaded.name, '阿杰');
  assert.equal(reloaded.avatar.kind, 'upload');
  assert.equal(reloaded.avatar.dataUrl, VALID_TINY_PNG_URL);
});

test('标记、评论、回复与修改单作者形象统一解析', () => {
  const currentProfile = {
    name: '阿杰',
    avatar: { kind: 'preset', id: 'miyoo-3' },
  };
  const noteWithExplicit = resolveAuthorIdentity({
    author: '小美',
    'x-author-avatar': { kind: 'preset', id: 'miyoo-6' },
  }, currentProfile);
  assert.equal(noteWithExplicit.name, '小美');
  assert.equal(noteWithExplicit.avatar.id, 'miyoo-6');

  const noteLegacySameAuthor = resolveAuthorIdentity({ author: '阿杰' }, currentProfile);
  assert.equal(noteLegacySameAuthor.avatar.id, 'miyoo-3');
  assert.equal(noteLegacySameAuthor.src, portraitById('miyoo-3').src);

  // 空署名或旧「未署名」统一回退为当前画布用户身份，不再展示「未署名」
  const emptyEntry = resolveAuthorIdentity({}, currentProfile);
  assert.equal(emptyEntry.name, '阿杰');
  assert.equal(emptyEntry.avatar.id, 'miyoo-3');
  const unnamedEntry = resolveAuthorIdentity({ author: '未署名' }, currentProfile);
  assert.equal(unnamedEntry.name, '阿杰');
  assert.equal(unnamedEntry.avatar.id, 'miyoo-3');
});
