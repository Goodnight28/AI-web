import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api';
import { uuid } from './format';

interface BrowserStatus { available: boolean; reason?: string; active: boolean; control?: 'agent' | 'human' }
type Phase = 'watching' | 'taking' | 'controlling' | 'releasing' | 'releaseFailed';

function leaveLease(base: string) {
  // Keepalive works during navigation; the server also releases on WS close or lease timeout.
  void fetch(base + '/release', { method: 'POST', credentials: 'same-origin', headers: { 'x-cw': '1' }, keepalive: true }).catch(() => {});
}

export function useAgentBrowserControl(endpoint: string) {
  // A late release from a previous acquisition, even in this tab, must not affect its successor.
  const leaseBase = useRef('');
  const [status, setStatus] = useState<BrowserStatus>();
  const [phase, setPhase] = useState<Phase>('watching');
  const current = useRef<Phase>('watching');
  const [error, setError] = useState('');
  const [statusError, setStatusError] = useState('');
  const revision = useRef(0);
  const mounted = useRef(false);

  const transition = useCallback((next: Phase) => {
    revision.current++;
    current.current = next;
    if (mounted.current) setPhase(next);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      const started = revision.current;
      try {
        const next = await api.get<BrowserStatus>(endpoint, controller.signal);
        if (!controller.signal.aborted && revision.current === started) {
          setStatus(next);
          setStatusError('');
          if ((!next.active || next.control === 'agent') && (current.current === 'controlling' || current.current === 'releaseFailed')) {
            if (current.current === 'controlling') setError('Ручное управление завершено.');
            transition('watching');
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) setStatusError((e as Error).message);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 2000);
      }
    };
    void poll();
    const leave = () => {
      if (current.current === 'watching') return;
      transition('watching');
      leaveLease(leaseBase.current);
    };
    window.addEventListener('pagehide', leave);
    return () => {
      mounted.current = false;
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [endpoint, transition]);

  const release = useCallback(async (reason = '') => {
    if (current.current !== 'controlling' && current.current !== 'releaseFailed' && current.current !== 'taking') return;
    transition('releasing'); // Switch the client to the read-only socket immediately.
    const started = revision.current;
    setError(reason);
    try {
      await api.post(leaseBase.current + '/release');
      if (mounted.current && revision.current === started) {
        setStatus(s => s && { ...s, control: 'agent' });
        transition('watching');
      }
    } catch (e) {
      if (!mounted.current || revision.current !== started) return;
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) transition('watching');
      else {
        setError(`Не удалось подтвердить возврат управления. ${(e as Error).message}`);
        transition('releaseFailed');
      }
    }
  }, [transition]);

  const take = async () => {
    if (current.current !== 'watching' || !status?.active || status.control !== 'agent') return;
    const base = leaseBase.current = `${endpoint}/control/${uuid()}`;
    transition('taking');
    const started = revision.current;
    setError('');
    try {
      await api.post(base + '/take');
      if (!mounted.current || revision.current !== started) { leaveLease(base); return; }
      setStatus(s => s && { ...s, control: 'human' });
      transition('controlling');
    } catch (e) {
      if (!mounted.current || revision.current !== started) return;
      if (e instanceof ApiError) {
        setError(e.message);
        transition('watching');
      } else {
        // The server might have accepted a request whose response was lost.
        await release('Не удалось подключиться для управления.');
      }
    }
  };
  return { status, phase, error: error || statusError, take, release, base: leaseBase.current };
}
