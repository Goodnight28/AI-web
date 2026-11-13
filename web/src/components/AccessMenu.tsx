import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { duration, fmtTime } from '../lib/format';
import { setAccessToggles, toLocalTime, toServerTime, useStore } from '../lib/store';
import type { AccessToggle } from '../lib/types';
import { IconShield } from './icons';
import { Switch } from './Switch';

function meta(t: AccessToggle): string {
  const now = toServerTime(Date.now());
  if (!t.since || !t.until) return 'включён · скоро выключится';
  if (now >= t.until) return 'выключается…';
  const sec = Math.max(0, Math.floor((now - t.since) / 1000));
  return `включён ${duration(sec)} · до ${fmtTime(toLocalTime(t.until))}`;
}

/** Sidebar button with the site and Tailscale toggles (deploy/claude-web-access). */
export function AccessMenu() {
  const toggles = useStore((s) => s.access);
  const loaded = useStore((s) => s.bootstrap !== null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [, tick] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    // keep "включён N мин" current while the list is visible
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      clearInterval(timer);
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const disabled = !loaded || !toggles.length;
  const anyOn = toggles.some((t) => t.on);
  const anyError = toggles.some((t) => t.error);
  const tailscaleOn = toggles.some((t) => t.kind === 'tailscale' && t.on);

  const toggle = async (t: AccessToggle, on: boolean) => {
    setBusy(t.id);
    setErrors((e) => ({ ...e, [t.id]: '' }));
    try {
      const r = await api.post<{ toggles: AccessToggle[] }>(`/api/access/${t.id}`, { on });
      setAccessToggles(r.toggles);
    } catch (err) {
      // the server broadcasts the real state after a failure; keep the reason next to the switch
      setErrors((e) => ({ ...e, [t.id]: (err as Error).message }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="access-wrap" ref={ref}>
      <button
        className={`icon-btn access-btn${anyError ? ' err' : anyOn ? ' on' : ''}`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        aria-label="Доступ к сайтам"
        aria-expanded={open && !disabled}
        aria-busy={!loaded}
        title={anyError ? 'Не удалось выключить доступ — откройте список' : anyOn ? 'Доступ открыт' : 'Доступ к сайтам'}
      >
        <IconShield size={15} />
      </button>
      {open && !disabled && (
        <div className="access-menu" role="dialog" aria-label="Доступ к сайтам">
          <div className="access-head">Доступ снаружи</div>
          {toggles.map((t) => (
            <div className="access-row" key={t.id}>
              <div className="access-main">
                <div className="access-title">
                  {t.url ? (
                    <a href={t.url} target="_blank" rel="noreferrer">
                      {t.name}
                    </a>
                  ) : (
                    <span>{t.name}</span>
                  )}
                  {t.port && <span className="access-port">:{t.port}</span>}
                </div>
                {t.on && <div className="access-meta">{meta(t)}</div>}
                {t.on && tailscaleOn && t.tailscaleUrl && (
                  <a className="access-ts" href={t.tailscaleUrl} target="_blank" rel="noreferrer">
                    через Tailscale
                  </a>
                )}
                {(t.error || errors[t.id]) && <div className="access-err">{t.error || errors[t.id]}</div>}
              </div>
              <Switch
                on={t.on}
                disabled={busy === t.id}
                onChange={(on) => void toggle(t, on)}
                label={`${t.on ? 'Выключить' : 'Включить'} ${t.name}`}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
