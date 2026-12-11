import { useEffect, useRef, useState } from 'react';
import type RFB from '@novnc/novnc';
import { api } from './api';
import { bindBrowserCommandKey, bindBrowserPaste, bindLoginKeyboard } from './browserKeyboard';
import { toast } from './toast';

export function useRemoteBrowser(endpoint?: string, viewOnly = false, localPaste = false, onConnectionLost?: (message: string) => void) {
  const screen = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const [connectedEndpoint, setConnectedEndpoint] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setConnectedEndpoint(undefined);
    setError('');
    if (!endpoint || !screen.current) return;
    const host = screen.current;
    let active = true;
    let client: RFB | undefined;
    let releaseCommandKey: (() => void) | undefined;
    let releasePaste: (() => void) | undefined;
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
        client.qualityLevel = endpoint.startsWith('/api/login-browser/') ? 9 : 7;
        client.compressionLevel = 2;
        client.addEventListener('connect', () => {
          if (!active) return;
          const mac = /Mac|iPhone|iPad/.test(navigator.platform);
          if (!viewOnly && endpoint.startsWith('/api/login-browser/')) {
            releasePaste = bindLoginKeyboard(host, mac, key => client?.sendKey(key),
              () => toast('Для входа вставьте одну строку до 4096 символов без табуляции.', 'error'));
          } else if (!viewOnly && localPaste) {
            releasePaste = bindBrowserPaste(host, mac, (text) => api.post(endpoint + '/paste', { text }), () => {
              client?.sendKey(0xffe3, 'ControlLeft', true);
              client?.sendKey(0x76, 'KeyV');
              client?.sendKey(0xffe3, 'ControlLeft', false);
            }, () => toast('Не удалось вставить текст в Chromium.', 'error'));
          }
          if (!viewOnly && mac) {
            releaseCommandKey = bindBrowserCommandKey(host, (down) => client?.sendKey(0xffe3, 'ControlLeft', down));
          }
          setConnectedEndpoint(endpoint);
          setError('');
        });
        client.addEventListener('disconnect', () => {
          if (!active) return;
          releasePaste?.();
          setConnectedEndpoint(undefined);
          if (onConnectionLost) onConnectionLost('Соединение для управления прервано.');
          else {
            setError('Восстанавливаем соединение с браузером…');
            reconnect = setTimeout(() => setAttempt((a) => a + 1), 1500);
          }
        });
        client.addEventListener('securityfailure', () => { if (active) (onConnectionLost ?? setError)('Не удалось подключиться к браузеру.'); });
      } catch (e) { if (active) (onConnectionLost ?? setError)((e as Error).message); }
    };
    void connect();
    return () => {
      active = false;
      clearTimeout(reconnect);
      releasePaste?.();
      releaseCommandKey?.();
      client?.disconnect();
      if (rfb.current === client) rfb.current = null;
    };
  }, [endpoint, attempt, viewOnly, localPaste, onConnectionLost]);

  return { screen, rfb, connected: !!endpoint && connectedEndpoint === endpoint, error, retry: () => setAttempt((a) => a + 1) };
}
