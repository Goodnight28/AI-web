import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { recordCodexLimits, useStore } from '../lib/store';
import { baseName, compact, modelLabel, money, shortPath, totalTokens } from '../lib/format';
import type { CodexLimits, Engine, RateLimits, UsageBucket } from '../lib/types';
import { IconMenu } from './icons';
import { Meter, windowLabel } from './RateLimits';
import { CodexResetCredits } from './CodexResetCredits';

interface Report {
  tz: string;
  days: number;
  estimated: boolean;
  total: UsageBucket;
  sessionCount: number;
  byDay: { day: string; u: UsageBucket; models: Record<string, number> }[];
  byModel: { model: string; u: UsageBucket }[];
  byProject: { cwd: string; u: UsageBucket }[];
  sessions: { id: string; title: string; cwd: string | null; updatedAt: number; u: UsageBucket }[];
  rateLimits: RateLimits | null;
  codexLimits?: CodexLimits | null;
}

type Metric = 'cost' | 'tokens';

function niceMax(v: number): { max: number; step: number } {
  if (v <= 0) return { max: 1, step: 0.25 };
  const raw = v / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) || raw;
  return { max: step * Math.ceil(v / step), step };
}

function dayLabel(day: string) {
  const [, m, d] = day.split('-');
  return `${Number(d)}.${m}`;
}

function DailyChart({ data, metric }: { data: Report['byDay']; metric: Metric }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const values = data.map((d) => (metric === 'cost' ? d.u.cost : totalTokens(d.u)));
  const { max, step } = niceMax(Math.max(...values, 0));
  const H = 220;
  const padL = 52;
  const padB = 26;
  const padT = 10;
  const plotW = Math.max(50, width - padL - 8);
  const plotH = H - padB - padT;
  const band = plotW / Math.max(1, data.length);
  const barW = Math.min(24, Math.max(3, band - 2));
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v);
  const fmt = (v: number) => (metric === 'cost' ? (v < 1 && v > 0 ? `$${v.toFixed(2)}` : `$${Math.round(v)}`) : compact(v));
  const labelEvery = Math.ceil(data.length / Math.max(1, Math.floor(plotW / 44)));

  const h = hover !== null ? data[hover] : null;
  return (
    <div className="chart" ref={wrap} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={H} role="img" aria-label={metric === 'cost' ? 'Стоимость по дням' : 'Токены по дням'}>
        {ticks.map((t) => {
          const y = padT + plotH - (t / max) * plotH;
          return (
            <g key={t}>
              <line x1={padL} x2={padL + plotW} y1={y} y2={y} className="grid" />
              <text x={padL - 8} y={y + 4} className="axis" textAnchor="end">{fmt(t)}</text>
            </g>
          );
        })}
        {data.map((d, k) => {
          const v = values[k];
          const bh = v > 0 ? Math.max(2, (v / max) * plotH) : 0;
          const x = padL + k * band + (band - barW) / 2;
          const y = padT + plotH - bh;
          const r = Math.min(4, barW / 2, bh);
          const path = bh
            ? `M${x},${padT + plotH} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${padT + plotH} Z`
            : '';
          return (
            <g key={d.day} onMouseEnter={() => setHover(k)} onClick={() => setHover(k)}>
              <rect x={padL + k * band} y={padT} width={band} height={plotH} fill="transparent" />
              {path && <path d={path} className={`bar${hover === k ? ' hover' : ''}`} />}
              {k % labelEvery === 0 && (
                <text x={padL + k * band + band / 2} y={H - 8} className="axis" textAnchor="middle">{dayLabel(d.day)}</text>
              )}
            </g>
          );
        })}
      </svg>
      {h && hover !== null && (
        <div
          className="tooltip"
          style={{ left: Math.min(width - 190, Math.max(0, padL + hover * band + band / 2 - 95)), top: 4 }}
        >
          <div className="tt-title">{new Date(h.day + 'T12:00:00').toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' })}</div>
          <div className="tt-row"><span>Стоимость</span><b>{money(h.u.cost)}</b></div>
          <div className="tt-row"><span>Токены</span><b>{compact(totalTokens(h.u))}</b></div>
          <div className="tt-row"><span>из них выход</span><b>{compact(h.u.output)}</b></div>
          {Object.entries(h.models).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]).map(([m, c]) => (
            <div key={m} className="tt-row muted"><span>{modelLabel(m) || m}</span><span>{money(c)}</span></div>
          ))}
        </div>
      )}
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

