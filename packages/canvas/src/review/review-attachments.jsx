import React, { useEffect, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { PanelHeader, PanelShell } from '../ui';
import { Button, Dialog, IconButton } from '../ui/controls';
import { projectUrl } from '../canvas/project-path.mjs';

const MiB = 1024 ** 2;
const imageTypes = ['image/png', 'image/jpeg'];
const videoType = 'video/mp4';
export const attachmentAccept = [...imageTypes, videoType].join(',');
const mediaURL = id => projectUrl('/api/annotations/media?id=' + encodeURIComponent(id));
export const attachmentsOf = item => Array.isArray(item?.['x-attachments'])
  ? item['x-attachments'].filter(entry => entry && (entry.kind === 'image' || entry.kind === 'video'))
  : [];
const empty = { text: '', attachments: [], waiting: 0, error: '' };

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.readAsDataURL(file);
  });
}

async function prepare(file) {
  const id = crypto.randomUUID();
  const mime = file.type;
  const name = file.name.replace(/[\p{Cc}]/gu, '').trim().slice(0, 120);
  if (mime === videoType) {
    if (!file.size || file.size > 25 * MiB) throw new Error('MP4 视频须小于或等于 25 MiB');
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

export function useReplyDrafts(items) {
  const queue = useRef(Promise.resolve());
  const [drafts, setDrafts] = useState(() => new Map());
  const currentItems = useRef(items);
  currentItems.current = items;

  function change(id, update) {
    setDrafts(previous => {
      if (!currentItems.current.some(item => item.id === id)) return previous;
      const next = new Map(previous);
      next.set(id, update(previous.get(id) ?? empty));
      return next;
    });
  }

  function reset(id) {
    setDrafts(previous => {
      if (!previous.has(id)) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  useEffect(() => {
    setDrafts(previous => {
      if ([...previous.keys()].every(id => items.some(item => item.id === id))) return previous;
      return new Map([...previous].filter(([id]) => items.some(item => item.id === id)));
    });
  }, [items]);

  function enqueue(id, files) {
    if (!files.length) return;
    change(id, draft => ({ ...draft, waiting: draft.waiting + 1, error: '' }));
    queue.current = queue.current.then(async () => {
      // Decode sequentially and let the state update enforce the limit across
      // file picker and paste events, including events queued in one frame.
      const prepared = [];
      let error = files.length > 4 ? '每条回复最多添加 4 个附件' : '';
      for (const file of files.slice(0, 4)) {
        try { prepared.push(await prepare(file)); }
        catch (failure) { error = failure.message; }
      }
      change(id, draft => {
        const combined = [...draft.attachments, ...prepared];
        return { ...draft, waiting: draft.waiting - 1, attachments: combined.slice(0, 4),
          error: combined.length > 4 ? '每条回复最多添加 4 个附件' : error || draft.error };
      });
    });
  }

  return {
    get: id => drafts.get(id) ?? empty,
    text: (id, text) => change(id, draft => ({ ...draft, text })),
    enqueue,
    remove: (id, attachmentId) => change(id, draft => ({
      ...draft, error: '', attachments: draft.attachments.filter(item => item.id !== attachmentId),
    })),
    reset,
  };
}

export async function submitAttachments(attachments) {
  const result = [];
  for (const { file, ...meta } of attachments) {
    if (file) {
      const response = await fetch(mediaURL(meta.id), {
        method: 'POST', headers: { 'Content-Type': videoType }, body: file,
      });
      if (!response.ok) throw new Error((await response.text()) || '视频上传失败');
    }
    result.push(meta);
  }
  return result;
}

export function AttachmentChips({ attachments, onPreview, onRemove, disabled }) {
  if (!attachments.length) return null;
  return <div className="annotation-images" aria-label={onRemove ? '待发送附件' : '回复附件'}>
    {attachments.map(attachment => <span key={attachment.id} className={onRemove ? "annotation-image-draft" : undefined}>
      <Button size="sm" variant="secondary" className="annotation-attachment" onClick={() => onPreview(attachment)}
        title={attachment.name} icon={<Glyph name={attachment.kind === 'video' ? 'Film' : 'ImagePlus'} />}>
        <span className="annotation-attachment-name">{attachment.name}</span>
      </Button>
      {onRemove && <IconButton size="sm" variant="ghost" label={'移除附件 ' + attachment.name}
        icon={<Glyph name="X" />} isDisabled={disabled} onClick={() => onRemove(attachment.id)} />}
    </span>)}
  </div>;
}

export function AttachmentDialog({ attachment, onClose }) {
  const [blob, setBlob] = useState(null);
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
  const change = open => { if (!open) onClose(); };
  const title = attachment?.name || '查看附件';
  return <Dialog isOpen={Boolean(attachment)} onOpenChange={change} aria-label={title} width="min(45rem, 90vw)" padding={0}>
    <PanelShell header={<PanelHeader title={title} onClose={onClose} />}>
      {url && (video ? <video className="annotation-attachment-preview" src={url} controls preload="metadata" />
        : <img className="annotation-attachment-preview" src={url} alt={attachment.name} />)}
    </PanelShell>
  </Dialog>;
}
