import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import { api } from '../lib/api';
import { findModel, pickModel } from '../lib/engine';
import { compactDisabledReason, contextLevel } from '../lib/context';
import { codexModelLabel, compact, contextWindow, EFFORT_LABELS, engineData, MODE_LABELS, modelLabel } from '../lib/format';
import type { EffortLevel, Engine, ModelInfo, PermissionMode } from '../lib/types';
import { IconBack, IconBolt, IconBoltOutline, IconCheck, IconChevron, IconCompact, IconShield, IconSnowflake } from './icons';

const ALL_EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

/** Pill button + popover that opens upwards (the composer sits at the bottom). */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Keep the popover inside the viewport: it is anchored to its pill, which on a phone
  // can sit anywhere along the bar. Re-measured on every render (its content changes size).
  const popRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!open || !el) return;
    const place = () => {
      el.style.transform = '';
      const r = el.getBoundingClientRect();
      const pad = 8;
      const vw = document.documentElement.clientWidth;
      let dx = 0;
      if (r.right > vw - pad) dx = vw - pad - r.right;
      if (r.left + dx < pad) dx = pad - r.left;
      el.style.transform = dx ? `translateX(${Math.round(dx)}px)` : '';
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  });
  return { open, setOpen, ref, popRef };
}

function PickerSkeleton({ mode = false }: { mode?: boolean }) {
  return (
    <div className={`picker ${mode ? 'mode-picker' : 'model-picker'}`}>
      <span className="pill pill-skeleton" role="status" aria-busy="true" aria-label={mode ? 'Загрузка режима доступа' : 'Загрузка модели'}>
        <span className="rl-skeleton" aria-hidden="true" />
      </span>
    </div>
  );
}

export interface FastState {
  state: 'off' | 'cooldown' | 'on';
  reason?: string;
}

const FAST_REASONS: Record<string, string> = {
  extra_usage_disabled: 'fast mode оплачивается как extra usage, а оно выключено в настройках аккаунта claude.ai',
  free: 'недоступен на бесплатном плане',
  preference: 'выключен в настройках Claude Code',
  network_error: 'не удалось проверить доступ (ошибка сети)',
  not_first_party: 'доступен только через API Anthropic',
  disabled_by_env: 'выключен переменной окружения',
  model_not_allowed: 'не поддерживается этой моделью',
  pending: 'проверяется…',
  unknown: 'сейчас недоступен',
};

function modelName(models: ModelInfo[], value?: string, engine: Engine = 'claude') {
  const m = findModel(models, value);
  if (!m) return modelLabel(value) || value || 'Модель';
  if (engine === 'codex') return codexModelLabel(m.value, m.displayName) || m.value;
  if (engine !== 'claude') return m.displayName || m.value;
  if (m.value === 'default') return modelLabel(m.resolvedModel) || 'По умолчанию';
  return modelLabel(m.resolvedModel) || m.displayName;
}

// ---------------------------------------------------------------------
// Model + effort: one pill, effort on a slider (like the desktop app)
// ---------------------------------------------------------------------

