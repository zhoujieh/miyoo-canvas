// @ts-check
import { DEFAULT_PORTRAIT_ID, PRESET_PORTRAITS, defaultPortraitForName, isPresetPortraitId, portraitById } from './review-portraits.mjs';

export const LEGACY_AUTHOR_KEY = 'miyoo-canvas-annotation-author';
export const AUTHOR_PROFILE_KEY = 'miyoo-canvas-review-profile';
export const REVIEWER_ENTRY_PREFIX = 'miyoo-public-reviewer-entered:';
export const ALLOWED_AVATAR_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
export const AVATAR_ACCEPT = ALLOWED_AVATAR_TYPES.join(',');
export const MAX_AVATAR_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_AVATAR_DATA_URL_BYTES = 256 * 1024;
export const AVATAR_EXPORT_SIZE = 128;

// 公网评审模式默认昵称词库（32 个无数字编号、具设计/产品感的中文名）。
export const REVIEWER_DEFAULT_NICKNAMES = Object.freeze([
  '云杉', '青岚', '拾光', '星尘', '白鹭', '橘光', '微澜', '初见',
  '流萤', '清风', '望舒', '林间', '晨雾', '松风', '青瓷', '浅夏',
  '书屿', '浮光', '知白', '霁月', '秋水', '南风', '远山', '山岚',
  '晚照', '溪亭', '晴昼', '竹影', '海棠', '素月', '云岫', '暮雪',
]);

