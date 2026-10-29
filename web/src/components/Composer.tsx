import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../lib/api';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { SlashCommand } from '../lib/types';
import { startRecording, transcribe, useTranscribing, warmUp, type Recording } from '../lib/voice';
import { readDraft, useDraft, writeDraft } from '../lib/drafts';
import { IconImage, IconMic, IconSend, IconStopLarge, IconX } from './icons';
import type { GoalPatch } from '../lib/goal';
import { GoalControl, GoalEditorHeader, GoalError, type GoalController } from './GoalControl';
import { VoiceWave } from './VoiceWave';

export interface Attachment {
  id: string;
  mediaType: string;
  data: string; // base64
  preview: string; // object URL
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
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function joinText(a: string, b: string) {
  return a && !/\s$/.test(a) ? `${a} ${b}` : a + b;
}

async function fileToAttachment(file: File): Promise<Attachment | null> {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > MAX_IMAGE_BYTES) return null;
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = reject;
    r.readAsDataURL(file);
  });
  return { id: Math.random().toString(36).slice(2), mediaType: file.type, data, preview: URL.createObjectURL(file) };
}

export function Composer({
  onSend,
  onStop,
  running,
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
}: {
  /** `queue`: wait for the end of the current turn instead of joining it */
  onSend: (text: string, images: Attachment[], queue?: boolean) => Promise<boolean>;
  onStop?: () => void;
  running: boolean;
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
}) {
  const [text, setText] = useDraft(draftKey);
  const goalDraft = goal?.draft;
  const inputText = goalDraft ? goalDraft.objective : text;
  function setInputText(value: string) {
    if (goalDraft) goal!.setDraft(d => d && { ...d, objective: value });
    else setText(value);
  }
  const voiceGoal = useRef<{ control: GoalController; key: number } | null>(null);
  const [images, setImages] = useState<Attachment[]>([]);
  const [sel, setSel] = useState(0);
  const [sending, setSending] = useState(false);
  const [sendMenu, setSendMenu] = useState(false);
  const press = useRef<{ timer?: number; fired: boolean; x: number; y: number }>({ fired: false, x: 0, y: 0 });
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const voiceAvailable = useStore((s) => Boolean(s.bootstrap?.voice));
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
      press.current.fired = false;
      window.clearTimeout(press.current.timer);
    }
  }, [goalDraft?.key]);

  useEffect(() => {
    if (autoFocus && !coarse) ta.current?.focus();
  }, [autoFocus, draftKey]);

  const slashQuery = goalDraft ? undefined : /^\/(\S*)$/.exec(text)?.[1];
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
    const pcm = r.stop();
    setVoice('transcribing');
    try {
      const said = await transcribe(pcm, key);
      if (!said) toast('Речь не распознана');
      else {
        if (!target && key) writeDraft(key, joinText(readDraft(key), said));
        if (mounted.current && key === keyRef.current) {
          if (target) target.control.setDraft(d => d?.key === target.key ? { ...d, objective: joinText(d.objective, said) } : d);
          else if (!key) setText(prev => joinText(prev, said));
          if (!coarse) ta.current?.focus();
        }
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Не удалось распознать речь', 'error');
    } finally {
      if (mounted.current && key === keyRef.current) setVoice('idle');
    }
  }

  async function submit(queue = false) {
    const t = inputText.trim();
    if (goalDraft) {
      if (!t || sending || goal!.saving || voice !== 'idle') return;
      setSending(true);
      try { await goal!.submit(onCreateGoal); }
      finally { setSending(false); }
      return;
    }
    if ((!t && !images.length) || sending || voice === 'starting' || voice === 'recording') return;
    setSending(true);
    try {
      const ok = await onSend(t, images, queue && running);
      if (ok) {
        setText('');
        images.forEach((i) => URL.revokeObjectURL(i.preview));
        setImages([]);
      }
    } finally {
      setSending(false);
    }
  }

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
      void submit(e.metaKey || e.ctrlKey);
    }
    if (e.key === 'Escape' && goalDraft) { e.preventDefault(); goal!.cancel(); return; }
    if (e.key === 'Escape' && running && onStop && voice !== 'recording') onStop();
  }

  // Touch screens have no shortcut: a long press on send opens the choice. A tap sends at once.
  // Touch events, not pointer events: iOS cancels a pointer when the hold turns into a system gesture.
  function holdStart(e: React.TouchEvent) {
    if (goalDraft) return;
    press.current.fired = false;
    window.clearTimeout(press.current.timer);
    press.current.x = e.touches[0]?.clientX ?? 0;
    press.current.y = e.touches[0]?.clientY ?? 0;
    press.current.timer = window.setTimeout(() => {
      press.current.fired = true;
      setSendMenu(true);
    }, LONG_PRESS_MS);
  }

  function holdMove(e: React.TouchEvent) {
    const t = e.touches[0];
    if (t && Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > LONG_PRESS_SLOP) holdEnd();
  }

  function holdEnd() {
    window.clearTimeout(press.current.timer);
  }

  function chooseSend(queue: boolean) {
    setSendMenu(false);
    void submit(queue);
  }

  async function addFiles(files: FileList | File[]) {
    const out: Attachment[] = [];
    for (const f of Array.from(files).slice(0, 8)) {
      const a = await fileToAttachment(f);
      if (a) out.push(a);
    }
    if (out.length) setImages((prev) => [...prev, ...out].slice(0, 8));
  }

  function onPaste(e: React.ClipboardEvent) {
    const files = Array.from(e.clipboardData.files || []).filter((f) => f.type.startsWith('image/'));
    if (files.length) {
      e.preventDefault();
      if (goalDraft) return;
      void addFiles(files);
    }
  }

  const hasContent = Boolean(inputText.trim()) || (!goalDraft && images.length > 0);

  return (
    <div
      className="composer-wrap"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!goalDraft && e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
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
        {!goalDraft && images.length > 0 && (
          <div className="attachments">
            {images.map((img) => (
              <div key={img.id} className="attachment">
                <img src={img.preview} alt="" />
                <button
                  className="attachment-x"
                  onClick={() => {
                    URL.revokeObjectURL(img.preview);
                    setImages(images.filter((i) => i.id !== img.id));
                  }}
                  aria-label="Убрать"
                >
                  <IconX size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={el => { ta.current = el; if (goal) goal.inputRef.current = el; }}
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          aria-label={goalDraft ? 'Текст цели' : undefined}
          maxLength={goalDraft ? 16000 : undefined}
          readOnly={Boolean(goalDraft && (sending || goal?.saving))}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={goalDraft ? 'Какого результата нужно достичь?' : placeholder}
          rows={1}
          spellCheck
        />
        <div className="composer-bar">
          <button className="icon-btn composer-attach" disabled={Boolean(goalDraft)} onClick={() => fileInput.current?.click()} aria-label="Прикрепить изображение" title="Прикрепить изображение">
            <IconImage />
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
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
            <button className="send-btn stop" onClick={onStop} title="Остановить (Esc)" aria-label="Остановить">
              <IconStopLarge size={24} />
            </button>
          )}
          {voice !== 'recording' && (hasContent || (!running && !voiceAvailable)) && (
            <span className="send-wrap">
              <button
                className="send-btn"
                onClick={() => {
                  if (press.current.fired) press.current.fired = false;
                  else void submit();
                }}
                onTouchStart={holdStart}
                onTouchMove={holdMove}
                onTouchEnd={holdEnd}
                onTouchCancel={holdEnd}
                onContextMenu={(e) => {
                  // Android reports a long press this way
                  e.preventDefault();
                  if (goalDraft) return;
                  if (!press.current.fired) {
                    press.current.fired = true;
                    setSendMenu(true);
                  }
                }}
                disabled={sending || Boolean(goalDraft && (goal?.saving || voice !== 'idle')) || !hasContent}
                aria-label={goalDraft ? goalDraft.editing ? 'Сохранить цель' : 'Запустить цель' : running ? 'Отправить сразу' : 'Отправить'}
                title={coarse ? undefined : goalDraft ? goalDraft.editing ? 'Сохранить цель' : 'Запустить цель' : running ? `Отправить сразу (Enter) · в очередь — ${queueKey}` : 'Отправить (Enter) · перенос — Shift+Enter'}
              >
                <IconSend size={18} />
              </button>
              {sendMenu && (
                <>
                  <div
                    className="send-menu-scrim"
                    // touchend + preventDefault: the tap that closes the menu must not click what is under it;
                    // the touch that opened it ends on the button, so it never reaches the scrim
                    onTouchEnd={(e) => {
                      e.preventDefault();
                      setSendMenu(false);
                    }}
                    onPointerDown={(e) => e.pointerType === 'mouse' && setSendMenu(false)}
                  />
                  <div className="send-menu" role="menu">
                    {running ? (
                      <>
                        <button role="menuitem" onClick={() => chooseSend(false)}>
                          Отправить сразу
                          <span>Claude увидит на ближайшей паузе</span>
                        </button>
                        <button role="menuitem" onClick={() => chooseSend(true)}>
                          В очередь
                          <span>уйдёт после конца ответа</span>
                        </button>
                      </>
                    ) : (
                      <button role="menuitem" onClick={() => chooseSend(false)}>
                        Отправить
                        <span>Claude сейчас свободен — очередь не нужна</span>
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
