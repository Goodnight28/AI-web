import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { filesUrl } from '../lib/files';
import { toast } from '../lib/toast';
import { navigate, useRoute } from '../lib/router';
import { toLocalTime, useStore } from '../lib/store';
import { bytes, duration, fmtTime, plural } from '../lib/format';
import type { DiskInfo, ProcInfo, SystemNow } from '../lib/types';
import { IconMenu } from './icons';
import { Meter, MeterSkeleton } from './RateLimits';

/** [time, cpu %, memory %] */
type Point = [number, number, number];

interface Report {
  now: SystemNow;
  history: Point[];
  disks: DiskInfo[];
  hostname: string;
  uptime: number;
  processes: ProcInfo[];
  /** chat titles for ProcInfo.session */
  chats: Record<string, string>;
}

const WINDOW = 3600_000;
const POLL_MS = 5000;

const memPct = (s: SystemNow) => (s.mem.total ? (s.mem.used / s.mem.total) * 100 : 0);
/** df's Use%: reserved root blocks don't count as free */
const diskPct = (d: DiskInfo) => (d.used + d.avail ? (d.used / (d.used + d.avail)) * 100 : 0);

/** Sidebar: CPU / RAM / disk, a click opens the server page. */
export function SystemMini() {
  const s = useStore((st) => st.system);
  const route = useRoute();
  return (
    <button
      className={`rl-mini sys-mini${route.name === 'system' ? ' on' : ''}`}
      onClick={() => navigate('/system')}
      title="Нагрузка на сервер — подробнее"
      aria-busy={!s}
    >
      {s ? (
        <>
          <Meter label="CPU" value={Math.round(s.cpu)} />
          <Meter label="RAM" value={Math.round(memPct(s))} />
          {s.disk && <Meter label="Диск" value={Math.round(diskPct(s.disk))} />}
        </>
      ) : (
        <>
          <MeterSkeleton label="CPU" withDate={false} />
          <MeterSkeleton label="RAM" withDate={false} />
          <MeterSkeleton label="Диск" withDate={false} />
        </>
      )}
    </button>
  );
}

function LoadChart({ points, field, label }: { points: Point[]; field: 1 | 2; label: string }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(400);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const H = 150;
  const padL = 40;
  const padR = 10;
  const padT = 8;
  const padB = 22;
  const plotW = Math.max(50, width - padL - padR);
  const plotH = H - padT - padB;
  const end = points.length ? points[points.length - 1][0] : Date.now();
  // The last hour, or less while there's less history — but at least 10 minutes.
  const span = Math.min(WINDOW, Math.max(600_000, end - (points[0]?.[0] ?? end)));
  const start = end - span;
  // Zoom in while the load is low, so a quiet hour isn't a flat line on the floor.
  const peak = Math.max(0, ...points.map((p) => p[field]));
  const max = [20, 50, 100].find((m) => m >= peak) ?? 100;
  const x = (t: number) => padL + ((t - start) / span) * plotW;
  const y = (v: number) => padT + plotH - (Math.min(v, max) / max) * plotH;
  // A gap in the samples (server restart) breaks the line instead of bridging it.
  const line = points
    .map((p, i) => `${i && p[0] - points[i - 1][0] < 4 * POLL_MS ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[field]).toFixed(1)}`)
    .join('');
  // Round time marks, no closer than ~70px.
  const step = [1, 2, 5, 10, 15, 20, 30].map((m) => m * 60_000).find((s) => (s / span) * plotW >= 70) ?? 3600_000;
  const xTicks: number[] = [];
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) xTicks.push(t);

  function pick(e: React.PointerEvent) {
    if (!points.length) return;
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const t = start + ((px - padL) / plotW) * span;
    let best = 0;
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i][0] - t) < Math.abs(points[best][0] - t)) best = i;
    setHover(best);
  }

  const h = hover !== null ? points[hover] : null;
  return (
    <div className="chart load-chart" ref={wrap}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`${label} за последний час`}
        onPointerDown={pick}
        onPointerMove={pick}
        onPointerLeave={(e) => e.pointerType === 'mouse' && setHover(null)}
      >
        {[0, max / 2, max].map((v) => (
          <g key={v}>
            <line x1={padL} x2={padL + plotW} y1={y(v)} y2={y(v)} className="grid" />
            <text x={padL - 8} y={y(v) + 4} className="axis" textAnchor="end">{v}%</text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={t} x={x(t)} y={H - 6} className="axis" textAnchor="middle">{fmtTime(toLocalTime(t))}</text>
        ))}
        <path d={line} className="line" />
        {h && (
          <>
            <line x1={x(h[0])} x2={x(h[0])} y1={padT} y2={padT + plotH} className="cross" />
            <circle cx={x(h[0])} cy={y(h[field])} r={4} className="dot-mark" />
          </>
        )}
      </svg>
      {h && (
        <div className="tooltip tooltip-narrow" style={{ left: Math.min(width - 120, Math.max(0, x(h[0]) - 60)), top: 0 }}>
          <div className="tt-row"><span>{fmtTime(toLocalTime(h[0]))}</span><b>{h[field]}%</b></div>
        </div>
      )}
    </div>
  );
}

