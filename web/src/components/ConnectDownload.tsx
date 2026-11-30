import { useEffect, useState } from 'react';
import { IconDownload } from './icons';
import './ConnectDownload.css';

interface Release { version: string; minimumSystemVersion: string; size: number; notarized: boolean }

export function ConnectDownload() {
  const [release, setRelease] = useState<Release>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetch('/downloads/connect-mac-arm64.json', { signal: controller.signal, cache: 'no-cache' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Release unavailable');
        const value = await response.json() as Release;
        if (typeof value.version !== 'string' || typeof value.minimumSystemVersion !== 'string' || !(value.size > 0)) throw new Error('Invalid release');
        if (!controller.signal.aborted) setRelease(value);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);
  return <div className="connect-download card">
    <div className="connect-download-main">
      <span className="connect-download-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 3v4m8-4v4M6 7h12v3a6 6 0 0 1-12 0V7ZM12 16v5" /></svg></span>
      <div className="connect-download-copy"><h4>AI-web для Mac</h4><p>Чаты, файлы, команды и MCP в одном приложении.</p></div>
    </div>
    <div className="connect-download-action">
      {release ? <a className="btn btn-primary" href="/downloads/AI-web-Connect-mac-arm64.dmg" download><IconDownload size={18} /> Скачать для Mac</a>
        : failed ? <span role="status">Сборка пока недоступна. <button className="link-btn" onClick={() => setAttempt((value) => value + 1)}>Повторить</button></span>
          : <span className="muted" role="status">Проверяем доступную версию…</span>}
      <span className="connect-download-meta">Apple Silicon · M1 и новее{release && <> · macOS {release.minimumSystemVersion}+<br />Версия {release.version} · {Math.ceil(release.size / 1024 / 1024)} МБ</>}</span>
      {release && !release.notarized && <span className="connect-download-meta">Первый запуск может потребовать разрешения macOS.</span>}
    </div>
    <details className="connect-install">
      <summary>Как установить и подключить</summary>
      <ol>
        <li>При переходе со старого Connect сначала выберите «Выйти» в меню его значка.</li>
        <li>Откройте скачанный DMG и перетащите AI-web в Applications («Программы»).</li>
        <li>Запустите AI-web и войдите в свои чаты.</li>
        <li>В разделе «Этот Mac» выберите SSH-профиль сервера, добавьте папки проектов и разрешите нужные MCP. Mac появится в списке ниже.</li>
      </ol>
      {release && !release.notarized && <p className="connect-install-note">Эта сборка пока без нотарификации Apple. Если macOS заблокирует первый запуск: «Системные настройки → Конфиденциальность и безопасность → Всё равно открыть». <a href="https://support.apple.com/102445" target="_blank" rel="noreferrer">Инструкция Apple</a></p>}
      <p>Node.js, Electron и локальный Codex отдельно устанавливать не нужно.</p>
    </details>
  </div>;
}
