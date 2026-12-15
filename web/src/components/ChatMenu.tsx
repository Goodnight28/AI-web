import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconMore } from './icons';

export function useChatMenu() {
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const ref = useRef<HTMLDialogElement>(null);
  function open(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setPoint(event.clientX || event.clientY
      ? { x: event.clientX, y: event.clientY }
      : { x: rect.left, y: rect.bottom });
  }
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !point) return;
    node.showModal();
    node.style.left = Math.max(6, Math.min(point.x, innerWidth - node.offsetWidth - 6)) + 'px';
    node.style.top = Math.max(6, Math.min(point.y, innerHeight - node.offsetHeight - 6)) + 'px';
    const close = () => setPoint(undefined);
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [point]);
  const trigger = <button type="button" className="icon-btn tiny chat-more" aria-label="Действия с чатом" aria-haspopup="dialog" onClick={open}>
    <IconMore size={16}/>
  </button>;
  function menu(actions: ReactNode) {
    return point && createPortal(
      <dialog ref={ref} className="menu chat-context" aria-label="Действия с чатом"
        onCancel={() => setPoint(undefined)}
        onContextMenu={e => { e.preventDefault(); setPoint(undefined); }}
        onClick={e => { e.stopPropagation(); setPoint(undefined); }}>
        {actions}
      </dialog>, document.body);
  }
  return { open, trigger, menu };
}
