import { forkPrompt } from '../lib/shared-chat';
import { ComputerPicker, type ComputerChoice } from './ComputerPicker';
import { defaultTarget, needsMacGrant, usesComputerFiles } from '../lib/computers';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { rememberNewChat, useStore } from '../lib/store';
import { navigate, onSamePage, useRoute } from '../lib/router';
import { pickModel, settingsForModel } from '../lib/engine';
import { handoff, toast } from '../lib/toast';
import { ENGINE_NAMES, engineData, shortPath, uuid as makeUuid } from '../lib/format';
import type { Bootstrap, EffortLevel, Engine, PermissionMode, SessionItem, SlashCommand } from '../lib/types';
import { Composer } from './Composer';
import { encodeAttachments } from '../lib/attachments';
import { FolderPicker } from './FolderPicker';
import { ContextMeter, ModelEffortPicker, ModePicker } from './ChatControls';
import { GoalStrip, useGoal } from './GoalControl';
import { Switch } from './Switch';
import type { GoalPatch } from '../lib/goal';
import type { SharedChat, SharedLine, TeamRepo } from '../../../server/src/team/project-types';
import { TeamRepository } from './TeamRepository';
import { projectPath, useTeamSpace } from './TeamSpace';
import { IconFolder, IconMenu, IconSparkle, IconTeam, IconLock } from './icons';
import { useMacModels } from '../lib/mac';

interface GitBranch {
  ref: string;
  name: string;
  kind: 'local' | 'remote';
  current?: boolean;
}

interface GitBranchesResult {
  isRepo: boolean;
  branches: GitBranch[];
  defaultBranch: string | null;
  currentBranch: string | null;
  hasCommits: boolean;
}

/** Claude's starting values: the last new chat, falling back to Claude Code's settings.json. */
function claudeStart(boot: Bootstrap) {
  const d = boot.defaults;
  const last = boot.lastUsed || {};
  const m = last.model || d.model;
  const r = boot.models.find((x) => x.value === m)?.resolvedModel || m;
  return {
    model: m,
    effort: last.effort || ((r && d.modelSettings[r]?.effortLevel) as EffortLevel) || (d.effortLevel as EffortLevel),
    mode: last.permissionMode || (d.permissionMode as PermissionMode) || 'bypassPermissions',
    fast: Boolean(last.fast),
  };
}

interface ForkSource { session: SessionItem; messages: SharedLine[]; model?: string }

export function ForkChat({ id, onMenu }: { id: string; onMenu: () => void }) {
  const [source, setSource] = useState<ForkSource>();
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    api.get<ForkSource>(`/api/sessions/${id}/fork`).then(data => {
      if (!disposed) setSource(data);
    }).catch(e => { if (!disposed) setError(e.message); });
    return () => { disposed = true; };
  }, [id]);
  if (source) return <NewChat onMenu={onMenu} fork={source}/>;
  return <div className="boot">{error || 'Загружаем историю…'}
    <button className="link-btn" onClick={() => navigate('/s/' + id)}>Вернуться в чат</button>
  </div>;
}

