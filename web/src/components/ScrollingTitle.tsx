import { useLayoutEffect, useRef } from 'react';

/** Move only the text, leaving the row's tap, swipe and drag gestures intact. */
export function ScrollingTitle({ text }: { text: string }) {
  const viewport = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const label = content.current!;
    const hoverTarget = el.closest('.session-row, .chat-title') || el;
    const touch = matchMedia('(hover: none)');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let visible = false;
    let hovered = hoverTarget.matches(':hover');
    let distance = 0;
    let animation: Animation | null = null;

    const update = () => {
      animation?.cancel();
      animation = null;
      if (!visible || document.hidden || reduced.matches || (!touch.matches && !hovered) || distance <= 0) return;
      const wait = touch.matches ? 2000 : 500;
      const travel = Math.max(1200, distance / 28 * 1000);
      const end = wait + travel;
      const back = end + 2000;
      const returned = back + 600;
      const duration = returned + 8000 - wait;
      const start = 'translateX(0px)';
      const finish = `translateX(-${distance}px)`;
      animation = label.animate([
        { transform: start, offset: 0 },
        { transform: start, offset: wait / duration },
        { transform: finish, offset: end / duration },
        { transform: finish, offset: back / duration, easing: 'ease-in-out' },
        { transform: start, offset: returned / duration },
        { transform: start, offset: 1 },
      ], { duration, iterations: Infinity, easing: 'linear' });
    };
    const measure = () => {
      // The trailing space keeps the final characters clear of the faded edge.
      const overflow = label.scrollWidth - 12 > el.clientWidth + 1;
      const next = overflow ? label.scrollWidth - el.clientWidth : 0;
      el.toggleAttribute('data-overflow', overflow);
      if (next === distance) return;
      distance = next;
      update();
    };
    const enter = () => { hovered = true; if (!touch.matches) update(); };
    const leave = () => { hovered = false; if (!touch.matches) update(); };
    const intersection = new IntersectionObserver(([entry]) => {
      if (visible === entry.isIntersecting) return;
      visible = entry.isIntersecting;
      update();
    });
    const resize = new ResizeObserver(measure);
    intersection.observe(el);
    resize.observe(el);
    resize.observe(label);
    measure();
    hoverTarget.addEventListener('mouseenter', enter);
    hoverTarget.addEventListener('mouseleave', leave);
    touch.addEventListener('change', update);
    reduced.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      animation?.cancel();
      intersection.disconnect();
      resize.disconnect();
      hoverTarget.removeEventListener('mouseenter', enter);
      hoverTarget.removeEventListener('mouseleave', leave);
      touch.removeEventListener('change', update);
      reduced.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [text]);

  return <span className="scrolling-title" ref={viewport}><span className="scrolling-title-text" ref={content}>{text}</span></span>;
}
