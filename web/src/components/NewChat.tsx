import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { rememberNewChat, useStore } from '../lib/store';
import { navigate, onSamePage, useRoute } from '../lib/router';
import { pickModel, settingsForModel } from '../lib/engine';
import { handoff, toast } from '../lib/toast';
import { ENGINE_NAMES, engineData, shortPath, uuid as makeUuid } from '../lib/format';
import type { Bootstrap, EffortLevel, Engine, PermissionMode, SlashCommand } from '../lib/types';
import { Composer } from './Composer';
import { encodeAttachments } from '../lib/attachments';
import { FolderPicker } from './FolderPicker';
import { ComputerPicker, type ComputerChoice } from './ComputerPicker';
import { defaultTarget, usesComputerFiles } from '../lib/computers';
import { ContextMeter, ModelEffortPicker, ModePicker } from './ChatControls';
import { GoalStrip, useGoal } from './GoalControl';
import { Switch } from './Switch';
import type { GoalPatch } from '../lib/goal';
import { IconFolder, IconMenu, IconSparkle } from './icons';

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

export function NewChat({ onMenu }: { onMenu: () => void }) {
  const route = useRoute();
  const boot = useStore((s) => s.bootstrap);
  const sessions = useStore((s) => s.sessions);
  const names = useStore((s) => s.projectNames);
  const [cwd, setCwd] = useState(() => {
    const h = handoff.newChatCwd;
    handoff.newChatCwd = undefined;
    return h || '';
  });
  const [engine, setEngine] = useState<Engine>('claude');
  const [computer, setComputer] = useState<ComputerChoice>();
  const macFiles = usesComputerFiles(computer);
  const [model, setModel] = useState<string | undefined>();
  const [effort, setEffort] = useState<EffortLevel | undefined>();
  const [mode, setMode] = useState<PermissionMode>('bypassPermissions');
  const [fast, setFast] = useState(false);
  const goal = useGoal();
  const [browse, setBrowse] = useState(false);
  const [separateBranch, setSeparateBranch] = useState(false);
  const [branchName, setBranchName] = useState('');
  const cwdInput = useRef<HTMLInputElement>(null);
  const codex = boot?.codex;
  const gemini = boot?.gemini;
  const engines = (['claude', 'codex', 'gemini'] as const).filter((name) => name === 'claude' || boot?.[name]?.configured);
  const models = engineData(boot, engine).models;
  const resolved = models.find((m) => m.value === model)?.resolvedModel || model;
  // Codex keeps no per-model default effort of its own: the server picks it.
  const defaultEffort = engine === 'claude' ? (((resolved && boot?.defaults.modelSettings[resolved]?.effortLevel) || boot?.defaults.effortLevel) as EffortLevel | undefined) : undefined;
  const supportsFast = (pickModel(models, model, resolved) || (engine === 'codex' ? models.find((m) => m.isDefault) || models[0] : undefined))?.supportsFastMode === true;
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const inited = useRef(false);

  // Home and /new share this form, and navigating to /new again keeps it mounted.
  useEffect(() => {
    const applyFolder = () => {
      if (handoff.newChatCwd === undefined) return;
      setCwd(handoff.newChatCwd);
      handoff.newChatCwd = undefined;
    };
    applyFolder();
    return onSamePage(applyFolder);
  }, [route]);

  // Prefill from the last new chat, falling back to Claude Code's settings.json.
  useEffect(() => {
    if (!boot || inited.current) return;
    inited.current = true;
    const last = boot.lastUsed || {};
    setCwd((c) => c || last.cwd || boot.home);
    if (last.engine === 'codex' && boot.codex?.configured) pickEngine('codex');
    else if (last.engine === 'gemini' && boot.gemini?.configured) pickEngine('gemini');
    else pickEngine('claude');
  }, [boot]); // eslint-disable-line react-hooks/exhaustive-deps

  // Values of one engine mean nothing to the other: a switch starts from that engine's own.
  function pickEngine(e: Engine) {
    if (!boot) return;
    setEngine(e);
    setCommands([]);
    setFast(false);
    if (e === 'claude') {
      const c = claudeStart(boot);
      setModel(c.model);
      setEffort(c.effort);
      setMode(c.mode);
      setFast(c.fast);
    } else {
      const { models: available, modes } = engineData(boot, e);
      const last = (e === 'gemini' ? boot.geminiLastUsed : boot.codexLastUsed) || {};
      const m = available.find((m) => m.value === last.model) || available.find((m) => m.isDefault) || available[0];
      setModel(m?.value);
      setEffort(last.effort && m?.supportedEffortLevels?.includes(last.effort) ? last.effort : undefined);
      setMode(last.permissionMode && modes.includes(last.permissionMode) ? last.permissionMode : modes.includes('bypassPermissions') ? 'bypassPermissions' : modes[0] || 'default');
      setFast(Boolean(last.fast && m?.supportsFastMode));
    }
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

  const [commands, setCommands] = useState<SlashCommand[]>([]);

  // Folders by the chat last started in them, not the last one that wrote.
  const recent = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of sessions.values()) if (s.cwd && !usesComputerFiles(s.computer)) seen.set(s.cwd, Math.max(seen.get(s.cwd) || 0, s.createdAt));
    return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([p]) => p);
  }, [sessions]);

  function pickDir(p: string) {
    setCwd(p);
    // A long path shows its end: that's the part that differs.
    requestAnimationFrame(() => {
      const el = cwdInput.current;
      if (el) el.scrollLeft = el.scrollWidth;
    });
  }

  async function send(text: string, attachments: File[], newGoal?: GoalPatch): Promise<boolean> {
    const dir = macFiles ? defaultTarget(computer)?.cwd ?? '' : cwd.trim().replace(/^~(?=\/|$)/, boot?.home || '~');
    if (!dir) {
      toast('Укажите рабочую папку', 'error');
      return false;
    }
    const msgUuid = makeUuid();
    try {
      const { images, files, preview } = await encodeAttachments(attachments);
      const r = await api.post<{ id: string }>('/api/sessions', {
        cwd: dir,
        model,
        effort,
        permissionMode: mode,
        // Codex validates fast mode against the chosen or default model.
        fast: (engine === 'codex' ? fast && supportsFast : fast) || undefined,
        engine,
        computer,
        worktree: !macFiles && separateBranch ? { branch: branchName.trim() || undefined } : undefined,
        goal: engine === 'codex' && newGoal ? { objective: newGoal.objective } : undefined,
        text,
        uuid: msgUuid,
        images,
        files,
      });
      handoff.pending = { sessionId: r.id, uuid: msgUuid, text, ...preview };
      if (!macFiles) rememberNewChat(engine, dir, { model, effort, permissionMode: mode, fast: engine === 'codex' ? fast && supportsFast : fast });
      navigate(`/s/${r.id}`);
      return true;
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      // Codex 409/503: the server says what is wrong with it (not set up, not signed in, not answering).
      const engineError = engine === 'codex' && err instanceof ApiError && err.data?.scope !== 'worktree' && (status === 409 || status === 503);
      toast(engineError ? `Codex: ${(err as Error).message}` : (err as Error).message, 'error', 6000);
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
          <h2 className="chat-title">Новый чат</h2>
        </div>
      </header>
      <div className="new-chat-body">
        <div className="new-chat-card">
          {!browse && (
            <div className="new-chat-hero">
              <span className="brand-mark big"><IconSparkle size={22} /></span>
              <p>С чего начнём?</p>
            </div>
          )}
          <ComputerPicker value={computer} onChange={(value) => { setComputer(value); if (usesComputerFiles(value)) setBrowse(false); setCommands([]); }} />
          {engines.length > 1 && (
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
          {!macFiles && <div className="field">
            <label htmlFor="new-chat-cwd"><IconFolder size={14} /> {computer?.workspace === 'vps' ? 'Рабочая папка на VPS' : 'Рабочая папка'}</label>
            <div className="cwd-row">
              <input id="new-chat-cwd" ref={cwdInput} list="cwd-suggestions" value={cwd} onChange={(e) => setCwd(e.target.value)} spellCheck={false} placeholder="/home/dev/Projects/…" />
              <button className={`btn${browse ? ' on' : ''}`} onClick={() => setBrowse(!browse)} aria-expanded={browse}>
                <IconFolder size={15} /> Обзор
              </button>
            </div>
            <datalist id="cwd-suggestions">
              {(boot?.projects || []).map((p) => <option key={p} value={p} />)}
            </datalist>
          </div>}
          {browse && !macFiles && <FolderPicker value={cwd} onPick={pickDir} onClose={() => setBrowse(false)} />}
          {!browse && !macFiles && recent.length > 0 && (
            <div className="recent-dirs">
              {recent.map((p) => (
                <button key={p} className={`chip-btn${p === cwd ? ' on' : ''}`} onClick={() => setCwd(p)} title={p}>
                  {names[p] || shortPath(p, boot?.home)}
                </button>
              ))}
            </div>
          )}
          {!browse && !macFiles && (
            <section className="new-chat-worktree">
              <div className="worktree-choice">
                <span>Новый чат в отдельной ветке</span>
                <Switch on={separateBranch} onChange={setSeparateBranch} label="Новый чат в отдельной ветке" />
              </div>
              {separateBranch && (
                <div className="field">
                  <label htmlFor="new-chat-branch">Имя ветки</label>
                  <input id="new-chat-branch" value={branchName} onChange={(e) => setBranchName(e.target.value)}
                    placeholder="Назначить автоматически" maxLength={240} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                    aria-describedby="new-chat-branch-hint" />
                  <span className="field-hint" id="new-chat-branch-hint">Выберите папку нужного Git-репозитория. Копия начнётся с его текущего коммита.</span>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
      <Composer
        draftKey="draft:new"
        onSend={(text, files) => send(text, files)}
        onCreateGoal={patch => send(patch.objective!, [], patch)}
        running={false}
        commands={macFiles ? [] : commands}
        onNeedCommands={() => {
          if (!macFiles && !commands.length && cwd)
            api
              .get<{ commands: SlashCommand[] }>(`/api/commands?engine=${engine}&cwd=${encodeURIComponent(cwd)}`)
              // a late answer must not bring in the commands of the engine switched away from
              .then((r) => engineRef.current === engine && setCommands(r.commands))
              .catch(() => {});
        }}
        autoFocus
        placeholder="Опишите задачу…"
        goal={engine === 'codex' ? goal : undefined}
        notice={engine === 'codex' ? <GoalStrip control={goal} /> : undefined}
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
            />
            <ModePicker value={mode} onChange={setMode} engine={engine} />
          </>
        }
      />
    </div>
  );
}
