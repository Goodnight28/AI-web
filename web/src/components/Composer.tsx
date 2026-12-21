import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../lib/api';
import { isInlineImage, MAX_ATTACHMENTS } from '../lib/attachments';
import { bytes, ENGINE_NAMES, uuid } from '../lib/format';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Engine, SlashCommand } from '../lib/types';
import { startRecording, transcribe, useTranscribing, warmUp, type Recording } from '../lib/voice';
import { joinText, VoiceSessionError } from '../lib/voice-session';
import { readDraft, useDraft, writeDraft } from '../lib/drafts';
import type { DraftQuote } from '../lib/quotes';
import { IconAttach, IconFile, IconMic, IconReply, IconSend, IconStopLarge, IconX } from './icons';
import type { GoalPatch } from '../lib/goal';
import { GoalControl, GoalEditorHeader, GoalError, type GoalController } from './GoalControl';
import { VoiceWave } from './VoiceWave';

interface Attachment {
  id: string;
  file: File;
  preview?: string; // object URL
}

export const LOCAL_COMMANDS: SlashCommand[] = [
  { name: 'new', description: 'Новый чат (в той же папке или указанной)', argumentHint: '[путь]' },
  { name: 'clear', description: 'Начать новый чат в этой папке', argumentHint: '' },
  { name: 'model', description: 'Сменить модель', argumentHint: '<opus|sonnet|haiku|…>' },
  { name: 'effort', description: 'Сменить effort', argumentHint: '<low|medium|high|xhigh|max>' },
  { name: 'mode', description: 'Режим подтверждений', argumentHint: '<bypass|default|acceptEdits|plan>' },
  { name: 'stop', description: 'Остановить текущий ответ', argumentHint: '' },
  { name: 'archive', description: 'Отправить чат в архив', argumentHint: '' },
  { name: 'unarchive', description: 'Вернуть чат из архива', argumentHint: '' },
  { name: 'rename', description: 'Переименовать чат', argumentHint: '<название>' },
  { name: 'help', description: 'Список команд', argumentHint: '' },
];

const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
const queueKey = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform) ? '⌘Enter' : 'Ctrl+Enter';
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 12; // px a finger may drift during the hold

function QuoteCommentInput({
  quoteId,
  value,
  disabled,
  onChange,
  onKeyDown,
  onPaste,
  registerRef,
}: {
  quoteId: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: React.ClipboardEvent) => void;
  registerRef: (id: string, el: HTMLTextAreaElement | null) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(el.scrollHeight, 120);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden';
  }, [value]);

  return (
    <textarea
      ref={(el) => {
        ref.current = el;
        registerRef(quoteId, el);
      }}
      className="composer-quote-input"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      placeholder="Комментарий к цитате…"
      aria-label="Комментарий к цитате"
      rows={1}
      spellCheck
    />
  );
}

