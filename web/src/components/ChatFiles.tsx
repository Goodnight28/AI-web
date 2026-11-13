import type { ChatFile } from '../lib/types';
import { IconDownload, IconFile } from './icons';

export function ChatFiles({ files, sessionId }: {
  files?: (ChatFile | { name: string })[];
  sessionId: string;
}) {
  if (!files?.length) return null;
  return (
    <div className="chat-files">
      {files.map((file, i) => {
        const label = <><IconFile /><span className="ellipsis">{file.name}</span></>;
        return 'batch' in file ? (
          <a key={i} className="attachment-file" title={file.name} aria-label={`Скачать «${file.name}»`}
            href={`/api/sessions/${sessionId}/file/${file.batch}/${file.slot}?name=${encodeURIComponent(file.name)}`} download>
            {label}<IconDownload size={14} />
          </a>
        ) : <span key={i} className="attachment-file" title={file.name}>{label}</span>;
      })}
    </div>
  );
}
