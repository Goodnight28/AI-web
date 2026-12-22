import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { lineDiff } from '../lib/diff';
import { openFile } from '../lib/files';
import { useStore } from '../lib/store';
import { computerSelection } from '../lib/computers';
import { highlight, renderMarkdown, handleMarkdownClick } from '../lib/markdown';
import type { ClientBlock, ToolResult } from '../lib/types';
import { IconBot, IconCheck, IconChevron, IconCopy, IconEdit, IconFile, IconGlobe, IconList, IconSearch, IconTerminal, IconTool, IconAlert } from './icons';

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

function firstLine(s: string, max = 140) {
  const l = s.split('\n')[0];
  return l.length > max ? l.slice(0, max) + '…' : l;
}

export function relPath(p: string, cwd?: string | null) {
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  return p;
}

function langFromPath(p: string) {
  const ext = p.split('.').pop()?.toLowerCase() || '';
  return ext;
}

function computerAction(name: string, input: any) {
  const tool = /^mcp__computer__(.+)$/.exec(name)?.[1];
  if (tool === 'call_mac_tool' && typeof input?.toolName === 'string') {
    return { computerTool: input.toolName as string, i: { ...input.arguments, computerId: input.computerId } };
  }
  return { computerTool: tool, i: input || {} };
}

export function toolSummary(name: string, input: any, cwd?: string | null): { icon: React.ReactNode; label: string; detail: string } {
  const { computerTool, i } = computerAction(name, input);
  if (computerTool) {
    if (computerTool === 'transfer_file') {
      const toMac = i.direction === 'to_mac';
      const paths = toMac ? [i.vpsPath, i.macPath] : [i.macPath, i.vpsPath];
      return {
        icon: <IconCopy size={14} />,
        label: toMac ? 'VPS → Mac' : i.direction === 'to_vps' ? 'Mac → VPS' : 'Передача файла',
        detail: firstLine(paths.filter(Boolean).map(str).join(' → ')),
      };
    }
    const titles: Record<string, string> = { list_computers: 'Компьютеры чата', list_mcp_tools: 'MCP на Mac', call_mcp: 'Вызов MCP · Mac', read_file: 'Чтение файла · Mac', write_file: 'Запись файла · Mac', edit_file: 'Правка файла · Mac', create_directory: 'Новая папка · Mac', list_directory: 'Файлы · Mac', search_files: 'Поиск · Mac', run_command: 'Команда · Mac', list_commands: 'Команды · Mac', read_command_output: 'Вывод команды · Mac', write_command_input: 'Ввод команды · Mac', stop_command: 'Остановка команды · Mac' };
    return { icon: computerTool.includes('command') ? <IconTerminal size={14} /> : <IconFile size={14} />, label: titles[computerTool] ?? `MCP · ${computerTool}`, detail: firstLine(str(i.command || i.query || (i.path ? relPath(str(i.path), cwd) : i.commandId))) };
  }
  switch (name) {
    case 'Bash':
      return { icon: <IconTerminal size={14} />, label: 'Bash', detail: firstLine(str(i.command)) };
    case 'Read':
      return { icon: <IconFile size={14} />, label: 'Read', detail: relPath(str(i.file_path), cwd) + (i.offset ? ` :${i.offset}` : '') };
    case 'Write':
      return { icon: <IconFile size={14} />, label: 'Write', detail: relPath(str(i.file_path), cwd) };
    case 'Edit':
    case 'MultiEdit':
      return { icon: <IconEdit size={14} />, label: name, detail: relPath(str(i.file_path), cwd) };
    case 'NotebookEdit':
      return { icon: <IconEdit size={14} />, label: name, detail: relPath(str(i.notebook_path), cwd) };
    case 'Grep':
      return { icon: <IconSearch size={14} />, label: 'Grep', detail: `${str(i.pattern)}${i.path ? '  in ' + relPath(str(i.path), cwd) : ''}` };
    case 'Glob':
      return { icon: <IconSearch size={14} />, label: 'Glob', detail: str(i.pattern) };
    case 'WebFetch':
      return { icon: <IconGlobe size={14} />, label: 'WebFetch', detail: str(i.url) };
    case 'WebSearch':
      return { icon: <IconGlobe size={14} />, label: 'WebSearch', detail: str(i.query) };
    case 'Task':
    case 'Agent':
      return { icon: <IconBot size={14} />, label: i.subagent_type ? `Агент · ${i.subagent_type}` : 'Агент', detail: str(i.description) };
    case 'TodoWrite':
      return { icon: <IconList size={14} />, label: 'Задачи', detail: `${(i.todos || []).filter((t: any) => t.status === 'completed').length}/${(i.todos || []).length}` };
    case 'TaskCreate':
    case 'TaskUpdate':
      return { icon: <IconList size={14} />, label: name, detail: str(i.subject || i.description || i.taskId) };
    case 'Skill':
      return { icon: <IconTool size={14} />, label: 'Skill', detail: str(i.skill || i.name) };
    case 'AskUserQuestion':
      return { icon: <IconTool size={14} />, label: 'Вопрос', detail: (i.questions || []).map((q: any) => q.question).join(' · ') };
    case 'ExitPlanMode':
      return { icon: <IconList size={14} />, label: 'План', detail: '' };
    default: {
      if (name.startsWith('mcp__')) {
        const [, server, tool] = name.split('__');
        return { icon: <IconTool size={14} />, label: `${server} · ${tool}`, detail: firstLine(Object.values(i).filter((v) => typeof v === 'string').join(' ') as string) };
      }
      const firstStr = Object.values(i).find((v) => typeof v === 'string') as string | undefined;
      return { icon: <IconTool size={14} />, label: name, detail: firstLine(firstStr || '') };
    }
  }
}