export function Composer({
  onSend,
  onStop,
  running,
  hasQueue = false,
  commands,
  onNeedCommands,
  draftKey,
  placeholder = 'Сообщение… «/» — команды',
  notice,
  autoFocus,
  controls,
  meter,
  goal,
  onCreateGoal,
  mac,
  engine,
  quotes,
  onChangeQuoteComment,
  onRemoveQuote,
  inputRef,
  quoteInputRefs,
  submitRef,
}: {
  /** `queue`: wait for the end of the current turn instead of joining it */
  onSend: (text: string, files: File[], queue?: boolean, quotesOverride?: DraftQuote[]) => Promise<boolean>;
  onStop?: () => void;
  running: boolean;
  hasQueue?: boolean;
  commands: SlashCommand[];
  onNeedCommands?: () => void;
  draftKey?: string;
  placeholder?: string;
  notice?: React.ReactNode;
  autoFocus?: boolean;
  /** model / effort / mode pickers, left side of the bar */
  controls?: React.ReactNode;
  /** context + cache indicator, left of the stop / send buttons */
  meter?: React.ReactNode;
  goal?: GoalController;
  onCreateGoal?: (patch: GoalPatch) => Promise<boolean>;
  mac?: boolean;
  engine?: Engine;
  quotes?: DraftQuote[];
  onChangeQuoteComment?: (id: string, comment: string) => void;
  onRemoveQuote?: (id: string) => void;
  inputRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
  quoteInputRefs?: React.MutableRefObject<Map<string, HTMLTextAreaElement>>;
  submitRef?: React.MutableRefObject<((opts?: { queue?: boolean; quotesOverride?: DraftQuote[] }) => Promise<boolean>) | null>;
}) {
  const [text, setText] = useDraft(draftKey);
  const goalDraft = goal?.draft;
  const inputText = goalDraft ? goalDraft.objective : text;
  function setInputText(value: string) {
    if (goalDraft) goal!.setDraft(d => d && { ...d, objective: value });
    else setText(value);
  }
  const voiceGoal = useRef<{ control: GoalController; key: number } | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const maxMB = mac ? 10 : 20;
  const maxBytes = maxMB * 1024 * 1024;
  const attachmentBytes = attachments.reduce((sum, item) => sum + item.file.size, 0);
  const attachmentsTooLarge = attachmentBytes > maxBytes;
  const previews = useRef(new Set<string>());
  const [sel, setSel] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendMenu, setSendMenu] = useState(false);
  const press = useRef<{ timer?: number; suppressUntil: number; x: number; y: number }>({ suppressUntil: 0, x: 0, y: 0 });
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const voiceAvailable = useStore((s) => Boolean(s.bootstrap?.voice));
  const busySendMode = useStore((s) => s.busySendMode);
  const defaultQueue = busySendMode === 'queue';
  const agentName = engine ? ENGINE_NAMES[engine] : 'Агент';
  const steerHint = engine === 'gemini' ? 'прервёт текущий шаг и сразу передаст сообщение' : `${agentName} учтёт на ближайшей паузе`;
  const [voiceState, setVoice] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle');
  const transcribing = useTranscribing(draftKey);
  const voice = transcribing ? 'transcribing' : voiceState;
  const rec = useRef<Recording | null>(null);
  const mounted = useRef(false);
  const keyRef = useRef(draftKey);
  keyRef.current = draftKey;

  // a recording belongs to the chat it was started in
  useEffect(() => {
    rec.current?.cancel();
    rec.current = null;
    setVoice('idle');
  }, [draftKey]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      rec.current?.cancel();
      rec.current = null;
    };
  }, []);

  useEffect(() => {
    setSendMenu(false);
  }, [draftKey]);
  useEffect(() => {
    const urls = previews.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);
  useEffect(() => () => window.clearTimeout(press.current.timer), []);

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [inputText]);

  useEffect(() => {
    if (goalDraft) {
      ta.current?.setSelectionRange(inputText.length, inputText.length);
      setSendMenu(false);
      press.current.suppressUntil = 0;
      window.clearTimeout(press.current.timer);
    }
  }, [goalDraft?.key]);

  useEffect(() => {
    if (autoFocus && !coarse) ta.current?.focus();
  }, [autoFocus, draftKey]);

  const hasQuotes = Boolean(!goalDraft && quotes && quotes.length > 0);
  const hasQuoteComments = Boolean(hasQuotes && quotes!.some((q) => Boolean(q.comment?.trim())));
  const slashQuery = goalDraft || hasQuotes ? undefined : /^\/(\S*)$/.exec(text)?.[1];
  const suggestions = useMemo(() => {
    if (slashQuery === undefined || dismissedFor === text) return [];
    const q = slashQuery.toLowerCase();
    const seen = new Set<string>();
    const all = [...LOCAL_COMMANDS, ...commands].filter((c) => {
      if (seen.has(c.name)) return false;
      seen.add(c.name);
      return c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.includes(q));
    });
    return all.sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q))).slice(0, 50);
  }, [slashQuery, commands, dismissedFor, text]);

  useEffect(() => {
    if (slashQuery !== undefined) onNeedCommands?.();
    setSel(0);
  }, [slashQuery !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  function complete(c: SlashCommand) {
    setText(`/${c.name}${c.argumentHint ? ' ' : ''}`);
    setDismissedFor(null);
    ta.current?.focus();
  }

  async function startVoice() {
    if (voice !== 'idle') return;
    const key = keyRef.current;
    setVoice('starting');
    voiceGoal.current = goalDraft ? { control: goal!, key: goalDraft.key } : null;
    warmUp();
    try {
      const recording = await startRecording(() => void stopVoice());
      if (!mounted.current || key !== keyRef.current) { recording.cancel(); return; }
      rec.current = recording;
      setVoice('recording');
    } catch (err) {
      setVoice('idle');
      toast((err as Error).message, 'error');
    }
  }

  async function stopVoice() {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    const key = keyRef.current;
    const target = voiceGoal.current;
    const tail = r.stop();
    setVoice('transcribing');
    const insert = (said: string) => {
      if (!target && key) writeDraft(key, joinText(readDraft(key), said));
      if (mounted.current && key === keyRef.current) {
        if (target) target.control.setDraft(d => d?.key === target.key ? { ...d, objective: joinText(d.objective, said) } : d);
        else if (!key) setText(prev => joinText(prev, said));
        if (!coarse) ta.current?.focus();
      }
    };
    try {
      const said = await transcribe(r.session, tail, key);
      if (!said) toast('Речь не распознана');
      else insert(said);
    } catch (err) {
      if (err instanceof VoiceSessionError && err.partial) insert(err.partial); // what was recognized before the failure is not lost
      const cause = err instanceof VoiceSessionError ? err.cause : err;
      toast(cause instanceof ApiError ? cause.message : 'Не удалось распознать речь', 'error');
    } finally {
      if (mounted.current && key === keyRef.current) setVoice('idle');
    }
  }

  async function submit(queue = defaultQueue, quotesOverride?: DraftQuote[]): Promise<boolean> {
    const t = inputText.trim();
    if (goalDraft) {
      if (!t || sending || goal!.saving || voice !== 'idle') return false;
      setSending(true);
      try {
        await goal!.submit(onCreateGoal);
        return true;
      } finally {
        setSending(false);
      }
    }
    const effectiveQuotes = quotesOverride ?? quotes;
    const effectiveHasQuoteComments = Boolean(effectiveQuotes && effectiveQuotes.some((q) => Boolean(q.comment?.trim())));
    if ((!t && !effectiveHasQuoteComments && !attachments.length) || attachmentsTooLarge || sending || voice === 'starting' || voice === 'recording') {
      return false;
    }
    setSending(true);
    try {
      const ok = await onSend(t, attachments.map((item) => item.file), Boolean(queue && (running || hasQueue)), quotesOverride);
      if (ok) {
        setText('');
        previews.current.forEach((url) => URL.revokeObjectURL(url));
        previews.current.clear();
        setAttachments([]);
      }
      return ok;
    } finally {
      setSending(false);
    }
  }

  if (submitRef) submitRef.current = (opts) => submit(opts?.queue ?? defaultQueue, opts?.quotesOverride);
  useEffect(() => () => { if (submitRef) submitRef.current = null; }, [submitRef]);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (suggestions.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSel((sel + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((sel - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && suggestions[sel] && `/${suggestions[sel].name}` !== text)) {
        e.preventDefault();
        complete(suggestions[sel]);
        return;
      }
      if (e.key === 'Escape') {
        setDismissedFor(text);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const alt = e.metaKey || e.ctrlKey;
      void submit(alt ? !defaultQueue : defaultQueue);
    }
    if (e.key === 'Escape' && goalDraft) { e.preventDefault(); goal!.cancel(); return; }
    if (e.key === 'Escape' && running && onStop && voice !== 'recording') onStop();
  }

  // Touch screens have no shortcut: a long press on send opens the choice. A tap sends at once.
  // Touch events on mobile (iOS cancels pointer on hold) and mouse hold on desktop both work.
  function startHoldTimer(x: number, y: number) {
    if (goalDraft) return;
    window.clearTimeout(press.current.timer);
    press.current.x = x;
    press.current.y = y;
    press.current.timer = window.setTimeout(() => {
      press.current.suppressUntil = Date.now() + 600;
      setSendMenu(true);
    }, LONG_PRESS_MS);
  }

  function holdStart(e: React.TouchEvent) {
    startHoldTimer(e.touches[0]?.clientX ?? 0, e.touches[0]?.clientY ?? 0);
  }

  function holdMouseDown(e: React.MouseEvent) {
    // Keep focus on the textarea so mobile/desktop keyboards and selections never collapse before click.
    e.preventDefault();
    if (e.button === 0) startHoldTimer(e.clientX, e.clientY);
  }

  function holdMove(e: React.TouchEvent) {
    const t = e.touches[0];
    if (t && Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > LONG_PRESS_SLOP) holdEnd();
  }

  function holdEnd() {
    window.clearTimeout(press.current.timer);
  }

  function closeSendMenu() {
    press.current.suppressUntil = 0;
    setSendMenu(false);
  }

  function chooseSend(queue: boolean) {
    closeSendMenu();
    void submit(queue);
  }

  function addFiles(files: FileList | File[]) {
    if (goalDraft || sending) return;
    const out: Attachment[] = [];
    let size = attachmentBytes;
    let sizeExceeded = false;
    for (const file of Array.from(files)) {
      if (attachments.length + out.length >= MAX_ATTACHMENTS) {
        toast('К сообщению можно прикрепить до 8 файлов', 'error');
        break;
      }
      if (size + file.size > maxBytes) {
        sizeExceeded = true;
        continue;
      }
      size += file.size;
      const preview = isInlineImage(file) ? URL.createObjectURL(file) : undefined;
      if (preview) previews.current.add(preview);
      out.push({ id: uuid(), file, preview });
    }
    if (sizeExceeded) toast(`Общий размер вложений — до ${maxMB} МБ`, 'error');
    if (out.length) setAttachments([...attachments, ...out]);
  }

  function onPaste(e: React.ClipboardEvent) {
    if (e.clipboardData.files.length && !goalDraft) {
      e.preventDefault();
      addFiles(e.clipboardData.files);
    }
  }

  function onQuoteKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      void submit(defaultQueue);
      return;
    }
    if (!e.shiftKey && !coarse) {
      e.preventDefault();
      const input = ta.current;
      if (input) {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
    }
  }

  function registerQuoteRef(id: string, el: HTMLTextAreaElement | null) {
    if (!quoteInputRefs) return;
    if (el) quoteInputRefs.current.set(id, el);
    else quoteInputRefs.current.delete(id);
  }

  const hasContent = Boolean(inputText.trim()) || hasQuoteComments || (!goalDraft && attachments.length > 0);

  return (
    <div
      className="composer-wrap"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {notice}
      {goal && <GoalError control={goal} />}
      {suggestions.length > 0 && (
        <div className="slash-menu" role="listbox">
          {suggestions.map((c, k) => (
            <button
              key={c.name}
              role="option"
              aria-selected={k === sel}
              className={`slash-item${k === sel ? ' on' : ''}`}
              onMouseEnter={() => setSel(k)}
              onMouseDown={(e) => {
                e.preventDefault();
                complete(c);
              }}
            >
              <span className="slash-name">/{c.name}</span>
              {c.argumentHint && <span className="slash-hint">{c.argumentHint}</span>}
              <span className="slash-desc ellipsis">{c.description}</span>
            </button>
          ))}
        </div>
      )}
      <div className={`composer${goalDraft ? ' composer-goal' : ''}`}>
        {goal && <GoalEditorHeader control={goal} />}
        {hasQuotes && (
          <div className="composer-quotes" role="region" aria-label="Цитируемые фрагменты">
            {quotes!.map((q) => (
              <div key={q.id} className="composer-quote">
                <div className="composer-quote-head" title={q.text}>
                  <span className="composer-quote-icon" aria-hidden="true">
                    <IconReply size={13} />
                  </span>
                  <span className="composer-quote-text">{q.text}</span>
                  <button
                    type="button"
                    className="icon-btn tiny composer-quote-remove"
                    disabled={sending}
                    onClick={() => onRemoveQuote?.(q.id)}
                    aria-label="Убрать цитату"
                    title="Убрать цитату"
                  >
                    <IconX size={13} />
                  </button>
                </div>
                <QuoteCommentInput
                  quoteId={q.id}
                  value={q.comment || ''}
                  disabled={sending}
                  onChange={(value) => onChangeQuoteComment?.(q.id, value)}
                  onKeyDown={onQuoteKeyDown}
                  onPaste={onPaste}
                  registerRef={registerQuoteRef}
                />
              </div>
            ))}
          </div>
        )}
        {!goalDraft && attachments.length > 0 && (
          <div className="attachments">
            {attachments.map(({ id, file, preview }) => (
              <div key={id} className={preview ? 'attachment' : 'attachment attachment-file'} title={file.name}>
                {preview ? <img src={preview} alt={file.name} /> : (
                  <>
                    <IconFile size={16} />
                    <span className="attachment-label">
                      <span className="ellipsis">{file.name}</span>
                      <span className="attachment-size">{bytes(file.size)}</span>
                    </span>
                  </>
                )}
                <button
                  className={preview ? 'attachment-x' : 'icon-btn attachment-remove'}
                  disabled={sending}
                  onClick={() => {
                    if (preview) {
                      URL.revokeObjectURL(preview);
                      previews.current.delete(preview);
                    }
                    setAttachments((items) => items.filter((item) => item.id !== id));
                  }}
                  aria-label={`Убрать «${file.name}»`}
                >
                  <IconX size={preview ? 11 : 14} />
                </button>
              </div>
            ))}
          </div>
        )}
        {!goalDraft && attachmentsTooLarge && (
          <div className="attachment-error" role="status">Общий размер вложений — до {maxMB} МБ</div>
        )}
        <textarea
          ref={(el) => {
            ta.current = el;
            if (goal) goal.inputRef.current = el;
            if (inputRef) inputRef.current = el;
          }}
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          aria-label={goalDraft ? 'Текст цели' : undefined}
          maxLength={goalDraft ? 16000 : undefined}
          readOnly={Boolean(goalDraft && (sending || goal?.saving))}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={goalDraft ? 'Какого результата нужно достичь?' : hasQuotes ? 'Общий комментарий…' : placeholder}
          rows={1}
          spellCheck
        />
        <div className="composer-bar">
          <button className="icon-btn composer-attach" disabled={Boolean(goalDraft) || sending} onClick={() => fileInput.current?.click()} aria-label="Прикрепить файлы" title="Прикрепить файлы">
            <IconAttach size={18} />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <div className="composer-controls">{controls}</div>
          {goal && <GoalControl control={goal} />}
          {voice === 'recording' && rec.current ? <VoiceWave rec={rec.current} /> : <span className="composer-spacer" />}
          {meter}
          <div className="composer-actions">
          {voiceAvailable &&
            (voice === 'recording' ? (
              <button className="mic-btn recording" onClick={() => void stopVoice()} title="Закончить запись" aria-label="Закончить запись">
                <IconStopLarge size={24} />
              </button>
            ) : (
              <button
                className={`mic-btn${hasContent || running ? '' : ' primary'}`}
                onClick={() => void startVoice()}
                disabled={voice !== 'idle' || Boolean(goalDraft && goal?.saving)}
                title="Голосовой ввод"
                aria-label="Голосовой ввод"
              >
                {voice === 'idle' ? <IconMic size={18} /> : <span className="spinner" />}
              </button>
            ))}
          {voice !== 'recording' && running && onStop && (
            <button
              type="button"
              className="send-btn stop"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onStop}
              title="Остановить (Esc)"
              aria-label="Остановить"
            >
              <IconStopLarge size={24} />
            </button>
          )}
          {voice !== 'recording' && (hasContent || (!running && !voiceAvailable)) && (
            <span className="send-wrap">
              <button
                type="button"
                className="send-btn"
                onMouseDown={holdMouseDown}
                onMouseUp={holdEnd}
                onMouseLeave={holdEnd}
                onClick={() => {
                  if (sendMenu || Date.now() < press.current.suppressUntil) {
                    press.current.suppressUntil = 0;
                    return;
                  }
                  void submit();
                }}
                onTouchStart={holdStart}
                onTouchMove={holdMove}
                onTouchEnd={holdEnd}
                onTouchCancel={holdEnd}
                onContextMenu={(e) => {
                  // Android reports a long press this way; desktop right-click also opens the menu
                  e.preventDefault();
                  if (goalDraft) return;
                  window.clearTimeout(press.current.timer);
                  press.current.suppressUntil = Date.now() + 400;
                  setSendMenu(true);
                }}
                disabled={sending || (goalDraft ? goal?.saving || voice !== 'idle' : attachmentsTooLarge) || !hasContent}
                aria-label={goalDraft ? goalDraft.editing ? 'Сохранить цель' : 'Запустить цель' : running ? (defaultQueue ? 'В очередь' : 'Отправить сразу') : 'Отправить'}
                title={coarse ? undefined : goalDraft ? goalDraft.editing ? 'Сохранить цель' : 'Запустить цель' : running ? (defaultQueue ? `В очередь (Enter) · сразу скорректировать — ${queueKey}` : `Сразу скорректировать (Enter) · в очередь — ${queueKey}`) : 'Отправить (Enter) · перенос — Shift+Enter'}
              >
                {sending && !goalDraft ? <span className="spinner" /> : <IconSend size={18} />}
              </button>
              {sendMenu && (
                <>
                  <div
                    className="send-menu-scrim"
                    // touchend + preventDefault: the tap that closes the menu must not click what is under it;
                    // the touch that opened it ends on the button, so it never reaches the scrim
                    onTouchEnd={(e) => {
                      e.preventDefault();
                      closeSendMenu();
                    }}
                    onPointerDown={(e) => e.pointerType === 'mouse' && closeSendMenu()}
                  />
                  <div className="send-menu" role="menu">
                    {running ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onMouseDown={(e) => e.preventDefault()}
                          onTouchEnd={(e) => {
                            e.preventDefault();
                            chooseSend(false);
                          }}
                          onClick={() => chooseSend(false)}
                        >
                          Сразу скорректировать{!defaultQueue ? ' · по умолчанию' : ''}
                          <span>{steerHint}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onMouseDown={(e) => e.preventDefault()}
                          onTouchEnd={(e) => {
                            e.preventDefault();
                            chooseSend(true);
                          }}
                          onClick={() => chooseSend(true)}
                        >
                          В очередь{defaultQueue ? ' · по умолчанию' : ''}
                          <span>уйдёт после завершения ответа</span>
                        </button>
                      </>
                    ) : hasQueue ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onMouseDown={(e) => e.preventDefault()}
                          onTouchEnd={(e) => {
                            e.preventDefault();
                            chooseSend(false);
                          }}
                          onClick={() => chooseSend(false)}
                        >
                          Отправить сейчас
                          <span>отправит это сообщение и снимет очередь с паузы</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onMouseDown={(e) => e.preventDefault()}
                          onTouchEnd={(e) => {
                            e.preventDefault();
                            chooseSend(true);
                          }}
                          onClick={() => chooseSend(true)}
                        >
                          В конец очереди
                          <span>добавит в приостановленную очередь без запуска</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onMouseDown={(e) => e.preventDefault()}
                        onTouchEnd={(e) => {
                          e.preventDefault();
                          chooseSend(false);
                        }}
                        onClick={() => chooseSend(false)}
                      >
                        Отправить
                        <span>{agentName} сейчас свободен — очередь не нужна</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </span>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}
