import { useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';
import { api } from './api';
import { bindBrowserCommandKey } from './browserKeyboard';

export function useRemoteBrowser(endpoint?: string, viewOnly = false) {
  const screen = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setConnected(false);
    setError('');
    if (!endpoint || !screen.current) return;
    const host = screen.current;
    let active = true;
    let client: RFB | undefined;
    let releaseCommandKey: (() => void) | undefined;
    let reconnect: ReturnType<typeof setTimeout>;
    const connect = async () => {
      try {
        const [{ default: Remote }, credentials] = await Promise.all([
          import('@novnc/novnc'),
          api.get<{ password: string }>(endpoint + '/connection'),
        ]);
        if (!active) return;
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        client = new Remote(host, `${proto}//${location.host}${endpoint}/ws`, { credentials });
        rfb.current = client;
        client.scaleViewport = true;
        client.viewOnly = viewOnly;
        client.resizeSession = false;
        client.clipViewport = false;
        client.background = '#f7f6f3';
        client.qualityLevel = 7;
        client.compressionLevel = 2;
        if (!viewOnly && /Mac|iPhone|iPad/.test(navigator.platform)) {
          releaseCommandKey = bindBrowserCommandKey(host, (down) => client?.sendKey(0xffe3, 'ControlLeft', down));
        }
        client.addEventListener('connect', () => { if (active) { setConnected(true); setError(''); } });
        client.addEventListener('disconnect', () => {
          if (!active) return;
          setConnected(false);
          setError('Восстанавливаем соединение с браузером…');
          reconnect = setTimeout(() => setAttempt((a) => a + 1), 1500);
        });
        client.addEventListener('securityfailure', () => { if (active) setError('Не удалось подключиться к браузеру.'); });
      } catch (e) { if (active) setError((e as Error).message); }
    };
    void connect();
    return () => {
      active = false;
      clearTimeout(reconnect);
      releaseCommandKey?.();
      client?.disconnect();
      if (rfb.current === client) rfb.current = null;
    };
  }, [endpoint, attempt, viewOnly]);

  return { screen, rfb, connected, error, retry: () => setAttempt((a) => a + 1) };
}
