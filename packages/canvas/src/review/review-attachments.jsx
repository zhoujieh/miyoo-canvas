// @ts-check
import React, { useEffect, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { PanelHeader, PanelShell } from '../ui';
import { Button, Dialog, IconButton } from '../ui/controls';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';

const MiB = 1024 ** 2;
export const DEFAULT_MAX_VIDEO_BYTES = 25 * MiB;
const imageTypes = ['image/png', 'image/jpeg'];
const videoType = 'video/mp4';
export const attachmentAccept = [...imageTypes, videoType].join(',');
const mediaURL = (/** @type {any} */ id) => projectUrl('/api/annotations/media?id=' + encodeURIComponent(id));
export const audioMediaUrl = (/** @type {any} */ id) => mediaURL(id);
export const attachmentsOf = (/** @type {any} */ item) => Array.isArray(item?.['x-attachments'])
  ? item['x-attachments'].filter(entry => entry && (entry.kind === 'image' || entry.kind === 'video'))
  : [];
export const audioAttachmentsOf = (/** @type {any} */ item) => Array.isArray(item?.['x-attachments'])
  ? item['x-attachments'].filter(entry => entry && entry.kind === 'audio' && typeof entry.id === 'string')
  : [];
const empty = { text: '', attachments: [], waiting: 0, error: '' };

export function formatVideoSizeLimit(/** @type {any} */ bytes) {
  if (bytes >= MiB && bytes % MiB === 0) return `${bytes / MiB} MiB`;
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1).replace(/\.0$/, '')} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} 字节`;
}

function readImage(/** @type {any} */ file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.readAsDataURL(file);
  });
}

export async function prepareAttachment(/** @type {any} */ file, /** @type {any} */ { maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES } = {}) {
  const id = safeRandomUUID();
  const mime = file.type;
  const name = file.name.replace(/[\p{Cc}]/gu, '').trim().slice(0, 120);
  if (mime === videoType) {
    const limit = Number.isFinite(maxVideoBytes) && maxVideoBytes > 0 ? maxVideoBytes : DEFAULT_MAX_VIDEO_BYTES;
    if (!file.size || file.size > limit) throw new Error(`MP4 视频须小于或等于 ${formatVideoSizeLimit(limit)}`);
    return { id, kind: 'video', name: name || '视频.mp4', mime, file };
  }
  if (!imageTypes.includes(mime)) throw new Error('仅支持 PNG、JPEG 图片与 MP4 视频');
  if (!file.size || file.size > MiB) throw new Error('图片须小于或等于 1 MiB');
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'none' }); }
  catch { throw new Error('无法解码图片'); }
  const { width, height } = bitmap;
  bitmap.close();
  if (width > 1920 || height > 1920) throw new Error('图片宽高均须小于或等于 1920px');
  // The storage API uses the encoded JPEG dimensions, before EXIF orientation.
  return { id, kind: 'image', name: name || (mime === 'image/png' ? '图片.png' : '图片.jpg'),
    mime, width, height, dataUrl: await readImage(file) };
}

export function useReplyDrafts(/** @type {any} */ items, /** @type {any} */ { maxVideoBytes } = {}) {
  const queue = useRef(Promise.resolve());
  const [drafts, setDrafts] = useState(() => /** @type {Map<any, any>} */ (new Map()));
  const currentItems = useRef(items);
  currentItems.current = items;
  const maxVideoBytesRef = useRef(maxVideoBytes);
  maxVideoBytesRef.current = maxVideoBytes;

  function change(/** @type {any} */ id, /** @type {any} */ update) {
    setDrafts(previous => {
      if (!currentItems.current.some((/** @type {any} */ item) => item.id === id)) return previous;
      const next = new Map(previous);
      next.set(id, update(previous.get(id) ?? empty));
      return next;
    });
  }

  function reset(/** @type {any} */ id) {
    setDrafts(previous => {
      if (!previous.has(id)) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  useEffect(() => {
    setDrafts(previous => {
      if ([...previous.keys()].every(id => items.some((/** @type {any} */ item) => item.id === id))) return previous;
      return new Map([...previous].filter((/** @type {any} */ [id]) => items.some((/** @type {any} */ item) => item.id === id)));
    });
  }, [items]);

  function enqueue(/** @type {any} */ id, /** @type {any} */ files) {
    if (!files.length) return;
    change(id, (/** @type {any} */ draft) => ({ ...draft, waiting: draft.waiting + 1, error: '' }));
    queue.current = queue.current.then(async () => {
      // Decode sequentially and let the state update enforce the limit across
      // file picker and paste events, including events queued in one frame.
      const prepared = /** @type {any[]} */ ([]);
      let error = files.length > 4 ? '每条回复最多添加 4 个附件' : '';
      for (const file of files.slice(0, 4)) {
        try { prepared.push(await prepareAttachment(file, { maxVideoBytes: maxVideoBytesRef.current })); }
        catch (failure) { error = /** @type {any} */ (failure).message; }
      }
      change(id, (/** @type {any} */ draft) => {
        const combined = [...draft.attachments, ...prepared];
        return { ...draft, waiting: draft.waiting - 1, attachments: combined.slice(0, 4),
          error: combined.length > 4 ? '每条回复最多添加 4 个附件' : error || draft.error };
      });
    });
  }

  return {
    get: (/** @type {any} */ id) => drafts.get(id) ?? empty,
    text: (/** @type {any} */ id, /** @type {any} */ text) => change(id, (/** @type {any} */ draft) => ({ ...draft, text })),
    enqueue,
    remove: (/** @type {any} */ id, /** @type {any} */ attachmentId) => change(id, (/** @type {any} */ draft) => ({
      ...draft, error: '', attachments: draft.attachments.filter((/** @type {any} */ item) => item.id !== attachmentId),
    })),
    reset,
  };
}

export async function submitAttachments(/** @type {any} */ attachments, /** @type {any} */ { fetchImpl = fetch, doc } = {}) {
  const result = [];
  for (const { file, ...meta } of attachments) {
    if (file) {
      const response = await fetchImpl(mediaURL(meta.id), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': videoType }, doc),
        body: file,
      });
      if (!response.ok) throw new Error((await response.text()) || '视频上传失败');
    }
    result.push(meta);
  }
  return result;
}

export function AttachmentChips(/** @type {any} */ { attachments, onPreview, onRemove, disabled }) {
  if (!attachments.length) return null;
  return <div className="annotation-images" aria-label={onRemove ? '待发送附件' : '回复附件'}>
    {attachments.map((/** @type {any} */ attachment) => {
      const isThumb = attachment.kind === 'image' && Boolean(attachment.dataUrl);
      if (isThumb) {
        return <span key={attachment.id} className={onRemove ? 'annotation-image-draft annotation-image-thumb-wrap' : 'annotation-image-thumb-wrap'}>
          <button type="button" className="annotation-attachment annotation-attachment-thumb"
            onClick={() => onPreview(attachment)} title={attachment.name} aria-label={attachment.name}>
            <img src={attachment.dataUrl} alt={attachment.name} />
          </button>
          {onRemove && <IconButton size="sm" variant="secondary" className="annotation-attachment-remove"
            label={'移除附件 ' + attachment.name} icon={<Glyph name="X" size={12} />}
            isDisabled={disabled} onClick={() => onRemove(attachment.id)} />}
        </span>;
      }
      return <span key={attachment.id} className={onRemove ? 'annotation-image-draft' : undefined}>
        <Button size="sm" variant="secondary" className="annotation-attachment" onClick={() => onPreview(attachment)}
          title={attachment.name} icon={<Glyph name={attachment.kind === 'video' ? 'Film' : 'ImagePlus'} />}>
          <span className="annotation-attachment-name">{attachment.name}</span>
        </Button>
        {onRemove && <IconButton size="sm" variant="ghost" label={'移除附件 ' + attachment.name}
          icon={<Glyph name="X" />} isDisabled={disabled} onClick={() => onRemove(attachment.id)} />}
      </span>;
    })}
  </div>;
}

export function AttachmentDialog(/** @type {any} */ { attachment, onClose }) {
  const [blob, setBlob] = useState(/** @type {any} */ (null));
  const file = attachment?.file;
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setBlob({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  const video = attachment?.kind === 'video';
  const url = file ? (blob?.file === file ? blob.url : undefined)
    : video ? mediaURL(attachment.id) : attachment?.dataUrl;
  const change = (/** @type {any} */ open) => { if (!open) onClose(); };
  const title = attachment?.name || '查看附件';
  return <Dialog isOpen={Boolean(attachment)} onOpenChange={change} aria-label={title} width="min(45rem, 90vw)" padding={0}>
    <PanelShell header={<PanelHeader title={title} onClose={onClose} />}>
      {url && (video ? <video className="annotation-attachment-preview" src={url} controls preload="metadata" />
        : <img className="annotation-attachment-preview" src={url} alt={attachment.name} />)}
    </PanelShell>
  </Dialog>;
}