function UsageTable({ rows, nameHeader, showCache }: { rows: { key: string; name: React.ReactNode; u: UsageBucket; onClick?: () => void }[]; nameHeader: string; showCache: boolean }) {
  if (!rows.length) return <div className="empty-note">Нет данных</div>;
  return (
    <div className="table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>{nameHeader}</th>
            <th className="num">Стоимость</th>
            <th className="num">Выход</th>
            <th className="num">Вход</th>
            {showCache && <th className="num">Кеш (чт/зап)</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={r.onClick ? 'clickable' : ''} onClick={r.onClick}>
              <td className="name-cell">{r.name}</td>
              <td className="num">{money(r.u.cost)}</td>
              <td className="num">{compact(r.u.output)}</td>
              <td className="num">{compact(r.u.input)}</td>
              {showCache && <td className="num">{compact(r.u.cacheRead)} / {compact(r.u.cacheWrite)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UsageChats({ engine, ready }: { engine: Engine; ready: boolean }) {
  const [days, setDays] = useState(7);
  const [sessions, setSessions] = useState<Report['sessions'] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setSessions(null);
    setError(null);
    api.get<Report>(`/api/usage?engine=${engine}&days=${days}&tz=${encodeURIComponent(tz)}`)
      .then((r) => {
        if (cancelled) return;
        setSessions(r.sessions);
        setLoaded(true);
      })
      .catch((e) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [engine, days]);

  if (!ready) return null;
  if (!loaded && !error) return <div className="empty-note"><span className="spinner" /> Считаю…</div>;

  return (
    <section className="card">
      <div className="card-head">
        <h3>Самые затратные чаты</h3>
        <div className="seg small" role="group" aria-label="Период чатов">
          {[7, 30].map((d) => (
            <button key={d} className={days === d ? 'on' : ''} aria-pressed={days === d} onClick={() => setDays(d)}>{d} дней</button>
          ))}
        </div>
      </div>
      {error ? <div className="system-note error">{error}</div> : sessions === null ? (
        <div className="empty-note"><span className="spinner" /> Считаю…</div>
      ) : (
        <UsageTable
          showCache={engine !== 'codex'}
          nameHeader="Чат"
          rows={sessions.map((s) => ({
            key: s.id,
            name: (
              <>
                <span className="ellipsis">{s.title}</span>
                <span className="muted small"> · {baseName(s.cwd)}</span>
              </>
            ),
            u: s.u,
            onClick: () => navigate(`/s/${s.id}`),
          }))}
        />
      )}
    </section>
  );
}

export function UsagePage({ engine, onMenu }: { engine: Engine; onMenu: () => void }) {
  const codex = engine === 'codex';
  const home = useStore((s) => s.bootstrap?.home);
  const subscription = useStore((s) => s.bootstrap?.defaults.subscription);
  const liveRl = useStore((s) => s.rateLimits);
  const liveCodex = useStore((s) => s.bootstrap?.codex?.limits);
  const [days, setDays] = useState(30);
  const [metric, setMetric] = useState<Metric>('cost');
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setError(null);
    setReport(null);
    api
      .get<Report>(`/api/usage?engine=${engine}&days=${days}&tz=${encodeURIComponent(tz)}`)
      .then((r) => {
        if (cancelled) return;
        if (codex && r.codexLimits !== undefined) recordCodexLimits(r.codexLimits);
        setReport(r);
      })
      .catch((e) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [engine, days]);

  const rl = codex ? null : liveRl || report?.rateLimits;
  const codexLimits = codex ? liveCodex === undefined ? report?.codexLimits : liveCodex : null;
  const avg = useMemo(() => (report ? report.total.cost / Math.max(1, report.byDay.filter((d) => d.u.cost > 0).length) : 0), [report]);

  return (
    <div className="page">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
            <IconMenu />
          </button>
          <h2 className="chat-title">Расходы {codex ? 'Codex' : 'Claude'}</h2>
          <div className="seg">
            {[7, 30, 90].map((d) => (
              <button key={d} className={days === d ? 'on' : ''} onClick={() => setDays(d)}>{d} дн.</button>
            ))}
          </div>
        </div>
      </header>
      <div className="page-body">
        {rl && (rl.fiveHour || rl.sevenDay) && (
          <section className="card">
            <h3>Лимиты подписки</h3>
            <div className="meters">
              {rl.fiveHour && <Meter big label="Окно 5 часов" value={rl.fiveHour.utilization} resetsAt={rl.fiveHour.resetsAt} />}
              {rl.sevenDay && <Meter big label="Неделя" value={rl.sevenDay.utilization} resetsAt={rl.sevenDay.resetsAt} />}
            </div>
          </section>
        )}
        {codexLimits && (codexLimits.primary || codexLimits.secondary || codexLimits.resetCredits) && (
          <section className="card">
            <h3>Лимиты подписки</h3>
            <div className="meters">
              {codexLimits.primary && <Meter big label={windowLabel(codexLimits.primary.windowMinutes)} value={Math.round(codexLimits.primary.usedPercent)} resetsAt={codexLimits.primary.resetsAt} />}
              {codexLimits.secondary && <Meter big label={windowLabel(codexLimits.secondary.windowMinutes)} value={Math.round(codexLimits.secondary.usedPercent)} resetsAt={codexLimits.secondary.resetsAt} />}
            </div>
            {codexLimits.resetCredits && <CodexResetCredits resetCredits={codexLimits.resetCredits} />}
          </section>
        )}
        {error && <div className="system-note error">{error}</div>}
        {!report ? !error && (
          <div className="empty-note"><span className="spinner" /> Считаю…</div>
        ) : (
          <>
            <div className="tiles">
              <Tile label={`Стоимость за ${days} дн.`} value={money(report.total.cost)} sub={avg ? `≈ ${money(avg)} в активный день` : undefined} />
              <Tile label="Токенов всего" value={compact(totalTokens(report.total))} sub={`выход ${compact(report.total.output)}`} />
              {!codex && <Tile label="Кеш" value={compact(report.total.cacheRead)} sub={`запись ${compact(report.total.cacheWrite)}`} />}
              <Tile label="Чатов" value={String(report.sessionCount)} />
            </div>
            <section className="card">
              <div className="card-head">
                <h3>{metric === 'cost' ? 'Стоимость по дням' : 'Токены по дням'}</h3>
                <div className="seg small">
                  <button className={metric === 'cost' ? 'on' : ''} onClick={() => setMetric('cost')}>$</button>
                  <button className={metric === 'tokens' ? 'on' : ''} onClick={() => setMetric('tokens')}>Токены</button>
                </div>
              </div>
              <DailyChart data={report.byDay} metric={metric} />
              <p className="footnote">
                {codex ? 'Стоимость — по токенам Codex в ценах API; при подписке ChatGPT деньги не списываются. Учтены модель, быстрый режим и длинный контекст каждого запроса.' : <>
                  Стоимость — по данным Claude Code в ценах API{subscription ? '; при подписке деньги не списываются, это ориентир для лимитов' : ''}.
                  {report.estimated ? ' Открытые сессии Claude Code записывает при закрытии — до тех пор их стоимость посчитана по токенам и ценам API.' : ''}
                </>}
              </p>
            </section>
            <section className="card">
              <h3>По моделям</h3>
              <UsageTable showCache={!codex} nameHeader="Модель" rows={report.byModel.map((m) => ({ key: m.model, name: modelLabel(m.model) || m.model, u: m.u }))} />
            </section>
            <section className="card">
              <h3>По проектам</h3>
              <UsageTable
                showCache={!codex}
                nameHeader="Папка"
                rows={report.byProject.map((p) => ({ key: p.cwd, name: <span title={p.cwd}>{shortPath(p.cwd, home)}</span>, u: p.u }))}
              />
            </section>
          </>
        )}
        <UsageChats key={engine} engine={engine} ready={report !== null} />
      </div>
    </div>
  );
}