function Processes({ list, chats }: { list: ProcInfo[]; chats: Record<string, string> }) {
  const [sort, setSort] = useState<'cpu' | 'rss'>('cpu');
  const rows = [...list].sort((a, b) => (sort === 'cpu' ? b.cpu - a.cpu || b.rss - a.rss : b.rss - a.rss)).slice(0, 15);
  return (
    <section className="card">
      <div className="card-head">
        <h3>Процессы</h3>
        <div className="seg small">
          <button className={sort === 'cpu' ? 'on' : ''} onClick={() => setSort('cpu')}>CPU</button>
          <button className={sort === 'rss' ? 'on' : ''} onClick={() => setSort('rss')}>Память</button>
        </div>
      </div>
      <div className="table-wrap">
        <table className="usage-table proc-table">
          <thead>
            <tr>
              <th>Процесс</th>
              <th className="num" title="Доля всего процессора, как у шкалы CPU">CPU</th>
              <th className="num">Память</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.pid}>
                <td className="proc-cell">
                  <div className="proc-name">
                    <b>{p.name}</b>
                    <span className="muted small">{p.pid}</span>
                    {p.session && (
                      <button className="chip-btn" onClick={() => navigate(`/s/${p.session}`)} title="Открыть чат">
                        {chats[p.session] || 'чат'}
                      </button>
                    )}
                  </div>
                  <div className="proc-cmd muted small" title={p.cmd}>{p.cmd}</div>
                </td>
                <td className="num">{p.cpu.toFixed(1)}%</td>
                <td className="num">{p.rss ? bytes(p.rss) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="footnote">Процессы Claude и всё, что они запустили, подписаны чатом. CPU — доля всего процессора (100% — все ядра) за последние секунды.</p>
    </section>
  );
}

interface Trash {
  path: string;
  size: number;
  count: number;
  failed?: number;
}

/** What the file manager moved to the trash, and a way to empty it. */
function TrashCard() {
  const [trash, setTrash] = useState<Trash | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get<Trash>('/api/trash').then(setTrash, () => {});
  }, []);

  async function empty() {
    if (!trash || !window.confirm(`Удалить из корзины навсегда ${plural(trash.count, 'объект', 'объекта', 'объектов')} (${bytes(trash.size)})?`)) return;
    setBusy(true);
    try {
      const r = await api.post<Trash>('/api/trash/empty');
      setTrash(r);
      if (r.failed) toast(`Не удалось удалить: ${r.failed}`, 'error');
      else toast('Корзина очищена', 'ok');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <h3>Корзина</h3>
        {trash && trash.count > 0 && (
          <button className="btn btn-small btn-danger" disabled={busy} onClick={() => void empty()}>
            {busy ? 'Очищаю…' : 'Очистить'}
          </button>
        )}
      </div>
      <div className="trash-sum">
        {!trash ? (
          <span className="muted">Считаю…</span>
        ) : trash.count ? (
          <>
            <b>{bytes(trash.size)}</b> · {plural(trash.count, 'объект', 'объекта', 'объектов')}
            <button className="link-btn" onClick={() => navigate(filesUrl(`${trash.path}/files`))}>
              Посмотреть
            </button>
          </>
        ) : (
          <span className="muted">Пусто</span>
        )}
      </div>
      <p className="footnote">Сюда попадает всё, что удалено в разделе «Файлы». Очистка удаляет навсегда.</p>
    </section>
  );
}