export function Diff({ oldText, newText }: { oldText: string; newText: string }) {
  const lines = lineDiff(oldText, newText);
  return (
    <pre className="diff">
      {lines.map((l, k) => (
        <div key={k} className={l.t === '+' ? 'add' : l.t === '-' ? 'del' : ''}>
          <span className="diff-sign">{l.t}</span>
          {l.s || ' '}
        </div>
      ))}
    </pre>
  );
}

function Code({ text, lang }: { text: string; lang?: string }) {
  return (
    <pre className="tool-pre">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: highlight(text, lang) }} />
    </pre>
  );
}

function Todos({ todos }: { todos: any[] }) {
  return (
    <ul className="todos">
      {todos.map((t, k) => (
        <li key={k} className={`todo ${t.status}`}>
          <span className="todo-box">{t.status === 'completed' ? <IconCheck size={11} /> : t.status === 'in_progress' ? '•' : ''}</span>
          <span>{t.status === 'in_progress' ? t.activeForm || t.content : t.content}</span>
        </li>
      ))}
    </ul>
  );
}

/** The file a tool touched, with a way to open it whole in the file manager. */
function FileLink({ path, cwd, line, find, note, computerId }: { path: string; cwd?: string | null; line?: number; find?: string; note?: string; computerId?: string }) {
  return (
    <div className="tool-file">
      <IconFile size={13} />
      <span className="tool-file-path ellipsis">{relPath(path, cwd)}{note}</span>
      {path.startsWith('/') && (
        <button className="link-btn" onClick={() => openFile(path, { line, find: find || undefined, computerId })}>
          Открыть файл →
        </button>
      )}
    </div>
  );
}

