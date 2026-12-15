import { useEffect } from 'react';
import { fmtDateTime } from '../lib/format';
import { handleMarkdownClick, renderMarkdown } from '../lib/markdown';
import type { ReleaseNoteEntry } from '../lib/types';

export function WhatsNewModal({
  title,
  subtitle,
  releases,
  onClose,
}: {
  title: string;
  subtitle?: string;
  releases: ReleaseNoteEntry[];
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-labelledby="whats-new-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal whats-new-modal">
        <div className="whats-new-head">
          <div>
            <h3 id="whats-new-title" className="modal-title">{title}</h3>
            {subtitle && <p className="modal-text">{subtitle}</p>}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Закрыть"
          >
            ✕
          </button>
        </div>

        <div className="whats-new-list">
          {releases.map((rel) => {
            const publishedMs = rel.publishedAt ? Date.parse(rel.publishedAt) : NaN;
            return (
              <article key={rel.version} className="whats-new-entry">
                <div className="whats-new-entry-meta">
                  <span className="badge ok">v{rel.version}</span>
                  {!Number.isNaN(publishedMs) && (
                    <span className="muted small">{fmtDateTime(publishedMs)}</span>
                  )}
                  {rel.commit && <span className="muted small mono">{rel.commit}</span>}
                </div>
                <div
                  className="md whats-new-md"
                  onClick={handleMarkdownClick}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(rel.notes) }}
                />
              </article>
            );
          })}
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Понятно
          </button>
        </div>
      </div>
    </div>
  );
}
