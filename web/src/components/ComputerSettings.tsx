import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { setComputers, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import { ConnectDownload } from './ConnectDownload';
import { desktopMode } from '../lib/desktop';
export function ComputerSettings() {
  const computers = useStore((state) => state.computers);
  const [busy, setBusy] = useState('');
  useEffect(() => { api.get<{ computers: typeof computers }>('/api/computers').then((result) => setComputers(result.computers)).catch(() => {}); }, []);
  return <section className="settings-section" aria-labelledby="settings-computers">
    <h3 id="settings-computers">Мои компьютеры</h3>
    <p className="settings-description">Подключите свой Mac, чтобы работать с локальным кодом и MCP из чата.</p>
    {!desktopMode().desktop && <ConnectDownload />}
    {computers.map((computer) => <div className="computer-settings-row card" key={computer.id}>
      <div><strong>{computer.name}</strong><span className="field-hint">{computer.disabled ? 'Доступ отключён' : computer.online ? 'Подключён' : 'Не в сети'} · {computer.roots.length} папок · {computer.mcps.filter((mcp) => mcp.enabled).length} MCP</span></div>
      <button className="btn btn-small" disabled={busy === computer.id} onClick={async () => {
        setBusy(computer.id);
        try { const result = await api.post<{ computers: typeof computers }>('/api/computers/' + computer.id + '/enabled', { enabled: computer.disabled }); setComputers(result.computers); }
        catch (error) { toast((error as Error).message, 'error'); }
        finally { setBusy(''); }
      }}>{computer.disabled ? 'Разрешить подключение' : 'Отключить доступ'}</button>
    </div>)}
  </section>;
}
