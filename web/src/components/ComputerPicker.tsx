import { useEffect, useId, useRef, useState } from 'react';
import { mcpIds, type ComputerInfo } from '../../../server/src/computer/protocol';
import { api } from '../lib/api';
import { setComputers, useStore } from '../lib/store';
import { navigate } from '../lib/router';
import { withMacAccess, withoutComputer, type ComputerSelection, type ComputerTarget } from '../lib/computers';
import './ComputerPicker.css';

export type ComputerChoice = ComputerSelection;

function workspaceUnavailable(computer: ComputerInfo, vps: boolean): string {
  if (!vps) return computer.roots.length ? '' : 'нет доступных папок';
  if (computer.hybridWorkspace && computer.roots.length) return '';
  if (!computer.rootlessMcp && !computer.roots.length) return 'обновите Connect для доступа без папки';
  if (computer.mcps.some((mcp) => mcp.enabled && !mcp.error)) return '';
  return computer.hybridWorkspace ? 'разрешите папку или MCP в Connect' : 'для доступа к файлам обновите Connect';
}

function ComputerFolder({ computer, selected, available, vps, replace }: {
  computer: ComputerInfo; selected: ComputerTarget; available: boolean; vps: boolean; replace: (target: ComputerTarget) => void;
}) {
  const id = useId();
  const accessId = id + '-access';
  const canShare = computer.hybridWorkspace && computer.roots.length > 0;
  const root = computer.roots.find((item) => item.id === selected.rootId);
  const prefix = root ? root.path.replace(/\/$/, '') + '/' : '';
  return <>
    {vps && (canShare || selected.access) && <>
      <label htmlFor={accessId}>Доступ к файлам на {computer.name}</label>
      <select id={accessId} value={selected.access ?? ''} disabled={!available && !selected.access}
        onChange={(event) => replace(withMacAccess(selected, computer, (event.target.value || undefined) as ComputerTarget['access']))}>
        <option value="">Без доступа к папке</option>
        <option value="read" disabled={!canShare || !available}>Только чтение</option>
        <option value="write" disabled={!canShare || !available}>Чтение и запись</option>
        {(computer.commands || selected.access === 'commands') &&
          <option value="commands" disabled={!canShare || !available || !computer.commands}>Чтение, запись и команды</option>}
      </select>
      {selected.access === 'read' && <p className="computer-picker-hint">Агент сможет читать файлы в папке и копировать их на VPS.</p>}
      {selected.access === 'write' && <p className="computer-picker-hint">Агент сможет менять файлы в папке и копировать их в обе стороны.</p>}
      {selected.access === 'commands' && <p className="computer-picker-hint computer-warning">Команды на Mac выполняются с правами вашего пользователя и могут затрагивать файлы за пределами выбранной папки.</p>}
      {!computer.commands && <p className="computer-picker-hint">Команды отключены в Connect.</p>}
    </>}
    {vps && !canShare && <p className="computer-picker-hint">{computer.hybridWorkspace ? 'Для доступа к файлам разрешите папку в Connect.' : 'Для доступа к файлам обновите Connect на этом Mac.'}</p>}
    {(!vps || selected.access) && <><label htmlFor={id + '-root'}>Папка на этом Mac</label>
    <select id={id + '-root'} disabled={!available || (vps && !canShare)} value={selected.rootId} onChange={(event) => { const root = computer.roots.find((root) => root.id === event.target.value); if (root) replace({ ...selected, rootId: root.id, cwd: root.path }); }}>
      {!root && <option value={selected.rootId}>{selected.cwd} · недоступна</option>}
      {computer.roots.map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}
    </select>
    {vps && root && <>
      <label htmlFor={accessId + '-cwd'}>Подпапка внутри неё (необязательно)</label>
      <input id={accessId + '-cwd'} disabled={!available || !canShare} placeholder="Например, projects/site" spellCheck={false} autoCapitalize="none" autoCorrect="off"
        value={selected.cwd === root.path ? '' : selected.cwd.slice(prefix.length)}
        onChange={(event) => {
          const path = event.target.value.replace(/^\/+/, '');
          replace({ ...selected, cwd: path ? prefix + path : root.path });
        }} />
    </>}
    {!vps && <span className="computer-picker-hint">{computer.commands ? 'Запуск команд разрешён' : 'Команды отключены в Connect'}</span>}</>}
  </>;
}

