import { useState } from 'react';
import { api } from '../lib/api';
import type { Engine, PendingRequest, PermissionMode } from '../lib/types';
import { ENGINE_NAMES } from '../lib/format';
import { Diff, relPath, toolSummary } from './ToolCard';
import { Markdown } from './MessageRow';
import { highlight } from '../lib/markdown';

interface Props {
  sessionId: string;
  req: PendingRequest;
  cwd?: string | null;
  engine?: Engine;
}

async function respond(sessionId: string, body: Record<string, unknown>) {
  await api.post(`/api/sessions/${sessionId}/permission`, body);
}

function Question({ q, value, onChange }: { q: any; value: string[]; onChange: (v: string[]) => void }) {
  const [other, setOther] = useState('');
  const multi = Boolean(q.multiSelect);
  const toggle = (label: string) => {
    if (multi) onChange(value.includes(label) ? value.filter((v) => v !== label) : [...value.filter((v) => v !== other), label]);
    else onChange([label]);
  };
  return (
    <fieldset className="question">
      <legend>
        {q.header && <span className="chip">{q.header}</span>}
        {q.question}
      </legend>
      <div className="options">
        {(q.options || []).map((o: any) => (
          <button
            type="button"
            key={o.label}
            className={`option${value.includes(o.label) ? ' on' : ''}`}
            onClick={() => toggle(o.label)}
            aria-pressed={value.includes(o.label)}
          >
            <span className="option-label">{o.label}</span>
            {o.description && <span className="option-desc">{o.description}</span>}
          </button>
        ))}
        <input
          className={`option-other${other && value.includes(other) ? ' on' : ''}`}
          placeholder="Свой вариант…"
          value={other}
          onChange={(e) => {
            const v = e.target.value;
            const rest = value.filter((x) => x !== other);
            setOther(v);
            onChange(v ? (multi ? [...rest, v] : [v]) : rest);
          }}
        />
      </div>
    </fieldset>
  );
}

function AskCard({ sessionId, req, engine = 'claude' }: Props) {
  const questions: any[] = req.input?.questions || [];
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const complete = questions.every((q) => (answers[q.question] || []).length > 0);
  async function submit(decision: 'allow' | 'deny') {
    setBusy(true);
    try {
      await respond(sessionId, {
        requestId: req.id,
        decision,
        answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v.join(', ')])),
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="perm-card ask">
      <div className="perm-title">{ENGINE_NAMES[engine]} спрашивает</div>
      {req.description && <div className="perm-desc">{req.description}</div>}
      {questions.map((q) => (
        <Question key={q.question} q={q} value={answers[q.question] || []} onChange={(v) => setAnswers({ ...answers, [q.question]: v })} />
      ))}
      <div className="perm-actions">
        <button className="btn btn-primary" disabled={!complete || busy} onClick={() => submit('allow')}>Ответить</button>
        <button className="btn" disabled={busy} onClick={() => submit('deny')}>Пропустить</button>
      </div>
    </div>
  );
}

function PlanCard({ sessionId, req }: Props) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  async function go(decision: 'allow' | 'deny', nextMode?: PermissionMode) {
    setBusy(true);
    try {
      await respond(sessionId, { requestId: req.id, decision, nextMode, message: feedback });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="perm-card plan">
      <div className="perm-title">План готов</div>
      <div className="plan-body">
        <Markdown text={String(req.input?.plan || '')} />
      </div>
      <textarea className="perm-text" placeholder="Комментарий, если нужно доработать план" value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={2} />
      <div className="perm-actions">
        <button className="btn btn-primary" disabled={busy} onClick={() => go('allow', 'bypassPermissions')}>Выполнять без подтверждений</button>
        <button className="btn" disabled={busy} onClick={() => go('allow', 'acceptEdits')}>Выполнять, спрашивать команды</button>
        <button className="btn" disabled={busy} onClick={() => go('deny')}>Доработать план</button>
      </div>
    </div>
  );
}

const FILE_KIND: Record<string, string> = { add: 'Новый файл', update: 'Изменение', delete: 'Удаление' };

/** Файлы правки Codex: вид изменения, путь, перенос и свой diff под каждым. */
function EditFiles({ files, cwd }: { files: any[]; cwd?: string | null }) {
  return (
    <div className="perm-files">
      {files.map((f, k) => (
        <div key={k} className="perm-file">
          <div className="perm-path">
            <span className="perm-kind">{FILE_KIND[f.kind] || f.kind || 'Изменение'}</span> {relPath(String(f.path), cwd)}
            {f.move_path ? ` → ${relPath(String(f.move_path), cwd)}` : ''}
          </div>
          {(f.old || f.new) && <Diff oldText={String(f.old || '')} newText={String(f.new || '')} />}
        </div>
      ))}
    </div>
  );
}

