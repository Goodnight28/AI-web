import { useEffect, useRef, useState } from 'react';
import type { Recording } from '../lib/voice';

const BAR = 3;
const GAP = 2;

function clock(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Loudness bars of the recording scrolling in from the right, and the time. */
export function VoiceWave({ rec }: { rec: Recording }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const tick = () => setElapsed(Date.now() - rec.startedAt);
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, [rec]);

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvas.current;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = c.clientHeight;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      const g = c.getContext('2d');
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      g.fillStyle = getComputedStyle(c).color;
      const levels = rec.levels.slice(-Math.floor(w / (BAR + GAP)));
      levels.forEach((level, i) => {
        const bh = Math.max(3, level * h);
        g.beginPath();
        g.roundRect(w - (levels.length - i) * (BAR + GAP), (h - bh) / 2, BAR, bh, BAR / 2);
        g.fill();
      });
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [rec]);

  return (
    <div className="voice-wave" role="status" aria-label="Идёт запись">
      <canvas ref={canvas} />
      <span className="voice-time">{clock(elapsed)}</span>
    </div>
  );
}
