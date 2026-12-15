import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { fmtDateTime, relTime } from '../lib/format';
import { handleMarkdownClick, renderMarkdown } from '../lib/markdown';
import { setUpdates, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { ReleaseNoteEntry, UpdateStatus } from '../lib/types';
import { WhatsNewModal } from './WhatsNewModal';

function statusText(u: UpdateStatus): string {
  switch (u.phase) {
    case 'checking':
      return 'Проверяем обновления…';
    case 'current':
      return 'Установлена актуальная версия';
    case 'available':
      return `Доступна версия v${u.availableVersion}`;
    case 'downloading':
      return `Скачиваем v${u.availableVersion}${typeof u.progress === 'number' ? ` · ${u.progress}%` : '…'}`;
    case 'installing':
      return `Устанавливаем v${u.availableVersion}…`;
    case 'waiting_idle':
      return `v${u.availableVersion} готова · перезапустится после завершения активных ответов`;
    case 'restarting':
      return 'Перезапускаем сервер…';
    case 'error':
      return u.error || 'Не удалось проверить обновления';
    default:
      return u.checkedAt ? `Проверено ${relTime(u.checkedAt)}` : 'Автоматическая проверка включена';
  }
}

export function UpdateSettings() {
  const updates = useStore((s) => s.updates);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<ReleaseNoteEntry[] | null>(null);

  useEffect(() => {
    if (updates) return;
    api.get<UpdateStatus>('/api/updates').then(setUpdates).catch(() => {});
  }, [updates]);

  if (!updates) return null;

  const isWorking =
    busy ||
    updates.phase === 'checking' ||
    updates.phase === 'downloading' ||
    updates.phase === 'installing' ||
    updates.phase === 'restarting';

  async function toggleAutoUpdate(next: boolean) {
    setBusy(true);
    try {
      const updated = await api.post<UpdateStatus>('/api/updates/settings', { autoUpdate: next });
      setUpdates(updated);
      toast(next ? 'Автообновление сервера включено' : 'Автообновление сервера выключено', 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function checkNow() {
    setBusy(true);
    try {
      const updated = await api.post<UpdateStatus>('/api/updates/check', { autoApply: updates?.autoUpdate });
      setUpdates(updated);
      if (updated.phase === 'current') toast('Установлена актуальная версия', 'ok');
      else if (updated.phase === 'error') toast(updated.error || 'Ошибка проверки обновлений', 'error');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function installNow(immediate = false) {
    setBusy(true);
    try {
      const updated = await api.post<UpdateStatus>('/api/updates/install', { immediate });
      setUpdates(updated);
      if (updated.phase === 'error') toast(updated.error || 'Не удалось установить обновление', 'error');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-section" aria-labelledby="settings-updates">
      <h3 id="settings-updates">Обновления</h3>
      <p className="settings-description">Автоматическое обновление сервера AI-web и список изменений</p>
      <div className="card update-settings-card">
        <div className="update-settings-head">
          <div>
            <div className="update-version-row">
              <strong>AI-web v{updates.currentVersion}</strong>
              {updates.commit && <span className="muted small mono">{updates.commit}</span>}
              {updates.phase === 'available' && updates.availableVersion && (
                <span className="badge ok">Доступна v{updates.availableVersion}</span>
              )}
              {updates.phase === 'waiting_idle' && (
                <span className="badge">Ожидает конца ответа</span>
              )}
            </div>
            <div className={`small ${updates.phase === 'error' ? 'update-status-error' : 'muted'}`}>
              {statusText(updates)}
            </div>
          </div>

          <label className="update-toggle">
            <input
              type="checkbox"
              checked={updates.autoUpdate}
              disabled={busy}
              onChange={(e) => void toggleAutoUpdate(e.target.checked)}
            />
            <span>Автообновление</span>
          </label>
        </div>

        {!updates.managedInstall && (
          <p className="footnote update-git-note">
            Сервер запущен из Git-репозитория — автоматическая перезапись файлов отключена. Обновляйте через <code>git pull</code> или установите релизную сборку.
          </p>
        )}

        {updates.availableVersion && updates.availableNotes && (
          <div className="update-available-preview">
            <div className="small muted">Что нового в v{updates.availableVersion}:</div>
            <div
              className="md whats-new-md"
              onClick={handleMarkdownClick}
              dangerouslySetInnerHTML={{ __html: renderMarkdown(updates.availableNotes) }}
            />
          </div>
        )}

        <div className="update-settings-actions">
          <button
            type="button"
            className="btn btn-small"
            disabled={isWorking}
            onClick={() => void checkNow()}
          >
            {updates.phase === 'checking' ? 'Проверяем…' : 'Проверить обновления'}
          </button>

          {updates.phase === 'available' && updates.managedInstall && (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={isWorking}
              onClick={() => void installNow(false)}
            >
              Установить v{updates.availableVersion}
            </button>
          )}

          {updates.phase === 'waiting_idle' && (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={busy}
              onClick={() => void installNow(true)}
            >
              Перезапустить сейчас
            </button>
          )}

          {updates.history.length > 0 && (
            <button
              type="button"
              className="link-btn"
              onClick={() => setViewing(updates.history)}
            >
              Что нового ({updates.history.length})
            </button>
          )}
        </div>

        {updates.history.length > 0 && (
          <details className="release-history">
            <summary>История версий</summary>
            <ul className="release-history-list">
              {updates.history.slice(0, 8).map((entry) => {
                const publishedMs = entry.publishedAt ? Date.parse(entry.publishedAt) : NaN;
                return (
                  <li key={entry.version} className="release-history-item">
                    <div className="release-history-row">
                      <span className="badge">{`v${entry.version}`}</span>
                      <span className="release-history-summary">{entry.summary}</span>
                      {!Number.isNaN(publishedMs) && (
                        <span className="muted small">{fmtDateTime(publishedMs)}</span>
                      )}
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setViewing([entry])}
                      >
                        Подробнее
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </details>
        )}
      </div>

      {viewing && (
        <WhatsNewModal
          title={viewing.length === 1 ? `Что нового в v${viewing[0].version}` : 'История изменений AI-web'}
          releases={viewing}
          onClose={() => setViewing(null)}
        />
      )}
    </section>
  );
}
