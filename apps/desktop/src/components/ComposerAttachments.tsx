import { Paperclip, X } from 'lucide-react';
import prettyBytes from 'pretty-bytes';

import { nameOfAttachment } from '../utils/compose-attachments';

import { IconButton } from './Tooltip';
import type { AttachmentFile } from './useCompose';

/** The files of a message being written. Many of them scroll, so they never take the room to write. */
export function ComposerAttachments({ files, notice, onRemove }: {
  files: AttachmentFile[];
  /** What happened to a picture that was pasted into the text. */
  notice?: string | null;
  onRemove: (index: number) => void;
}) {
  if (files.length === 0 && !notice) return null;
  return (
    <div className="flex-shrink-0 flex flex-wrap gap-2 px-3 py-2 border-t border-border max-h-24 overflow-y-auto" data-compose-files>
      {notice && <p role="status" className="w-full text-xs text-muted-foreground">{notice}</p>}
      {files.map((file, i) => {
        const name = nameOfAttachment(file);
        return (
          <div key={i} className="flex items-center gap-1 px-2 py-1 bg-muted rounded text-xs">
            <Paperclip className="h-3 w-3" />
            <span className="max-w-[180px] truncate">{name}</span>
            <span className="text-muted-foreground">({prettyBytes(file.size)})</span>
            <IconButton tooltip={`Remove ${name}`} icon={<X className="h-3 w-3" />} size="sm" onClick={() => onRemove(i)} />
          </div>
        );
      })}
    </div>
  );
}