export function NewChat({ onMenu, team, fork }: {
  fork?: ForkSource;
  onMenu: () => void;
  team?: { key: string; name: string; source?: SharedChat; repos: TeamRepo[]; repo?: string };
}) {
  const route = useRoute();
  const shared = team?.source;
  const source = fork?.session;
  const history = shared ?? (fork && { title: fork.session.title, messages: fork.messages });
  const sourceEngine = source ? source.engine ?? 'claude' : shared?.engine;
  const [textOnly, setTextOnly] = useState(false);
  const [repoId, setRepoId] = useState(team?.repo ?? (team && !shared && team.repos.length === 1 ? team.repos[0].id : ''));
  const [editor, setEditor] = useState<'add' | 'bind'>();
  const [saved, setSaved] = useState<TeamRepo>();
  const [cloningRepo, setCloningRepo] = useState(false);
  const { refresh: refreshTeam } = useTeamSpace();
  const repos = team?.repos ?? [];
  const repo = repos.find(r => r.id === repoId) ?? (saved?.id === repoId ? saved : undefined);

  const boot = useStore((s) => s.bootstrap);
  const botFolder = team && boot?.telegramLinearFolder;
  const sessions = useStore((s) => s.sessions);
  const names = useStore((s) => s.projectNames);
  const [cwd, setCwd] = useState(() => {
    if (source) return source.target === 'mac' || usesComputerFiles(source.computer) ? '' : source.cwd || '';
    if (team || handoff.newChatMac) return '';
    const h = handoff.newChatCwd;
    handoff.newChatCwd = undefined;
    return h || '';
  });
  const [engine, setEngine] = useState<Engine>('claude');
  const [computer, setComputer] = useState<ComputerChoice>();
  const [mac, setMac] = useState(false);
  const [macCwd, setMacCwd] = useState<string>();
  const [model, setModel] = useState<string | undefined>();
  const [effort, setEffort] = useState<EffortLevel | undefined>();
  const [mode, setMode] = useState<PermissionMode>('bypassPermissions');
  const [fast, setFast] = useState(false);
  const goal = useGoal();
  const [browse, setBrowse] = useState(false);
  const [separateBranch, setSeparateBranch] = useState(false);
  const [branchName, setBranchName] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [branchesReload, setBranchesReload] = useState(0);
  const [branchInfo, setBranchInfo] = useState<{
    cwd: string;
    loading: boolean;
    data: GitBranchesResult | null;
    error: string | null;
  }>({ cwd: '', loading: false, data: null, error: null });
  const cwdInput = useRef<HTMLInputElement>(null);
  const branchQueryRef = useRef({ active: false, loadedCwd: '' });
  const codex = boot?.codex;
  const gemini = boot?.gemini;
  const engines = (['claude', 'codex', 'gemini'] as const).filter((name) => name === 'claude' || boot?.[name]?.configured);
  const macModels = useMacModels(mac);
  const models = mac ? macModels.models : engineData(boot, engine).models;
  const macFiles = usesComputerFiles(computer);
  const activeCwd = repoId ? repo?.cwd || '' : macFiles ? defaultTarget(computer)?.cwd ?? '' : mac ? macCwd ?? boot?.codexMac?.cwd ?? '' : cwd;
  const resolvedServerCwd = repoId ? activeCwd : cwd.trim().replace(/^~(?=\/|$)/, boot?.home || '~');
  const canFork = source && !source.teamChat && engine === sourceEngine &&
    !source.target && !source.computer && !computer && !mac && !separateBranch && source.cwd === cwd.trim();
  const native = canFork && !textOnly;
  const resolved = models.find((m) => m.value === model)?.resolvedModel || model;
  // Codex keeps no per-model default effort of its own: the server picks it.
  const defaultEffort = engine === 'claude' ? (((resolved && boot?.defaults.modelSettings[resolved]?.effortLevel) || boot?.defaults.effortLevel) as EffortLevel | undefined) : undefined;
  const supportsFast = (pickModel(models, model, resolved) || (engine === 'codex' ? models.find((m) => m.isDefault) || models[0] : undefined))?.supportsFastMode === true;
  const commandKey = `${engine}:${mac}:${activeCwd}`;
  const commandKeyRef = useRef(commandKey);
  commandKeyRef.current = commandKey;
  const serverEngine = useRef<Engine>('claude');
  const inited = useRef(false);

  // Prefill from the last new chat, falling back to Claude Code's settings.json.
  useEffect(() => {
    if (!boot || inited.current) return;
    inited.current = true;
    const last = boot.lastUsed || {};
    if (shared && !repoId) setCwd(boot.home);
    if (sourceEngine && engines.includes(sourceEngine)) {
      pickEngine(sourceEngine);
      const available = engineData(boot, sourceEngine).models;
      const match = available.find(m => m.value === (fork?.model ?? source?.lastModel));
      if (match) {
        setModel(match.value);
        setEffort(undefined);
        setFast(false);
      }
      return;
    }
    if (!team && !source) setCwd((c) => c || last.cwd || boot.home);
    if (last.engine === 'codex' && boot.codex?.configured) pickEngine('codex');
    else if (last.engine === 'gemini' && boot.gemini?.configured) pickEngine('gemini');
    else pickEngine('claude');
  }, [boot]); // eslint-disable-line react-hooks/exhaustive-deps

  // Home and /new share this form, and navigating to /new again keeps it mounted.
  useEffect(() => {
    if (team || source) return;
    const applyFolder = () => {
      if (handoff.newChatCwd === undefined || (handoff.newChatMac && !boot)) return;
      if (handoff.newChatMac) {
        if (boot?.codexMac) {
          pickComputer(true);
          setMacCwd(handoff.newChatCwd);
        } else toast('Подключение Mac не настроено', 'error');
      } else {
        if (mac) pickComputer(false);
        setCwd(handoff.newChatCwd);
      }
      handoff.newChatCwd = undefined;
      handoff.newChatMac = undefined;
    };
    applyFolder();
    return onSamePage(applyFolder);
  }, [route, mac, boot]); // eslint-disable-line react-hooks/exhaustive-deps

  // Values of one engine mean nothing to the other: a switch starts from that engine's own.
  function pickEngine(e: Engine) {
    if (!boot) return;
    serverEngine.current = e;
    setEngine(e);
    setCommands(undefined);
    setFast(false);
    if (e === 'claude') {
      const c = claudeStart(boot);
      setModel(c.model);
      setEffort(c.effort);
      setMode(history ? 'plan' : c.mode);
      setFast(c.fast);
    } else {
      const { models: available, modes } = engineData(boot, e);
      const last = (e === 'gemini' ? boot.geminiLastUsed : boot.codexLastUsed) || {};
      const m = available.find((m) => m.value === last.model) || available.find((m) => m.isDefault) || available[0];
      setModel(m?.value);
      setEffort(last.effort && m?.supportedEffortLevels?.includes(last.effort) ? last.effort : undefined);
      setMode(history ? modes.includes('plan') ? 'plan' : 'default' : last.permissionMode && modes.includes(last.permissionMode) ? last.permissionMode : modes.includes('bypassPermissions') ? 'bypassPermissions' : modes[0] || 'default');
      setFast(Boolean(last.fast && m?.supportsFastMode));
    }
  }

  function pickComputer(next: boolean) {
    if (next === mac) return;
    setMac(next);
    setComputer(undefined);
    setBrowse(false);
    setCommands(undefined);
    if (next) {
      setEngine('codex');
      setModel(undefined);
      setEffort(undefined);
      setFast(false);
      setMode('default');
    } else pickEngine(serverEngine.current);
  }

  // A model of Codex has its own effort levels and fast mode: what the new one lacks would make creation fail with 400.
  function pickModelValue(value: string) {
    setModel(value);
    if (engine === 'claude') return;
    const m = models.find((x) => x.value === value);
    if (!m) return;
    const settings = settingsForModel(models, value, { effort, fast });
    setEffort(settings.effort);
    setFast(Boolean(settings.fast));
  }

  const [commands, setCommands] = useState<{ key: string; items: SlashCommand[] }>();

  useEffect(() => {
    const active = separateBranch && !mac && !macFiles;
    const prevActive = branchQueryRef.current.active;
    const prevLoadedCwd = branchQueryRef.current.loadedCwd;
    branchQueryRef.current.active = active;
    if (!active) return;

    const cwdChanged = prevLoadedCwd !== resolvedServerCwd;
    branchQueryRef.current.loadedCwd = resolvedServerCwd;
    if (!resolvedServerCwd || !resolvedServerCwd.startsWith('/')) {
      setBaseBranch('');
      setBranchInfo({ cwd: resolvedServerCwd, loading: false, data: null, error: null });
      return;
    }

    if (cwdChanged) {
      setBaseBranch('');
      setBranchInfo({ cwd: resolvedServerCwd, loading: true, data: null, error: null });
    } else {
      setBranchInfo((cur) => ({ ...cur, cwd: resolvedServerCwd, loading: true, error: null }));
    }

    const controller = new AbortController();
    const delay = prevActive && cwdChanged ? 200 : 0;
    const timer = window.setTimeout(() => {
      api
        .get<GitBranchesResult>(`/api/git/branches?cwd=${encodeURIComponent(resolvedServerCwd)}`, controller.signal)
        .then((r) => {
          if (controller.signal.aborted) return;
          setBranchInfo({ cwd: resolvedServerCwd, loading: false, data: r, error: null });
          setBaseBranch((cur) => {
            if (!cwdChanged && cur && r.branches.some((b) => b.ref === cur)) return cur;
            return r.defaultBranch ?? r.branches[0]?.ref ?? '';
          });
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setBaseBranch('');
          setBranchInfo({ cwd: resolvedServerCwd, loading: false, data: null, error: (err as Error).message || 'Не удалось загрузить ветки' });
        });
    }, delay);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [separateBranch, mac, macFiles, resolvedServerCwd, branchesReload]);

  const localBranches = useMemo(
    () => (branchInfo.data?.branches || []).filter((b) => b.kind === 'local'),
    [branchInfo.data],
  );
  const remoteBranches = useMemo(
    () => (branchInfo.data?.branches || []).filter((b) => b.kind === 'remote'),
    [branchInfo.data],
  );

  const branchHint = !resolvedServerCwd
    ? 'Выберите папку нужного Git-репозитория.'
    : branchInfo.loading
      ? 'Проверяем Git-репозиторий…'
      : branchInfo.error
        ? 'Не удалось загрузить ветки. По умолчанию будет выбрана основная ветка репозитория.'
        : branchInfo.data && !branchInfo.data.isRepo
          ? 'В выбранной папке нет Git-репозитория.'
          : branchInfo.data?.isRepo && branchInfo.data.branches.length === 0
            ? branchInfo.data.hasCommits
              ? 'В репозитории нет веток — копия начнётся с текущего коммита.'
              : 'Сначала создайте коммит в выбранном Git-репозитории.'
            : 'Рабочая копия будет создана в новой ветке от выбранной базовой ветки.';

  // Folders by the chat last started in them, not the last one that wrote.
  const recent = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of sessions.values()) if (s.cwd && s.cwd !== botFolder && !usesComputerFiles(s.computer) && (s.target === 'mac') === mac) seen.set(s.cwd, Math.max(seen.get(s.cwd) || 0, s.createdAt));
    return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([p]) => p);
  }, [sessions, mac, botFolder]);

  function pickDir(p: string) {
    setCwd(p);
    // A long path shows its end: that's the part that differs.
    requestAnimationFrame(() => {
      const el = cwdInput.current;
      if (el) el.scrollLeft = el.scrollWidth;
    });
  }

  async function send(text: string, attachments: File[], newGoal?: GoalPatch): Promise<boolean> {
    if (needsMacGrant(computer)) {
      toast('Выберите права на папку или MCP для каждого подключаемого Mac', 'error');
      return false;
    }
    if (team && !team.key) {
      toast('Откройте проект команды заново', 'error');
      return false;
    }
    if (editor || (repoId && !repo?.cwd)) {
      toast(
        repo?.clone?.status === 'cloning'
          ? 'Дождитесь завершения клонирования репозитория'
          : 'Сначала склонируйте или выберите папку репозитория на этом сервере',
        'error',
      );
      return false;
    }
    const dir = macFiles ? activeCwd : mac ? activeCwd.trim() : resolvedServerCwd;
    if (!dir) {
      toast('Укажите рабочую папку', 'error');
      return false;
    }
    if (separateBranch && !mac && !macFiles && (branchInfo.loading || branchInfo.cwd !== dir)) {
      toast('Дождитесь загрузки веток', 'error');
      return false;
    }
    const msgUuid = makeUuid();
    try {
      const { images, files, preview } = await encodeAttachments(attachments);
      if (native && source && !newGoal) {
        const r = await api.post<{ id: string }>(`/api/sessions/${source.id}/send`, {
          fork: true, forkSettings: { model, effort, permissionMode: mode, fast: fast && supportsFast },
          uuid: msgUuid, text, images, files,
        });
        handoff.pending = { sessionId: r.id, uuid: msgUuid, text, ...preview };
        navigate('/s/' + r.id);
        return true;
      }
      if (history && !history.messages.length) {
        toast('В этом чате нет текста для переноса', 'error');
        return false;
      }
      const outgoing = history ? forkPrompt(history.messages, text, !!source) : text;
      const r = await api.post<{ id: string }>('/api/sessions', {
        cwd: dir,
        model,
        effort,
        permissionMode: mode,
        // Codex validates fast mode against the chosen or default model.
        fast: (engine === 'codex' ? fast && supportsFast : fast) || undefined,
        engine,
        computer,
        target: mac ? 'mac' : undefined,
        worktree: !mac && !macFiles && separateBranch
          ? {
              branch: branchName.trim() || undefined,
              baseBranch: baseBranch || undefined,
            }
          : undefined,
        goal: engine === 'codex' && newGoal ? { objective: newGoal.objective } : undefined,
        teamProject: team?.key,
        teamRepo: repoId || undefined,
        teamTitle: shared ? 'Продолжение · ' + shared.title : undefined,
        text: outgoing,
        uuid: msgUuid,
        images: images ?? [],
        files,
      });
      handoff.pending = { sessionId: r.id, uuid: msgUuid, text: outgoing, ...preview };
      if (!mac && !macFiles) rememberNewChat(engine, dir, { model, effort, permissionMode: mode, fast: engine === 'codex' ? fast && supportsFast : fast });
      navigate(`/s/${r.id}`);
      return true;
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      // Codex/Gemini 409/503: the server says what is wrong with it (not set up, not signed in, not answering).
      const engineError = (engine === 'codex' || engine === 'gemini') && err instanceof ApiError && err.data?.scope !== 'worktree' && (status === 409 || status === 503);
      toast(engineError ? `${ENGINE_NAMES[engine]}: ${(err as Error).message}` : (err as Error).message, 'error', 6000);
      return false;
    }
  }

  return (
    <div className="chat new-chat-view">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
            <IconMenu />
          </button>
          <h2 className="chat-title">{history ? 'Создать форк' : team ? 'Новый чат команды' : 'Новый чат'}</h2>
        </div>
      </header>
      <div className="new-chat-body">
        <div className="new-chat-card">
          {!browse && !team && !source && (
            <div className="new-chat-hero">
              <span className="brand-mark big"><IconSparkle size={22} /></span>
              <p>С чего начнём?</p>
            </div>
          )}
          <div className="chat-scope">
            {!history && <div className="seg" role="group" aria-label="Видимость чата">
              <button className={!team ? 'on' : ''} aria-pressed={!team} onClick={() => team && navigate('/new')}><IconLock size={15}/> Личный</button>
              <button className={team ? 'on' : ''} aria-pressed={!!team} onClick={() => !team && navigate('/team/new')}><IconTeam size={16}/> Командный</button>
            </div>}
            {team ? <p><button className="link-btn" onClick={() => navigate('/team')}>{team.name}</button> · Сообщения и ответы увидят все участники, включая будущих.</p>
              : <p>Только вы видите этот чат.</p>}
            {history && <>
              <strong>Продолжение «{history.title}»</strong>
              <p>{native ? 'После отправки появится отдельный чат с историей исходного.' :
                <>Экспериментально · В первый запрос войдёт текст переписки ({history.messages.length} сообщ.) без вложений и результатов инструментов. Длинная история может быть сокращена.</>}</p>
              {canFork && <label><input type="checkbox" checked={textOnly} onChange={e => setTextOnly(e.target.checked)}/> Перенести только текст</label>}
              <p>Выберите движок, затем модель рядом с полем ввода. Напишите, с чего продолжить.</p>
            </>}
          </div>
          {team && !mac && !macFiles && <>
            <div className="field team-repo-choice">
              <div className="team-project-head">
                <label htmlFor="team-repo">Репозиторий команды</label>
                <button className="link-btn" disabled={!!editor} onClick={() => { setBrowse(false); setEditor('add'); }}>+ Добавить репозиторий</button>
              </div>
              <select id="team-repo" disabled={!!editor} value={repoId} onChange={e => {
                setRepoId(e.target.value);
                setBrowse(false);
                setSaved(undefined);
              }}>
                <option value="">Без репозитория</option>
                {repos.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                {repoId && !repos.some(r => r.id === repoId) && <option value={repoId}>{repo?.name || 'Репозиторий недоступен'}</option>}
              </select>
              {repo && !editor && <div className="team-project-head">
                {repo.clone?.status === 'cloning'
                  ? <span className="team-repo-status" role="status"><span className="spinner" /> Клонируется репозиторий…</span>
                  : repo.cwd
                    ? <span>{repo.cwd}</span>
                    : repo.clone?.status === 'error'
                      ? <span className="team-repo-error" role="alert">{repo.clone.error}</span>
                      : <span>{repo.remoteUrl ? 'Ожидает клонирования' : 'Укажите свою копию на этом сервере'}</span>}
                <div className="team-repo-actions">
                  {repo.remoteUrl && repo.clone?.status !== 'cloning' && !repo.cwd && (
                    <button className="link-btn" disabled={cloningRepo} onClick={async () => {
                      if (!team) return;
                      setCloningRepo(true);
                      try {
                        const updated = await api.post<TeamRepo>(projectPath, { action: 'cloneRepo', projectKey: team.key, id: repo.id });
                        setSaved(updated);
                        refreshTeam();
                      } catch (e) { toast((e as Error).message, 'error'); }
                      finally { setCloningRepo(false); }
                    }}>{repo.clone?.status === 'error' ? 'Повторить' : 'Склонировать'}</button>
                  )}
                  {repo.clone?.status === 'error' && repo.clone.needsGitHub && (
                    <button className="link-btn" onClick={() => navigate('/settings')}>Подключить GitHub</button>
                  )}
                  <button className="link-btn" onClick={() => setEditor('bind')}>{repo.cwd ? 'Изменить папку' : 'Выбрать папку'}</button>
                </div>
              </div>}
            </div>
            {editor && <TeamRepository projectKey={team.key} repo={editor === 'bind' ? repo : undefined}
              onCancel={() => setEditor(undefined)} onBound={r => { setSaved(r); setRepoId(r.id); setEditor(undefined); }} />}
          </>}
          {!repoId && !editor && <ComputerPicker value={computer} onChange={(value) => { if (mac) pickComputer(false); setComputer(value); if (usesComputerFiles(value)) setBrowse(false); setCommands(undefined); }} />}
          {!repoId && !editor && boot?.codexMac && !computer && (
            <div className="field engine-field">
              <span>Компьютер</span>
              <div className="seg" role="group" aria-label="Компьютер">
                <button className={!mac ? 'on' : ''} aria-pressed={!mac} onClick={() => pickComputer(false)}>Сервер</button>
                <button className={mac ? 'on' : ''} aria-pressed={mac} onClick={() => pickComputer(true)}>Mac · прежнее подключение</button>
              </div>
              {mac && <p className="engine-hint" role="status">
                {macModels.pending ? 'Подключаемся к Codex на Mac…' : macModels.error || 'Codex подключён. MCP берутся из настроек Mac.'}
                {macModels.error && <> <button className="link-btn" onClick={macModels.retry}>Повторить</button></>}
              </p>}
            </div>
          )}
          {!mac && engines.length > 1 && (
            <div className="field engine-field">
              <span>Движок</span>
              <div className="seg" role="group" aria-label="Движок">
                {engines.map((e) => (
                  <button key={e} className={engine === e ? 'on' : ''} aria-pressed={engine === e} onClick={() => engine !== e && pickEngine(e)}>
                    {ENGINE_NAMES[e]}
                  </button>
                ))}
              </div>
              {engine === 'codex' && !codex?.loggedIn && !codex?.pending && (
                <p className="engine-hint">
                  Вход в Codex не выполнен. <button className="link-btn" onClick={() => navigate('/settings')}>Войти в Codex</button>
                </p>
              )}
              {engine === 'gemini' && !gemini?.loggedIn && <p className="engine-hint">Войдите через Google. <button className="link-btn" onClick={() => navigate('/settings')}>Настройки Gemini</button></p>}
            </div>
          )}
          {!repoId && !editor && !macFiles && <div className="field">
            <label htmlFor="new-chat-cwd"><IconFolder size={14} /> {computer?.workspace === 'vps' ? 'Рабочая папка на VPS' : 'Рабочая папка'}</label>
            <div className="cwd-row">
              <input id="new-chat-cwd" ref={cwdInput} list={mac ? undefined : 'cwd-suggestions'} value={activeCwd}
                onChange={(e) => mac ? setMacCwd(e.target.value) : setCwd(e.target.value)} spellCheck={false}
                placeholder={mac ? '/Users/…/Projects/…' : '/home/dev/Projects/…'} />
              {!mac && <button className={`btn${browse ? ' on' : ''}`} onClick={() => setBrowse(!browse)} aria-expanded={browse}>
                <IconFolder size={15} /> Обзор
              </button>}
            </div>
            <datalist id="cwd-suggestions">
              {(boot?.projects || []).filter(p => p !== botFolder).map((p) => <option key={p} value={p} />)}
            </datalist>
          </div>
          }
          {browse && !macFiles && <FolderPicker value={cwd} onPick={pickDir} onClose={() => setBrowse(false)} />}
          {!repoId && !editor && !browse && !macFiles && recent.length > 0 && (
            <div className="recent-dirs">
              {recent.map((p) => (
                <button key={p} className={`chip-btn${p === activeCwd ? ' on' : ''}`} onClick={() => mac ? setMacCwd(p) : setCwd(p)} title={p}>
                  {names[p] || shortPath(p, boot?.home)}
                </button>
              ))}
            </div>
          )}
          {!editor && !browse && !mac && !macFiles && (
            <section className="new-chat-worktree">
              <div className="worktree-choice">
                <span>Новый чат в отдельной ветке</span>
                <Switch on={separateBranch} onChange={setSeparateBranch} label="Новый чат в отдельной ветке" />
              </div>
              {separateBranch && (
                <>
                  <div className="field">
                    <label htmlFor="new-chat-base-branch">Базовая ветка</label>
                    <select
                      id="new-chat-base-branch"
                      value={baseBranch}
                      onChange={(e) => setBaseBranch(e.target.value)}
                      disabled={branchInfo.loading || !branchInfo.data?.isRepo || branchInfo.data.branches.length === 0}
                    >
                      {branchInfo.loading ? (
                        <option value="">Загрузка веток…</option>
                      ) : branchInfo.error ? (
                        <option value="">Не удалось загрузить ветки</option>
                      ) : !branchInfo.data?.isRepo ? (
                        <option value="">Git-репозиторий не найден</option>
                      ) : branchInfo.data.branches.length === 0 ? (
                        <option value="">{branchInfo.data.hasCommits ? 'Текущий коммит (detached HEAD)' : 'Нет коммитов'}</option>
                      ) : localBranches.length > 0 && remoteBranches.length > 0 ? (
                        <>
                          <optgroup label="Локальные ветки">
                            {localBranches.map((b) => (
                              <option key={b.ref} value={b.ref}>{b.current ? `${b.name} · текущая` : b.name}</option>
                            ))}
                          </optgroup>
                          <optgroup label="Удалённые ветки">
                            {remoteBranches.map((b) => (
                              <option key={b.ref} value={b.ref}>{b.name}</option>
                            ))}
                          </optgroup>
                        </>
                      ) : (
                        branchInfo.data.branches.map((b) => (
                          <option key={b.ref} value={b.ref}>{b.current ? `${b.name} · текущая` : b.name}</option>
                        ))
                      )}
                    </select>
                    {branchInfo.error && (
                      <span className="field-hint">
                        {branchInfo.error}{' '}
                        <button type="button" className="link-btn" onClick={() => setBranchesReload((n) => n + 1)}>Повторить</button>
                      </span>
                    )}
                  </div>
                  <div className="field">
                    <label htmlFor="new-chat-branch">Имя новой ветки</label>
                    <input id="new-chat-branch" value={branchName} onChange={(e) => setBranchName(e.target.value)}
                      placeholder="Назначить автоматически" maxLength={240} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                      aria-describedby="new-chat-branch-hint" />
                    <span className="field-hint" id="new-chat-branch-hint">{branchHint}</span>
                  </div>
                </>
              )}
            </section>
          )}
        </div>
      </div>
      <Composer
        draftKey={team ? 'draft:team:' + team.key + ':' + (shared?.id ?? 'new') : source ? 'draft:fork:' + source.id : 'draft:new'}
        mac={mac}
        onSend={(text, files) => send(text, files)}
        onCreateGoal={patch => send(patch.objective!, [], patch)}
        running={false}
        commands={commands?.key === commandKey ? commands.items : []}
        onNeedCommands={() => {
          if (!macFiles && commands?.key !== commandKey && activeCwd)
            api
              .get<{ commands: SlashCommand[] }>(`/api/commands?engine=${engine}&cwd=${encodeURIComponent(activeCwd)}${mac ? '&target=mac' : ''}`)
              // a late answer must not bring in the commands of the engine switched away from
              .then((r) => commandKeyRef.current === commandKey && setCommands({ key: commandKey, items: r.commands }))
              .catch(() => {});
        }}
        autoFocus
        placeholder={history ? 'С чего продолжить?' : team ? "Сообщение для команды…" : "Опишите задачу…"}
        goal={engine === 'codex' && !native ? goal : undefined}
        notice={engine === 'codex' && !native ? <GoalStrip control={goal} /> : undefined}
        meter={<ContextMeter key={engine} model={model || resolved} running={false} engine={engine} />}
        controls={
          <>
            <ModelEffortPicker
              model={model}
              resolved={resolved}
              effort={effort}
              defaultEffort={defaultEffort}
              onModel={pickModelValue}
              onEffort={setEffort}
              fast={fast}
              onFast={(fast, model) => { if (model) setModel(model); setFast(fast); }}
              engine={engine}
              availableModels={mac ? models : undefined}
            />
            <ModePicker value={mode} onChange={setMode} engine={engine} />
          </>
        }
      />
    </div>
  );
}