export function SystemPage({ onMenu }: { onMenu: () => void }) {
  const live = useStore((s) => s.system);
  const [report, setReport] = useState<Report | null>(null);
  const [history, setHistory] = useState<Point[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let busy = false;
    let last = 0;
    async function load() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await api.get<Report>(`/api/system?since=${last}`);
        if (stopped) return;
        if (r.history.length) last = r.history[r.history.length - 1][0];
        setHistory((h) => {
          const merged = h.concat(r.history);
          const from = merged.length ? merged[merged.length - 1][0] - WINDOW : 0;
          return merged.filter((p) => p[0] >= from);
        });
        setReport(r);
        setError(null);
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      } finally {
        busy = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const onVisible = () => !document.hidden && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const s = live || report?.now;
  return (
    <div className="page">
      <header className="chat-header">
        <div className="chat-header-main">
          <button className="icon-btn only-mobile" onClick={onMenu} aria-label="Меню">
            <IconMenu />
          </button>
          <h2 className="chat-title">Сервер</h2>
          {report && (
            <span className="header-stats sys-host">
              <span className="sys-hostname">{report.hostname} · </span>работает {duration(report.uptime)}
            </span>
          )}
        </div>
      </header>
      <div className="page-body">
        {error && <div className="system-note error">{error}</div>}
        {!s ? (
          <div className="empty-note"><span className="spinner" /> Загрузка…</div>
        ) : (
          <>
            <section className="card">
              <h3>Сейчас</h3>
              <div className="meters">
                <Meter
                  big
                  label="CPU"
                  value={Math.round(s.cpu)}
                  sub={`${plural(s.cores, 'ядро', 'ядра', 'ядер')} · нагрузка ${s.load.map((l) => l.toFixed(2)).join(' · ')}`}
                />
                <Meter big label="Память" value={Math.round(memPct(s))} sub={`${bytes(s.mem.used)} из ${bytes(s.mem.total)} · кеш ${bytes(s.mem.cache)}`} />
                {s.mem.swapTotal > 0 && (
                  <Meter big label="Swap" value={Math.round((s.mem.swapUsed / s.mem.swapTotal) * 100)} sub={`${bytes(s.mem.swapUsed)} из ${bytes(s.mem.swapTotal)}`} />
                )}
                {s.disk && (
                  <Meter big label="Диск /" value={Math.round(diskPct(s.disk))} sub={`${bytes(s.disk.used)} из ${bytes(s.disk.total)} · свободно ${bytes(s.disk.avail)}`} />
                )}
              </div>
              <p className="footnote">
                Нагрузка (load average) — среднее число задач в очереди к процессору за 1, 5 и 15 минут; больше {s.cores} — процессор не успевает.
                Кеш — файлы в памяти, ядро отдаёт его программам по первому требованию, поэтому в занятую память он не входит.
              </p>
            </section>
            <section className="card">
              <h3>Последний час</h3>
              {history.length < 2 ? (
                <div className="empty-note">Собираю данные — точки появляются раз в 5 секунд с момента запуска сервиса</div>
              ) : (
                <div className="load-charts">
                  <div>
                    <div className="chart-label">CPU</div>
                    <LoadChart points={history} field={1} label="CPU" />
                  </div>
                  <div>
                    <div className="chart-label">Память</div>
                    <LoadChart points={history} field={2} label="Память" />
                  </div>
                </div>
              )}
            </section>
            {report && report.disks.length > 0 && (
              <section className="card">
                <h3>Диски</h3>
                <div className="meters">
                  {report.disks.map((d) => (
                    <Meter key={d.device} big label={d.mount} value={Math.round(diskPct(d))} sub={`${bytes(d.used)} из ${bytes(d.total)} · свободно ${bytes(d.avail)}`} />
                  ))}
                </div>
              </section>
            )}
            <TrashCard />
            {report && <Processes list={report.processes} chats={report.chats} />}
          </>
        )}
      </div>
    </div>
  );
}
