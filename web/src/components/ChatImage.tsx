import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconDownload, IconX } from './icons';
import './ChatImage.css';

export function ChatImage({ src, alt }: { src: string; alt: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="chat-image-thumb" type="button" aria-label="Открыть изображение" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <img src={src} alt={alt} loading="lazy" />
    </button>
    {open && createPortal(<ImageViewer src={src} alt={alt} dismiss={() => setOpen(false)} />, document.body)}
  </>;
}

function ImageViewer({ src, alt, dismiss }: { src: string; alt: string; dismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const node = dialog.current!;
    const previous = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={dialog} className="chat-image-viewer" aria-label={alt}
    onCancel={e => { e.preventDefault(); dismiss(); }}
    onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismiss(); } }}
    onClick={e => { e.stopPropagation(); if (e.target === e.currentTarget) dismiss(); }}>
    <div className="chat-image-actions">
      <a href={src} download aria-label="Скачать изображение" title="Скачать"><IconDownload size={21} /></a>
      <button type="button" onClick={dismiss} aria-label="Закрыть изображение" title="Закрыть (Esc)"><IconX size={24} /></button>
    </div>
    <div className="chat-image-stage" onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
      {failed ? <p role="alert">Не удалось открыть изображение</p> :
        <button type="button" className={zoom ? 'original' : ''} aria-label={zoom ? 'Вписать в окно' : 'Исходный размер'} onClick={() => setZoom(v => !v)}>
          <img src={src} alt={alt} onError={() => setFailed(true)} />
        </button>}
    </div>
  </dialog>;
}