export function ComputerPicker({ value, onChange, allowServer = true, vpsOnly = false }: {
  value?: ComputerChoice; onChange: (value?: ComputerChoice) => void; allowServer?: boolean; vpsOnly?: boolean;
}) {
  const computers = useStore((state) => state.computers);
  const id = useId();
  const [preferVps, setPreferVps] = useState(false);
  const vps = vpsOnly || (value ? value.workspace === 'vps' : preferVps);
  const lastRoot = useRef(new Map<string, string>());
  const compatible = (useVps: boolean) => value?.targets.every((target) => {
    const computer = computers.find((item) => item.id === target.computerId);
    return computer && !workspaceUnavailable(computer, useVps);
  }) ?? true;
  function chooseWorkspace(useVps: boolean) {
    if (useVps === vps) return;
    setPreferVps(useVps);
    if (!value) return;
    const targets = value.targets.map(({ access: _access, ...target }) => {
      if (useVps) {
        lastRoot.current.set(target.computerId, target.rootId);
        return { ...target, rootId: '', cwd: '' };
      }
      const { roots } = computers.find((item) => item.id === target.computerId)!;
      const root = roots.find((item) => item.id === (target.rootId || lastRoot.current.get(target.computerId))) ?? roots[0];
      return { ...target, rootId: root.id, cwd: root.path };
    });
    onChange({ ...value, targets, workspace: useVps ? 'vps' : undefined });
  }
  useEffect(() => { api.get<{ computers: typeof computers }>('/api/computers').then((result) => setComputers(result.computers ?? [])).catch(() => {}); }, []);
  const replace = (next: ComputerTarget) => {
    if (value) onChange({ ...value, targets: value.targets.map((target) => target.computerId === next.computerId ? next : target) });
  };
  return <section className="computer-picker field" aria-label="Компьютеры для чата">
    {allowServer && !vpsOnly && <div className="computer-picker-heading"><strong>Компьютеры для чата</strong>{value && <button type="button" className="link-btn" onClick={() => onChange(undefined)}>Только сервер AI-web</button>}</div>}
    {allowServer && !vpsOnly && computers.length > 0 && <div className="field engine-field">
      <span id={`${id}-workspace`}>Рабочая папка при подключении Mac</span>
      <div className="seg" role="group" aria-labelledby={`${id}-workspace`}>
        <button type="button" className={!vps ? 'on' : ''} aria-pressed={!vps} disabled={vps && !compatible(false)} onClick={() => chooseWorkspace(false)}>Папка на Mac</button>
        <button type="button" className={vps ? 'on' : ''} aria-pressed={vps} disabled={!vps && !compatible(true)} onClick={() => chooseWorkspace(true)}>Папка на VPS</button>
      </div>
    </div>}
    <p className="computer-picker-hint">{vps ? 'Рабочая папка и команды по умолчанию остаются на VPS. Выберите права и MCP отдельно для каждого Mac.' : value ? 'У каждого Mac свои папки и MCP. Можно выбрать несколько.' : 'Выберите Mac для локальных файлов и команд. Без выбора работа идёт на сервере AI-web.'}</p>
    {!computers.length && <span className="field-hint">Добавьте Mac через AI-web Connect. <button type="button" className="link-btn" onClick={() => navigate('/settings')}>Подключение компьютеров</button></span>}
    {computers.map((computer) => {
      const selected = value?.targets.find((target) => target.computerId === computer.id);
      const mcps = computer.mcps.filter((mcp) => mcp.enabled && !mcp.error);
      const reason = workspaceUnavailable(computer, vps);
      const available = !computer.disabled && computer.online && !reason;
      const canShare = computer.hybridWorkspace && computer.roots.length > 0;
      return <div className={`computer-choice${selected ? ' selected' : ''}`} key={computer.id}>
        <label className="computer-choice-toggle"><input type="checkbox" checked={Boolean(selected)} disabled={selected ? !allowServer && value?.targets.length === 1 : !available} onChange={(event) => {
          if (!event.target.checked && value) { onChange(withoutComputer(value, computer.id)); return; }
          const root = vps ? undefined : computer.roots[0];
          const target = { computerId: computer.id, rootId: root?.id ?? '', cwd: root?.path ?? '', mcpIds: vps && canShare ? [] : mcps.map((mcp) => mcp.id) };
          onChange(value ? { ...value, targets: [...value.targets, target] } : { workspace: vps ? 'vps' : undefined, targets: [target], primaryComputerId: computer.id, fileComputerId: computer.id });
        }} /><span><strong>{computer.name}</strong><small>{computer.disabled ? 'Доступ отключён' : computer.online ? 'Подключён' : 'Не в сети'}{reason && ' · ' + reason}</small></span></label>
        {selected && <div className="computer-choice-options">
          <ComputerFolder computer={computer} selected={selected} available={available} vps={vps} replace={replace} />
          {computer.mcps.some((mcp) => mcp.enabled) && <details className="computer-choice-mcps"><summary>MCP на {computer.name} · {computer.mcps.filter((mcp) => mcp.enabled && mcpIds(mcp).some((id) => selected.mcpIds.includes(id))).length}</summary>
            {computer.mcps.filter((mcp) => mcp.enabled).map((mcp) => <label className="computer-mcp-choice" key={mcp.id}><input type="checkbox" checked={mcpIds(mcp).some((id) => selected.mcpIds.includes(id))} disabled={!available || Boolean(mcp.error)} onChange={(event) => replace({ ...selected, mcpIds: event.target.checked ? [...selected.mcpIds, mcp.id] : selected.mcpIds.filter((id) => !mcpIds(mcp).includes(id)) })} /><span>{mcp.name}<small>{mcp.error || mcp.tools.length + ' инструментов'}</small></span></label>)}
          </details>}
          {vps && !allowServer && (selected.access || selected.mcpIds.length > 0) && <button type="button" className="link-btn computer-revoke"
            onClick={() => replace({ ...withMacAccess(selected, computer, undefined), mcpIds: [] })}>Отозвать весь доступ к этому Mac</button>}
          {vps && !selected.access && !selected.mcpIds.length && <span className="computer-picker-hint">У чата нет доступа к этому Mac.</span>}
        </div>}
      </div>;
    })}
    {value && !vps && value.targets.length > 1 && <div className="computer-defaults">
      <label htmlFor={`${id}-commands`}>Команды по умолчанию<select id={`${id}-commands`} value={value.primaryComputerId} onChange={(event) => onChange({ ...value, primaryComputerId: event.target.value })}>{value.targets.map((target) => <option key={target.computerId} value={target.computerId}>{computers.find((computer) => computer.id === target.computerId)?.name ?? target.computerId}</option>)}</select></label>
      <label htmlFor={`${id}-files`}>Файлы по умолчанию<select id={`${id}-files`} value={value.fileComputerId} onChange={(event) => onChange({ ...value, fileComputerId: event.target.value })}>{value.targets.map((target) => <option key={target.computerId} value={target.computerId}>{computers.find((computer) => computer.id === target.computerId)?.name ?? target.computerId}</option>)}</select></label>
      <p className="computer-picker-hint">В запросе можно явно назвать другой подключённый Mac.</p>
    </div>}
  </section>;
}