/** Права, которые просит Codex (`Permissions`): человеческим языком вместо JSON. */
function PermissionsPreview({ input }: { input: any }) {
  const rows: [string, string][] = [];
  if (input?.network && typeof input.network.enabled === 'boolean') rows.push(['Сеть', input.network.enabled ? 'включить доступ' : 'отключить доступ']);
  const fs = input?.fileSystem;
  if (Array.isArray(fs?.read) && fs.read.length) rows.push(['Чтение', fs.read.join(', ')]);
  if (Array.isArray(fs?.write) && fs.write.length) rows.push(['Запись', fs.write.join(', ')]);
  if (input?.cwd) rows.push(['Папка', String(input.cwd)]);
  if (!rows.length) return <pre className="tool-pre">{JSON.stringify(input || {}, null, 2).slice(0, 4000)}</pre>;
  return (
    <ul className="perm-files">
      {rows.map(([k, v]) => (
        <li key={k} className="perm-path">
          <span className="perm-kind">{k}</span> {v}
        </li>
      ))}
    </ul>
  );
}

function GenericCard({ sessionId, req, cwd, engine = 'claude' }: Props) {
  const [reason, setReason] = useState('');
  const [showReason, setShowReason] = useState(false);
  const [busy, setBusy] = useState(false);
  const { label, detail } = toolSummary(req.toolName, req.input, cwd);
  async function go(decision: 'allow' | 'allow_always' | 'deny') {
    setBusy(true);
    try {
      await respond(sessionId, { requestId: req.id, decision, message: reason });
    } finally {
      setBusy(false);
    }
  }
  const i = req.input || {};
  const codexEdit = req.toolName === 'Edit' && Array.isArray(i.files);
  // Codex текст отказа не принимает — поле «Почему нет» ему ни к чему
  const canExplain = engine !== 'codex';
  // the list of files already says what is moved or deleted
  const description = codexEdit
    ? (req.description || '').split('\n').filter((l) => !/^(Удаление файла|Перенос): /.test(l)).join('\n')
    : req.description;
  const title = req.title || (req.toolName === 'Permissions' ? 'Разрешить дополнительные права?' : `Разрешить ${label}?`);
  return (
    <div className="perm-card">
      <div className="perm-title">{title}</div>
      {description && <div className="perm-desc">{description}</div>}
      {req.toolName === 'MCP' && typeof i.url === 'string' && /^https?:\/\//.test(i.url) && <p><a href={i.url} target="_blank" rel="noopener noreferrer">Открыть страницу подтверждения ↗</a></p>}
      {req.decisionReason && <div className="perm-desc muted">{req.decisionReason}</div>}
      <div className="perm-preview">
        {req.toolName === 'Bash' ? (
          <pre className="tool-pre"><code className="hljs" dangerouslySetInnerHTML={{ __html: highlight(String(i.command || ''), 'bash') }} /></pre>
        ) : codexEdit ? (
          <>
            <EditFiles files={i.files} cwd={cwd} />
            {/* без своих diff у файлов (старый сервер) — общий */}
            {!i.files.some((f: any) => f.old || f.new) && (i.old_string || i.new_string) && <Diff oldText={String(i.old_string || '')} newText={String(i.new_string || '')} />}
          </>
        ) : req.toolName === 'Edit' ? (
          <>
            <div className="perm-path">{detail}</div>
            <Diff oldText={String(i.old_string || '')} newText={String(i.new_string || '')} />
          </>
        ) : req.toolName === 'Permissions' ? (
          <PermissionsPreview input={i} />
        ) : req.toolName === 'Write' ? (
          <>
            <div className="perm-path">{detail}</div>
            <pre className="tool-pre">{String(i.content || '').slice(0, 4000)}</pre>
          </>
        ) : (
          <pre className="tool-pre">{JSON.stringify(i, null, 2).slice(0, 4000)}</pre>
        )}
      </div>
      {canExplain && showReason && (
        <textarea className="perm-text" autoFocus placeholder="Почему нет / что сделать вместо этого" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} />
      )}
      <div className="perm-actions">
        <button className="btn btn-primary" disabled={busy} onClick={() => go('allow')}>Разрешить</button>
        {req.canAlwaysAllow && (
          <button className="btn" disabled={busy} onClick={() => go('allow_always')}>Разрешать всегда</button>
        )}
        {!canExplain ? (
          <button className="btn" disabled={busy} onClick={() => go('deny')}>Запретить</button>
        ) : showReason ? (
          <button className="btn btn-danger" disabled={busy} onClick={() => go('deny')}>Запретить</button>
        ) : (
          <button className="btn" disabled={busy} onClick={() => setShowReason(true)}>Запретить…</button>
        )}
      </div>
    </div>
  );
}

export function PermissionCard(props: Props) {
  if (props.req.toolName === 'AskUserQuestion') return <AskCard {...props} />;
  if (props.req.toolName === 'ExitPlanMode') return <PlanCard {...props} />;
  return <GenericCard {...props} />;
}
