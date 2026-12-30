// @ts-check
import React, { useEffect, useState } from 'react';
import { Glyph } from '../ui/icons';
import { PanelHeader, PanelShell } from '../ui';
import { Button, Dialog, IconButton } from '../ui/controls';
import {
  DEFAULT_MAX_VIDEO_BYTES,
  attachmentAccept,
  attachmentsOf,
  audioAttachmentsOf,
  audioMediaUrl,
  formatVideoSizeLimit,
  mediaURL,
  prepareAttachment,
  submitAttachments,
  useReplyDrafts,
} from './review-attachments-model.mjs';

export {
  DEFAULT_MAX_VIDEO_BYTES,
  attachmentAccept,
  attachmentsOf,
  audioAttachmentsOf,
  audioMediaUrl,
  formatVideoSizeLimit,
  prepareAttachment,
  submitAttachments,
  useReplyDrafts,
};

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