function InputDetails({ name, input, cwd, vps }: { name: string; input: any; cwd?: string | null; vps: boolean }) {
  const { computerTool, i } = computerAction(name, input);
  if (computerTool) {
    if (computerTool === 'transfer_file') return <pre className="tool-pre">{'Mac · ' + str(i.macPath) + '\nVPS · ' + str(i.vpsPath)}</pre>;
    if (computerTool === 'run_command') return <Code text={str(i.command)} lang="bash" />;
    if (['read_file', 'write_file', 'edit_file'].includes(computerTool)) {
      const file = str(i.path);
      const absolute = file.startsWith('/') ? file : cwd ? cwd + '/' + file : file;
      return <>
        {vps && !i.computerId ? <span className="tool-file-path">{file}</span> : <FileLink path={absolute} cwd={cwd} computerId={i.computerId} />}
        {computerTool === 'write_file' && <Code text={str(i.content)} lang={langFromPath(file)} />}
        {computerTool === 'edit_file' && <Diff oldText={str(i.oldText)} newText={str(i.newText)} />}
      </>;
    }
  }
  switch (name) {
    case 'Bash':
      return (
        <>
          {i.description && <div className="tool-desc">{i.description}</div>}
          {str(i.command) ? <Code text={str(i.command)} lang="bash" /> : !i.description && <div className="tool-desc muted">Подготовка команды…</div>}
        </>
      );
    case 'Edit':
      return (
        <>
          <FileLink path={str(i.file_path)} cwd={cwd} find={str(i.new_string)} />
          <Diff oldText={str(i.old_string)} newText={str(i.new_string)} />
        </>
      );
    case 'MultiEdit':
      return (
        <>
          <FileLink path={str(i.file_path)} cwd={cwd} find={str(i.edits?.[0]?.new_string)} />
          {(i.edits || []).map((e: any, k: number) => (
            <Diff key={k} oldText={str(e.old_string)} newText={str(e.new_string)} />
          ))}
        </>
      );
    case 'Write':
      return (
        <>
          <FileLink path={str(i.file_path)} cwd={cwd} />
          <Code text={str(i.content)} lang={langFromPath(str(i.file_path))} />
        </>
      );
    case 'NotebookEdit':
      return (
        <>
          <FileLink path={str(i.notebook_path)} cwd={cwd} />
          <Code text={JSON.stringify(input, null, 2)} lang="json" />
        </>
      );
    case 'TodoWrite':
      return <Todos todos={i.todos || []} />;
    case 'ExitPlanMode':
      return <div className="md plan" onClick={handleMarkdownClick} dangerouslySetInnerHTML={{ __html: renderMarkdown(str(i.plan)) }} />;
    case 'Task':
    case 'Agent':
      return <div className="tool-desc pre-wrap">{str(i.prompt)}</div>;
    case 'Read':
      return (
        <FileLink
          path={str(i.file_path)}
          cwd={cwd}
          line={Number(i.offset) || undefined}
          note={i.offset ? ` · строки ${i.offset}–${Number(i.offset) + Number(i.limit || 0)}` : ''}
        />
      );
    default:
      return <Code text={JSON.stringify(input, null, 2)} lang="json" />;
  }
}

function ResultView({ result, sessionId, toolUseId, name, apiBase }: { result: ToolResult; sessionId: string; toolUseId: string; name: string; apiBase?: string }) {
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const text = full ?? result.text;
  if (!text && !result.images) return <div className="tool-result-empty">(пусто)</div>;
  async function loadFull() {
    setLoading(true);
    try {
      const r = await api.get<ToolResult>(`${apiBase || `/api/sessions/${sessionId}`}/tool-result/${encodeURIComponent(toolUseId)}`);
      setFull(r.text);
    } finally {
      setLoading(false);
    }
  }
  const isMd = name === 'Task' || name === 'Agent' || name === 'WebFetch';
  return (
    <div className={`tool-result${result.isError ? ' error' : ''}`}>
      {isMd && !result.isError ? (
        <div className="md" onClick={handleMarkdownClick} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      ) : (
        <pre className="tool-pre result">{text}</pre>
      )}
      {result.images > 0 && <div className="tool-desc">+ изображений: {result.images}</div>}
      {result.truncated && full === null && (
        <button className="link-btn" onClick={loadFull} disabled={loading}>
          {loading ? 'Загружаю…' : `Показать полностью (${result.length.toLocaleString('ru-RU')} символов)`}
        </button>
      )}
    </div>
  );
}

