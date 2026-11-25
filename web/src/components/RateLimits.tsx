import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useStore } from '../lib/store';
import { navigate, useRoute } from '../lib/router';
import { fmtDateTime, fmtTime } from '../lib/format';
import type { CodexWindow, RateLimits } from '../lib/types';
import { IconClaude, IconOpenAI, IconSparkle } from './icons';

type GeminiLimits = Required<Pick<RateLimits, 'fiveHour' | 'sevenDay' | 'at'>>;

function severity(p: number) {
  return p >= 90 ? 'crit' : p >= 70 ? 'warn' : 'ok';
}

function resetText(ms?: number) {
  if (!ms) return '';
  const sameDay = new Date(ms).toDateString() === new Date().toDateString();
  return sameDay ? fmtTime(ms) : fmtDateTime(ms);
}

export function Meter({ label, value, resetsAt, sub, big }: { label: string; value: number; resetsAt?: number; sub?: string; big?: boolean }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div className={`meter${big ? ' meter-big' : ''}`}>
      <div className="meter-head">
        <span>{label}</span>
        <span className="meter-value">{v}%</span>
      </div>
      <div className="meter-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v} aria-label={label}>
        <div className={`meter-fill ${severity(v)}`} style={{ width: `${Math.max(v, 1)}%` }} />
      </div>
      {resetsAt ? <div className="meter-sub">{resetText(resetsAt)}</div> : sub ? <div className="meter-sub">{sub}</div> : null}
    </div>
  );
}

export function MeterSkeleton({ label, withDate = true }: { label?: string; withDate?: boolean }) {
  return (
    <div className="meter meter-skeleton" aria-hidden="true">
      <div className="meter-head">
        {label ? <span>{label}</span> : <span className="rl-skeleton rl-skeleton-label" />}
        <span className="rl-skeleton rl-skeleton-value" />
      </div>
      <div className="meter-track rl-skeleton" />
      {withDate && <div className="meter-sub"><span className="rl-skeleton rl-skeleton-date" /></div>}
    </div>
  );
}

/** Подпись окна лимита Codex по его длительности. */
export function windowLabel(minutes?: number): string {
  if (!minutes) return 'Окно';
  if (minutes % 10080 === 0) return minutes === 10080 ? 'Неделя' : `${minutes / 10080} нед.`;
  if (minutes % 1440 === 0) return minutes === 1440 ? 'Сутки' : `${minutes / 1440} дн.`;
  if (minutes % 60 === 0) return `${minutes / 60} ч`;
  return `${minutes} мин`;
}

function GeminiQuotaMini() {
  const account = useStore((s) => s.bootstrap?.gemini);
  const [limits, setLimits] = useState<GeminiLimits | null>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setLimits(undefined);
    async function refresh() {
      try {
        const result = await api.get<{ limits: GeminiLimits | null }>('/api/gemini/limits', controller.signal);
        if (!controller.signal.aborted) setLimits(result.limits ?? null);
      } catch {
        if (!controller.signal.aborted) setLimits(null);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 5 * 60_000);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [account]);

  return <div className="rl-service" role="group" aria-label="Лимиты Gemini" aria-busy={limits === undefined}
    title={limits ? `Лимиты Gemini · обновлено в ${fmtTime(limits.at)}` : 'Лимиты Gemini'}>
    <span className="rl-mark rl-mark-gemini" role="img" aria-label="Gemini"><IconSparkle size={24} /></span>
    {limits === null ? <span className="rl-quota-unavailable">Квоты недоступны</span> : <div className="rl-windows">
      {limits ? <>
        <Meter label="5 часов" value={limits.fiveHour.utilization} resetsAt={limits.fiveHour.resetsAt} />
        <Meter label="Неделя" value={limits.sevenDay.utilization} resetsAt={limits.sevenDay.resetsAt} />
      </> : <><MeterSkeleton label="5 часов" /><MeterSkeleton label="Неделя" /></>}
    </div>}
  </div>;
}

export function RateLimitMini() {
  const route = useRoute();
  const rl = useStore((s) => s.rateLimits);
  const bootstrap = useStore((s) => s.bootstrap);
  const account = bootstrap?.codex;
  const codex = account?.loggedIn ? account.limits : null;
  const geminiLoggedIn = bootstrap?.gemini?.loggedIn;
  const claude = rl && (rl.fiveHour || rl.sevenDay);
  const windows = codex ? [codex.primary, codex.secondary].filter((w): w is CodexWindow => Boolean(w)) : [];
  const claudeLoading = !rl && (!bootstrap || bootstrap.defaults.subscription);
  const codexLoading = !codex && (!bootstrap || Boolean(account?.pending || account?.loggedIn));
  if (!claude && !windows.length && !claudeLoading && !codexLoading && !geminiLoggedIn) return null;
  return (
    <div className="rate-limits">
      {(claude || claudeLoading) && (
        <a href="/usage" className={`rl-service${route.name === 'usage' && route.engine === 'claude' ? ' on' : ''}`} aria-label="Расходы Claude" aria-current={route.name === 'usage' && route.engine === 'claude' ? 'page' : undefined} aria-busy={claudeLoading} onClick={openUsage} title={`Расходы Claude${rl?.at ? ` · обновлено в ${fmtTime(rl.at)}` : ''}`}>
          <span className="rl-mark rl-mark-claude" role="img" aria-label="Claude" title="Claude"><IconClaude size={22} /></span>
          <div className="rl-windows">
            {claudeLoading ? <><MeterSkeleton /><MeterSkeleton /></> : (
              <>
                {rl?.fiveHour && <Meter label="5 часов" value={rl.fiveHour.utilization} resetsAt={rl.fiveHour.resetsAt} />}
                {rl?.sevenDay && <Meter label="Неделя" value={rl.sevenDay.utilization} resetsAt={rl.sevenDay.resetsAt} />}
              </>
            )}
          </div>
        </a>
      )}
      {(windows.length > 0 || codexLoading) && (
        <a href="/usage/codex" className={`rl-service${route.name === 'usage' && route.engine === 'codex' ? ' on' : ''}`} aria-label="Расходы Codex" aria-current={route.name === 'usage' && route.engine === 'codex' ? 'page' : undefined} aria-busy={codexLoading} onClick={openUsage} title="Расходы Codex">
          <span className="rl-mark rl-mark-codex" role="img" aria-label="Codex" title="Codex"><IconOpenAI size={22} /></span>
          <div className="rl-windows">
            {codexLoading ? <MeterSkeleton /> : windows.map((w, i) => (
              <Meter key={i} label={windowLabel(w.windowMinutes)} value={Math.round(w.usedPercent)} resetsAt={w.resetsAt} />
            ))}
          </div>
        </a>
      )}
      {geminiLoggedIn && <GeminiQuotaMini />}
    </div>
  );
}

function openUsage(e: React.MouseEvent<HTMLAnchorElement>) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(e.currentTarget.getAttribute('href')!);
}
