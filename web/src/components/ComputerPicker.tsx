import { useEffect } from 'react';
import { api } from '../lib/api';
import { setComputers, useStore } from '../lib/store';
import { navigate } from '../lib/router';
export interface ComputerChoice { computerId: string; rootId: string; cwd: string; mcpIds: string[] }
export function ComputerPicker({ value, onChange }: { value?: ComputerChoice; onChange: (value?: ComputerChoice) => void }) {
  const computers = useStore((state) => state.computers);
  const selected = computers.find((item) => item.id === value?.computerId);
  useEffect(() => { api.get<{ computers: typeof computers }>('/api/computers').then((result) => setComputers(result.computers)).catch(() => {}); }, []);
  return <section className="computer-picker field">
    <label htmlFor="chat-computer">Компьютер</label>
    <select id="chat-computer" value={value?.computerId ?? ''} onChange={(event) => {
      const computer = computers.find((item) => item.id === event.target.value);
      const root = computer?.roots[0];
      onChange(computer && root ? { computerId: computer.id, rootId: root.id, cwd: root.path, mcpIds: computer.mcps.filter((item) => item.enabled && !item.error).map((item) => item.id) } : undefined);
    }}>
      <option value="">Сервер AI-web</option>
      {computers.map((computer) => <option key={computer.id} value={computer.id} disabled={computer.disabled || !computer.online || !computer.roots.length}>{computer.name}{computer.online ? '' : ' · отключён'}{computer.roots.length ? '' : ' · выберите папку в приложении'}</option>)}
    </select>
    {!computers.length && <span className="field-hint">Добавьте Mac через AI-web Connect. <button className="link-btn" onClick={() => navigate('/settings')}>Подключение компьютеров</button></span>}
    {selected && value && <>
      <label htmlFor="chat-computer-root">Папка проекта</label>
      <select id="chat-computer-root" value={value.rootId} onChange={(event) => { const root = selected.roots.find((item) => item.id === event.target.value); if (root) onChange({ ...value, rootId: root.id, cwd: root.path }); }}>
        {selected.roots.map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}
      </select>
      <span className="field-hint" role="status">{selected.online ? 'Файлы и MCP доступны на ' + selected.name : 'Компьютер отключён. Откройте AI-web Connect.'}{selected.commands ? ' Команды разрешены.' : ' Запуск команд отключён в приложении на Mac.'}</span>
      {selected.mcps.filter((mcp) => mcp.enabled).map((mcp) => <label className="computer-mcp-choice" key={mcp.id}>
        <input type="checkbox" disabled={Boolean(mcp.error)} checked={value.mcpIds.includes(mcp.id)} onChange={(event) => onChange({ ...value, mcpIds: event.target.checked ? [...value.mcpIds, mcp.id] : value.mcpIds.filter((id) => id !== mcp.id) })} />
        <span>{mcp.name}<small>{mcp.error || mcp.tools.length + ' инструментов'}</small></span>
      </label>)}
    </>}
  </section>;
}