function stableStringHash(/** @type {any} */ input) {
  let hash = 2166136261;
  const text = String(input ?? '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * 基于 `runtime.viewerAuthorId` 确定性地分配默认中文昵称与预设头像。
 */
export function derivePublicReviewerDefaults(/** @type {any} */ viewerAuthorId) {
  const seed = typeof viewerAuthorId === 'string' && viewerAuthorId.trim() ? viewerAuthorId.trim() : '';
  if (!seed) {
    return {
      name: REVIEWER_DEFAULT_NICKNAMES[0],
      avatar: { kind: 'preset', id: DEFAULT_PORTRAIT_ID },
    };
  }
  const hash = stableStringHash(seed);
  const name = REVIEWER_DEFAULT_NICKNAMES[hash % REVIEWER_DEFAULT_NICKNAMES.length];
  const portrait = PRESET_PORTRAITS[(hash >>> 5) % PRESET_PORTRAITS.length] ?? PRESET_PORTRAITS[0];
  return {
    name,
    avatar: { kind: 'preset', id: portrait.id },
  };
}

export function reviewerEntryKey(/** @type {any} */ scope) {
  return `${REVIEWER_ENTRY_PREFIX}${scope || 'default'}`;
}

export function hasConfirmedReviewerEntry(/** @type {any} */ storage, /** @type {any} */ scope) {
  try {
    return storage?.getItem(reviewerEntryKey(scope)) === '1';
  } catch {
    return false;
  }
}

export function confirmReviewerEntry(/** @type {any} */ storage, /** @type {any} */ scope) {
  try {
    storage?.setItem(reviewerEntryKey(scope), '1');
    return true;
  } catch {
    return false;
  }
}

/**
 * 判定是否应在首次进入画布时展示公网评论者昵称入场卡片
 * @param {{ serverMode?: string, canWriteAnnotation?: boolean, confirmed?: boolean }} params
 */
export function shouldShowReviewerEntry({ serverMode, canWriteAnnotation, confirmed }) {
  return serverMode === 'public-review' && Boolean(canWriteAnnotation) && !confirmed;
}

const DEFAULT_NAME = '我';
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

function decodeBase64Prefix(/** @type {any} */ base64, byteLimit = 16) {
  const charLimit = Math.ceil(byteLimit / 3) * 4;
  const slice = base64.slice(0, charLimit);
  if (typeof (/** @type {any} */ (globalThis).Buffer) !== 'undefined') {
    return (/** @type {any} */ (globalThis).Buffer).from(slice, 'base64');
  }
  const binary = atob(slice);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hasValidImageMagic(/** @type {any} */ mime, /** @type {any} */ base64) {
  try {
    const bytes = decodeBase64Prefix(base64, 16);
    if (mime === 'image/png') {
      return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    }
    if (mime === 'image/jpeg') {
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    }
    if (mime === 'image/webp') {
      return bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    }
    return false;
  } catch {
    return false;
  }
}

export function isSafeAvatarDataUrl(/** @type {any} */ value) {
  if (typeof value !== 'string' || !value || value.length > MAX_AVATAR_DATA_URL_BYTES * 1.45) return false;
  const match = DATA_URL_RE.exec(value.trim());
  if (!match) return false;
  const [, mime, base64] = match;
  if (!ALLOWED_AVATAR_TYPES.includes(mime)) return false;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((base64.length * 3) / 4) - padding;
  if (estimatedBytes <= 0 || estimatedBytes > MAX_AVATAR_DATA_URL_BYTES) return false;
  return hasValidImageMagic(mime, base64);
}

export function normalizeAvatar(/** @type {any} */ avatar, fallbackId = DEFAULT_PORTRAIT_ID) {
  const safeFallbackId = isPresetPortraitId(fallbackId) ? fallbackId : DEFAULT_PORTRAIT_ID;
  if (avatar && typeof avatar === 'object') {
    if (avatar.kind === 'preset' && isPresetPortraitId(avatar.id)) {
      return { kind: 'preset', id: avatar.id };
    }
    if (avatar.kind === 'upload' && isSafeAvatarDataUrl(avatar.dataUrl)) {
      return {
        kind: 'upload',
        dataUrl: avatar.dataUrl.trim(),
        mime: typeof avatar.mime === 'string' && ALLOWED_AVATAR_TYPES.includes(avatar.mime) ? avatar.mime : 'image/png',
        ...(Number.isFinite(avatar.width) && avatar.width > 0 ? { width: avatar.width } : {}),
        ...(Number.isFinite(avatar.height) && avatar.height > 0 ? { height: avatar.height } : {}),
      };
    }
  }
  return { kind: 'preset', id: safeFallbackId };
}

export function normalizeAuthorName(/** @type {any} */ value, fallbackName = DEFAULT_NAME) {
  if (typeof value !== 'string') return fallbackName;
  const trimmed = value.trim().slice(0, 40);
  return trimmed || fallbackName;
}

export function avatarSourceOf(/** @type {any} */ avatar, fallbackName = DEFAULT_NAME) {
  if (avatar?.kind === 'upload' && isSafeAvatarDataUrl(avatar.dataUrl)) {
    return avatar.dataUrl;
  }
  if (avatar?.kind === 'preset' && isPresetPortraitId(avatar.id)) {
    return portraitById(avatar.id).src;
  }
  return defaultPortraitForName(fallbackName).src;
}

/** @returns {any} */
export function loadAuthorProfile(/** @type {any} */ storage, /** @type {any} */ options = {}) {
  const defaultName = typeof options?.defaultName === 'string' && options.defaultName.trim()
    ? options.defaultName.trim().slice(0, 40)
    : DEFAULT_NAME;
  const fallbackAvatarId = options?.defaultAvatar?.kind === 'preset' && isPresetPortraitId(options.defaultAvatar.id)
    ? options.defaultAvatar.id
    : DEFAULT_PORTRAIT_ID;
  const defaultAvatar = { kind: 'preset', id: fallbackAvatarId };
  let legacyName = '';
  try {
    const rawLegacy = storage?.getItem(LEGACY_AUTHOR_KEY);
    if (typeof rawLegacy === 'string' && rawLegacy.trim()) {
      legacyName = rawLegacy.trim().slice(0, 40);
    }
  } catch {
    // 忽略不可读的本机存储。
  }

  let rawProfile = null;
  try {
    rawProfile = storage?.getItem(AUTHOR_PROFILE_KEY) ?? null;
  } catch {
    rawProfile = null;
  }

  if (!rawProfile) {
    const useLegacy = legacyName && !(defaultName !== DEFAULT_NAME && legacyName === DEFAULT_NAME);
    const name = useLegacy ? legacyName : defaultName;
    return {
      version: 1,
      name,
      avatar: defaultAvatar,
      recoveredFromLegacy: Boolean(useLegacy),
      recoveredFromCorrupt: false,
    };
  }

  try {
    const parsed = JSON.parse(rawProfile);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid profile shape');
    }
    const rawSavedName = parsed.name ?? legacyName;
    const cleanedSaved = typeof rawSavedName === 'string' ? rawSavedName.trim() : '';
    const name = cleanedSaved && !(defaultName !== DEFAULT_NAME && cleanedSaved === DEFAULT_NAME)
      ? normalizeAuthorName(cleanedSaved, defaultName)
      : defaultName;
    const avatar = normalizeAvatar(parsed.avatar, fallbackAvatarId);
    const hadInvalidUpload = parsed.avatar?.kind === 'upload' && avatar.kind !== 'upload';
    const hadInvalidPreset = parsed.avatar?.kind === 'preset' && !isPresetPortraitId(parsed.avatar.id);
    return {
      version: 1,
      name,
      avatar,
      recoveredFromLegacy: false,
      recoveredFromCorrupt: hadInvalidUpload || hadInvalidPreset,
    };
  } catch {
    const useLegacy = legacyName && !(defaultName !== DEFAULT_NAME && legacyName === DEFAULT_NAME);
    return {
      version: 1,
      name: useLegacy ? legacyName : defaultName,
      avatar: defaultAvatar,
      recoveredFromLegacy: Boolean(useLegacy),
      recoveredFromCorrupt: true,
    };
  }
}

export function saveAuthorProfile(/** @type {any} */ storage, /** @type {any} */ profile, /** @type {any} */ options = {}) {
  const defaultName = typeof options?.defaultName === 'string' && options.defaultName.trim()
    ? options.defaultName.trim().slice(0, 40)
    : DEFAULT_NAME;
  const fallbackAvatarId = options?.defaultAvatar?.kind === 'preset' && isPresetPortraitId(options.defaultAvatar.id)
    ? options.defaultAvatar.id
    : DEFAULT_PORTRAIT_ID;
  const normalized = {
    version: 1,
    name: normalizeAuthorName(profile?.name, defaultName),
    avatar: normalizeAvatar(profile?.avatar, fallbackAvatarId),
  };
  try {
    storage?.setItem(LEGACY_AUTHOR_KEY, normalized.name);
    storage?.setItem(AUTHOR_PROFILE_KEY, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

export function validateAvatarFile(/** @type {any} */ file) {
  if (!file || typeof file !== 'object') {
    throw new Error('请选择图片文件');
  }
  const mime = String(file.type ?? '').toLowerCase();
  if (!ALLOWED_AVATAR_TYPES.includes(mime)) {
    throw new Error('仅支持 PNG、JPEG 或 WebP 格式的头像图片');
  }
  const size = Number(file.size ?? 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('图片文件为空或已损坏');
  }
  if (size > MAX_AVATAR_FILE_BYTES) {
    throw new Error('头像图片体积须小于或等于 2 MiB');
  }
  return { mime, size };
}

async function defaultDecodeImage(/** @type {any} */ file) {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('当前环境无法解码图片');
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('无法解码图片，文件可能已损坏');
  }
  if (!bitmap || !(bitmap.width > 0) || !(bitmap.height > 0)) {
    bitmap?.close?.();
    throw new Error('图片尺寸无效或文件已损坏');
  }
  return bitmap;
}

function defaultRenderCircle(/** @type {any} */ bitmap, /** @type {any} */ mime) {
  if (typeof document === 'undefined') {
    throw new Error('当前环境缺少裁剪画布');
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const sx = Math.floor((bitmap.width - side) / 2);
  const sy = Math.floor((bitmap.height - side) / 2);
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_EXPORT_SIZE;
  canvas.height = AVATAR_EXPORT_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化头像裁剪画布');
  ctx.clearRect(0, 0, AVATAR_EXPORT_SIZE, AVATAR_EXPORT_SIZE);
  ctx.save();
  ctx.beginPath();
  ctx.arc(AVATAR_EXPORT_SIZE / 2, AVATAR_EXPORT_SIZE / 2, AVATAR_EXPORT_SIZE / 2, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, AVATAR_EXPORT_SIZE, AVATAR_EXPORT_SIZE);
  ctx.restore();
  const outputMime = mime === 'image/webp' ? 'image/webp' : 'image/png';
  const dataUrl = canvas.toDataURL(outputMime);
  return { dataUrl, mime: outputMime, width: AVATAR_EXPORT_SIZE, height: AVATAR_EXPORT_SIZE };
}

export async function prepareUploadedAvatar(/** @type {any} */ file, /** @type {any} */ deps = {}) {
  const { mime } = validateAvatarFile(file);
  const decodeImage = deps.decodeImage ?? defaultDecodeImage;
  const renderCircle = deps.renderCircle ?? defaultRenderCircle;

  let bitmap;
  try {
    bitmap = await decodeImage(file);
    if (!bitmap || !(bitmap.width > 0) || !(bitmap.height > 0)) {
      throw new Error('图片尺寸无效或文件已损坏');
    }
    const rendered = await renderCircle(bitmap, mime);
    if (!rendered || !isSafeAvatarDataUrl(rendered.dataUrl)) {
      throw new Error('头像图片体积超限或数据格式无效');
    }
    return {
      kind: 'upload',
      dataUrl: rendered.dataUrl,
      mime: rendered.mime ?? mime,
      width: rendered.width ?? AVATAR_EXPORT_SIZE,
      height: rendered.height ?? AVATAR_EXPORT_SIZE,
    };
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error('无法处理所选头像图片');
  } finally {
    bitmap?.close?.();
  }
}

export function serializeAvatarExtension(/** @type {any} */ avatar) {
  const normalized = /** @type {any} */ (normalizeAvatar(avatar, DEFAULT_PORTRAIT_ID));
  if (normalized.kind === 'upload') {
    return { kind: 'upload', dataUrl: normalized.dataUrl, mime: normalized.mime };
  }
  return { kind: 'preset', id: normalized.id };
}

export function resolveAuthorIdentity(/** @type {any} */ entry, /** @type {any} */ currentProfile) {
  const rawName = typeof entry === 'string'
    ? entry
    : (typeof entry?.author === 'string' ? entry.author : '');
  const profileName = currentProfile?.name ? normalizeAuthorName(currentProfile.name) : '';
  const cleanedName = rawName.trim();
  const hasExplicitAuthor = Boolean(cleanedName && cleanedName !== '未署名');
  const name = hasExplicitAuthor ? cleanedName : (profileName || DEFAULT_NAME);

  const entryAvatar = entry && typeof entry === 'object' ? entry['x-author-avatar'] : null;
  let avatar = null;
  if (entryAvatar?.kind === 'upload' && isSafeAvatarDataUrl(entryAvatar.dataUrl)) {
    avatar = { kind: 'upload', dataUrl: entryAvatar.dataUrl, mime: entryAvatar.mime ?? 'image/png' };
  } else if (entryAvatar?.kind === 'preset' && isPresetPortraitId(entryAvatar.id)) {
    avatar = { kind: 'preset', id: entryAvatar.id };
  } else if (currentProfile && (name === profileName || !hasExplicitAuthor)) {
    avatar = normalizeAvatar(currentProfile.avatar, DEFAULT_PORTRAIT_ID);
  } else {
    const fallback = defaultPortraitForName(name);
    avatar = { kind: 'preset', id: fallback.id };
  }

  return {
    name,
    avatar,
    src: avatarSourceOf(avatar, name),
    initial: Array.from(name)[0] || '我',
  };
}