export function ModelEffortPicker({
  model,
  resolved,
  effort,
  onModel,
  onFork,
  onEffort,
  fast,
  fastState,
  onFast,
  engine = 'claude',
  loading = false,
  availableModels,
}: {
  model?: string;
  resolved?: string;
  effort?: EffortLevel;
  defaultEffort?: EffortLevel;
  onModel: (model: string) => void;
  onFork?: () => void;
  onEffort: (effort: EffortLevel) => void;
  /** fast mode requested */
  fast?: boolean;
  /** what the running session reports */
  fastState?: FastState;
  onFast: (on: boolean, model?: string) => void;
  /** whose models to offer; absent means Claude */
  engine?: Engine;
  loading?: boolean;
  availableModels?: ModelInfo[];
}) {
  const boot = useStore((s) => s.bootstrap);
  const models = availableModels ?? engineData(boot, engine).models;
  const { open, setOpen, ref, popRef } = usePopover();
  const [view, setView] = useState<'effort' | 'models'>('effort');
  if (loading || !boot || (!availableModels && engine === 'codex' && boot.codex?.pending) || !models.length) return <PickerSkeleton />;
  // `resolved` is the model of the last answer, so right after a model switch it is still the old one: the choice wins.
  const info = pickModel(models, model, resolved);
  // Codex without a chosen model: the levels of its default model.
  const dflt = engine !== 'claude' ? models.find((m) => m.isDefault) || models[0] : undefined;
  const levelsOf = info || dflt;
  const levels = levelsOf?.supportedEffortLevels?.length ? levelsOf.supportedEffortLevels : engine === 'codex' ? CODEX_EFFORTS : ALL_EFFORTS;
  // Models that support effort say so explicitly (older Haiku models leave the field out).
  const supportsEffort = !info || info.supportsEffort === true || Boolean(info.supportedEffortLevels?.length);
  const idx = effort ? levels.indexOf(effort) : -1;
  const name = modelName(models, model || dflt?.value, engine);
  const supportsFast = (info || dflt)?.supportsFastMode === true;
  const fastOn = Boolean(fast && supportsFast);
  // Requested, but the CLI says it can't serve it (cooldown is a temporary pause).
  const fastBlocked = fastOn && fastState?.state === 'off' && fastState.reason && fastState.reason !== 'pending' ? FAST_REASONS[fastState.reason] || fastState.reason : null;
  const fastNote = !fastOn
    ? null
    : fastBlocked
      ? `Fast mode не включился: ${fastBlocked}.`
      : fastState?.state === 'cooldown'
        ? 'Fast mode на паузе после лимита — пока обычная скорость.'
        : null;

  return (
    <div className="picker model-picker" ref={ref}>
      <button
        className={`pill${open ? ' on' : ''}`}
        onClick={() => {
          setView('effort');
          setOpen(!open);
        }}
        aria-expanded={open}
        title="Модель и effort"
      >
        {fastOn && (
          <span className={`pill-fast${fastBlocked ? ' blocked' : ''}`} title={fastBlocked ? `Fast mode не включился: ${fastBlocked}` : 'Fast mode включён'}>
            <IconBolt size={13} />
          </span>
        )}
        <span className="ellipsis">
          {name}
          {supportsEffort && effort ? <span className="pill-sub"> · {effort}</span> : null}
        </span>
        <IconChevron size={12} className="pill-chev" />
      </button>
      {open && (
        <div className="popover popover-model" ref={popRef} role="dialog" aria-label="Модель и effort">
          {view === 'effort' ? (
            <>
              <div className="effort-head">
                {supportsFast ? (
                  <button
                    className={`icon-btn fast-toggle${fastOn ? ' on' : ''}`}
                    onClick={() => onFast(!fastOn, engine === 'codex' && !model ? (info || dflt)?.value : undefined)}
                    aria-pressed={fastOn}
                    aria-label="Fast mode"
                    title={fastOn ? 'Fast mode включён — выключить' : engine === 'codex' ? 'Включить fast mode (быстрее, лимит расходуется быстрее)' : 'Включить fast mode (быстрее, оплачивается как extra usage)'}
                  >
                    {fastOn ? <IconBolt size={21} /> : <IconBoltOutline size={21} />}
                  </button>
                ) : (
                  <span className="effort-spacer" />
                )}
                <div className="effort-title">
                  <div className="effort-level">{supportsEffort ? (effort ? EFFORT_LABELS[effort] || effort : 'Effort') : 'Без effort'}</div>
                  <button className="effort-model" onClick={() => setView('models')}>
                    Сменить модель <IconChevron size={12} />
                  </button>
                </div>
                <span className="effort-spacer" />
              </div>
              {supportsEffort ? (
                <div className="effort-slider">
                  <div className="effort-track" style={{ '--f': Math.max(0, idx) / Math.max(1, levels.length - 1) } as React.CSSProperties}>
                    <div className="effort-fill" />
                    {levels.map((l, k) => (
                      <span key={l} className={`effort-dot${k <= idx ? ' on' : ''}`} style={{ '--k': k / Math.max(1, levels.length - 1) } as React.CSSProperties} />
                    ))}
                    <div className="effort-thumb" />
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={levels.length - 1}
                    step={1}
                    value={Math.max(0, idx)}
                    onChange={(e) => onEffort(levels[Number(e.target.value)])}
                    aria-label="Effort"
                    aria-valuetext={effort ? EFFORT_LABELS[effort] || effort : undefined}
                  />
                  <div className="effort-scale">
                    <span>{EFFORT_LABELS[levels[0]] || levels[0]}</span>
                    <span>{EFFORT_LABELS[levels[levels.length - 1]] || levels[levels.length - 1]}</span>
                  </div>
                </div>
              ) : (
                <p className="popover-note">Эта модель не поддерживает выбор effort.</p>
              )}
              {onFork && <button className="popover-option" onClick={() => { setOpen(false); onFork(); }}>
                <span className="option-main"><span className="option-label">Продолжить в другом движке</span>
                <span className="option-desc">Экспериментально · новая ветка с текстом чата</span></span>
              </button>}
              {fastNote && <p className={`popover-note fast-note${fastBlocked ? ' warn' : ''}`}>{fastNote}</p>}
            </>
          ) : (
            <>
              <div className="popover-title">
                <button className="icon-btn" onClick={() => setView('effort')} aria-label="Назад">
                  <IconBack size={15} />
                </button>
                Модель
              </div>
              <div className="popover-list">
                {models.map((m) => {
                  const on = m === findModel(models, model || dflt?.value);
                  return (
                    <button
                      key={m.value}
                      className={`popover-option${on ? ' on' : ''}`}
                      title={m.value}
                      onClick={() => {
                        // Fast mode can make the CLI resolve opus to a previous release.
                        const value = m.pickerValue ?? m.value;
                        if (engine === 'claude' && fast && !m.supportsFastMode) onFast(false, value);
                        else onModel(value);
                        setView('effort');
                      }}
                    >
                      <span className="option-main">
                        <span className="option-label">
                          {engine === 'claude' && m.value === 'default'
                            ? `По умолчанию · ${modelLabel(m.resolvedModel)}`
                            : engine === 'codex'
                              ? codexModelLabel(m.value, m.displayName)
                              : m.displayName}
                        </span>
                        {m.description && <span className="option-desc">{m.description}</span>}
                      </span>
                      {on && <IconCheck size={15} />}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------
// Permission mode
// ---------------------------------------------------------------------

export function ModePicker({ value, onChange, engine = 'claude', loading = false }: { value: PermissionMode; onChange: (m: PermissionMode) => void; engine?: Engine; loading?: boolean }) {
  const boot = useStore((s) => s.bootstrap);
  const modes = engineData(boot, engine).modes;
  const { open, setOpen, ref, popRef } = usePopover();
  if (loading || !boot || (engine === 'codex' && boot.codex?.pending) || !modes.length) return <PickerSkeleton mode />;
  const label = MODE_LABELS[value]?.label || value;
  const hint = (mode: PermissionMode) => {
    if (engine === 'gemini') {
      if (mode === 'bypassPermissions') return 'Turbo · все правки, команды и сеть без подтверждений';
      if (mode === 'auto') return 'Правки и команды в песочнице — автоматически. Рискованные команды требуют подтверждения.';
    }
    return MODE_LABELS[mode]?.hint;
  };
  return (
    <div className="picker mode-picker" ref={ref}>
      <button className={`pill mode-pill mode-${value}${open ? ' on' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open} title={hint(value) || 'Режим подтверждений'}>
        <IconShield size={15} />
        <span className="mode-label ellipsis">{label}</span>
      </button>
      {open && (
        <div className="popover" ref={popRef} role="dialog" aria-label="Режим подтверждений">
          <div className="popover-title">Доступ</div>
          <div className="popover-list">
            {modes.map((m) => (
              <button
                key={m}
                className={`popover-option${m === value ? ' on' : ''}`}
                onClick={() => {
                  onChange(m);
                  setOpen(false);
                }}
              >
                <span className="option-main">
                  <span className={`option-label mode-text-${m}`}>{MODE_LABELS[m]?.label || m}</span>
                  <span className="option-desc">{hint(m)}</span>
                </span>
                {m === value && <IconCheck size={15} />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------
// Context ring + prompt-cache countdown
// ---------------------------------------------------------------------

function useNow(active: boolean, every = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [active, every]);
  return now;
}

function fmtLeft(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function ContextMeter({
  tokens,
  estimate,
  model,
  cacheExpiresAt,
  cacheTtl,
  running,
  engine = 'claude',
  window,
  hasHistory = false,
  compacting = false,
  onCompact,
}: {
  tokens?: number;
  estimate?: boolean;
  model?: string;
  /** local clock */
  cacheExpiresAt?: number;
  cacheTtl?: number;
  running: boolean;
  /** Codex has no prompt-cache countdown */
  engine?: Engine;
  /** Codex: окно контекста от сервера (иначе считается по имени модели) */
  window?: number;
  hasHistory?: boolean;
  compacting?: boolean;
  onCompact?: () => Promise<boolean>;
}) {
  const { open, setOpen, ref, popRef } = usePopover();
  const now = useNow(Boolean(cacheExpiresAt) && !running);
  const codexModels = useStore((s) => s.bootstrap?.codex?.models);
  const modelInfo = findModel(codexModels || [], model) || (!model ? codexModels?.find((m) => m.isDefault) || codexModels?.[0] : undefined);
  const [millionContext, setMillionContext] = useState<boolean>();
  const [contextSaving, setContextSaving] = useState(false);
  const [contextError, setContextError] = useState('');
  const [compressing, setCompressing] = useState(false);
  const compactLock = useRef(false);
  useEffect(() => {
    if (!open || engine !== 'codex') return;
    let canceled = false;
    setMillionContext(undefined);
    setContextError('');
    api.get<{ enabled: boolean }>('/api/codex/context')
      .then((r) => { if (!canceled) setMillionContext(r.enabled); })
      .catch(() => { if (!canceled) setContextError('Не удалось прочитать настройку контекста'); });
    return () => { canceled = true; };
  }, [open, engine]);

  async function toggleContext() {
    if (millionContext === undefined || contextSaving) return;
    setContextSaving(true);
    setContextError('');
    try {
      const r = await api.post<{ enabled: boolean }>('/api/codex/context', { enabled: !millionContext });
      setMillionContext(r.enabled);
    } catch {
      setContextError('Не удалось сохранить настройку контекста');
    } finally {
      setContextSaving(false);
    }
  }
  // Codex and Gemini report the effective window for the session.
  const unknownMax = engine !== 'claude' && !window;
  const max = window || contextWindow(model);
  const pct = tokens && !unknownMax ? Math.min(1, tokens / max) : 0;
  const level = contextLevel(tokens, unknownMax ? undefined : max, engine === 'codex' ? modelInfo?.defaultContextWindow : undefined);
  const R = 9;
  const C = 2 * Math.PI * R;
  const left = cacheExpiresAt ? cacheExpiresAt - now : 0;
  const cacheState = engine !== 'claude' ? 'none' : running ? 'active' : !cacheExpiresAt ? 'none' : left > 0 ? 'alive' : 'expired';
  const meterLabel = engine === 'gemini' ? 'Контекст' : 'Контекст и кеш';
  const compactReason = compactDisabledReason({ hasHistory: hasHistory && Boolean(onCompact), running, compacting: compacting || compressing });

  async function compress() {
    if (compactReason || !onCompact || compactLock.current) return;
    compactLock.current = true;
    setCompressing(true);
    try { if (await onCompact()) setOpen(false); }
    finally { compactLock.current = false; setCompressing(false); }
  }

  return (
    <div className="picker context-picker" ref={ref}>
      <button className={`ctx-meter ${level}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={meterLabel}>
        {cacheState === 'alive' && <span className="cache-left">{fmtLeft(left)}</span>}
        {cacheState === 'expired' && <IconSnowflake size={14} className="ctx-snowflake" />}
        <span className="ctx-indicator">
          <svg width="24" height="24" viewBox="0 0 24 24" className="ctx-ring" aria-hidden="true">
            <circle cx="12" cy="12" r={R} className="ctx-ring-track" />
            {tokens && !unknownMax ? <circle cx="12" cy="12" r={R} className="ctx-ring-fill" strokeDasharray={`${Math.max(pct * C, 0.6)} ${C}`} transform="rotate(-90 12 12)" /> : null}
          </svg>
        </span>
      </button>
      {open && (
        <div className="popover popover-right ctx-pop" ref={popRef} role="dialog" aria-label={meterLabel}>
            <div className="ctx-pop-row">
              <div className={engine === 'codex' ? 'ctx-pop-head' : undefined}>
                <div className="ctx-pop-label">Контекст{estimate ? ' (оценка после сжатия)' : ''}</div>
                {engine === 'codex' && (
                  <label className="ctx-context-switch">
                    <span>1M</span>
                    <button type="button" className={`switch${millionContext ? ' on' : ''}`} role="switch"
                      aria-checked={millionContext === true} aria-label="Контекст 1 млн токенов"
                      disabled={millionContext === undefined || contextSaving} onClick={() => void toggleContext()}>
                      <span />
                    </button>
                  </label>
                )}
              </div>
              <div className="ctx-pop-value">{tokens !== undefined ? <>{estimate ? '≈ ' : ''}{unknownMax ? `${compact(tokens)} токенов` : `${compact(tokens)} из ${compact(max)} · ${Math.round(pct * 100)}%`}</> : 'Ещё нет данных'}</div>
              {tokens !== undefined && !unknownMax && <div className="ctx-bar"><div className={level} style={{ width: `${pct * 100}%` }} /></div>}
              {engine === 'gemini' && tokens !== undefined && !unknownMax && <div className="popover-note">Осталось {compact(Math.max(0, max - tokens))} токенов</div>}
              {engine === 'codex' && contextError && <div className="popover-note" role="alert">{contextError}</div>}
            </div>
          {engine === 'claude' && (cacheState === 'expired' ? <div className="ctx-cache-expired">
            <IconSnowflake size={15} />
            <div>
              <div className="ctx-cache-title">Кеш истёк</div>
              <div className="ctx-cache-note">История сохранена. Следующее сообщение обновит кеш.</div>
            </div>
          </div> : <div className="ctx-pop-row">
            <div className="ctx-pop-label">Кеш промпта{cacheTtl ? ` · живёт ${cacheTtl >= 3600 ? '1 час' : `${Math.round(cacheTtl / 60)} мин`}` : ''}</div>
            <div className="ctx-pop-value">
              {cacheState === 'active'
                ? 'Обновляется, пока Claude работает'
                : cacheState === 'alive'
                  ? `Истекает через ${fmtLeft(left)}`
                  : 'Нет данных'}
            </div>
          </div>)}
          <button className="ctx-compact" disabled={Boolean(compactReason)} title={compactReason || 'Сжать контекст'} onClick={() => void compress()}>
            {compacting || compressing ? <span className="spinner" /> : <IconCompact size={17} />}
            {compacting || compressing ? 'Сжимаю…' : 'Сжать контекст'}
          </button>
        </div>
      )}
    </div>
  );
}