function LiveOutput({ text, isError }: { text: string; isError?: boolean }) {
  const preRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <div className={`tool-result live${isError ? ' error' : ''}`}>
      <pre
        ref={preRef}
        className="tool-pre result live-output"
        onScroll={() => {
          const el = preRef.current;
          if (el) stickRef.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
        }}
      >
        {text}
      </pre>
    </div>
  );
}

export const ToolCard = memo(function ToolCard({
  block,
  result,
  sessionId,
  itemUuid,
  cwd,
  running,
  streaming,
  apiBase,
}: {
  block: ClientBlock;
  result?: ToolResult;
  sessionId: string;
  itemUuid: string;
  cwd?: string | null;
  running: boolean;
  streaming?: boolean;
  apiBase?: string;
}) {
  const name = block.name || 'tool';
  const hasLiveOutput = Boolean(!result && block.liveOutput);
  const userToggled = useRef(false);
  const [open, setOpen] = useState(Boolean(streaming && (name === 'Bash' || hasLiveOutput)));
  const [fullInput, setFullInput] = useState<any>(null);
  const input = fullInput ?? block.input;
  const computer = useStore((state) => state.sessions.get(sessionId)?.computer);
  const target = computer && typeof input?.computerId === 'string' ? computerSelection(computer).targets.find((target) => target.computerId === input.computerId) : undefined;
  const targetName = useStore((state) => target ? state.computers.find((computer) => computer.id === target.computerId)?.name : undefined);
  const vps = computer?.workspace === 'vps';
  const macTool = name.startsWith('mcp__computer__');
  const targetCwd = macTool && vps ? target?.cwd : target?.cwd ?? cwd;
  const location = macTool ? targetName : vps && ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Grep', 'Glob'].includes(name) ? 'VPS' : undefined;
  const { icon, label, detail } = toolSummary(name, input, targetCwd);
  const pending = !result && (block.status === 'in_progress' || block.status === 'pending' || (running && block.status !== 'completed' && block.status !== 'failed'));
  const isError = Boolean(result?.isError || (!result && block.status === 'failed'));
  const isDone = Boolean(result || block.status === 'completed' || block.status === 'failed');
  const isTodo = name === 'TodoWrite';

  useEffect(() => {
    if (!userToggled.current && streaming && hasLiveOutput) setOpen(true);
  }, [streaming, hasLiveOutput]);

  async function loadFullInput() {
    const item = await api.get<any>(`${apiBase || `/api/sessions/${sessionId}`}/entry/${encodeURIComponent(itemUuid)}`);
    const b = item.blocks?.find((x: ClientBlock) => x.id === block.id);
    if (b) setFullInput(b.input);
  }

  return (
    <div className={`tool${isError ? ' tool-error' : ''}${open ? ' open' : ''}${pending ? ' live' : ''}`}>
      <button
        className="tool-head"
        onClick={() => {
          userToggled.current = true;
          setOpen(!open);
        }}
        aria-expanded={open}
      >
        <IconChevron size={12} className="chev" />
        <span className="tool-icon">{icon}</span>
        <span className="tool-name">{label}</span>
        {location && <span className="tool-computer ellipsis" title={location}>{location}</span>}
        <span className="tool-detail ellipsis">{detail}</span>
        <span className="tool-status">
          {pending ? <span className="spinner" /> : isError ? <IconAlert size={13} /> : isDone ? <IconCheck size={13} /> : null}
        </span>
      </button>
      {isTodo && !open && <Todos todos={input?.todos || []} />}
      {open && (
        <div className="tool-body">
          <InputDetails name={name} input={input} cwd={targetCwd} vps={vps} />
          {block.truncated && !fullInput && (
            <button className="link-btn" onClick={loadFullInput}>Входные данные обрезаны — показать полностью</button>
          )}
          {result
            ? <ResultView result={result} sessionId={sessionId} toolUseId={block.id!} name={name} apiBase={apiBase} />
            : block.liveOutput ? <LiveOutput text={block.liveOutput} isError={block.status === 'failed'} /> : null}
        </div>
      )}
    </div>
  );
});
