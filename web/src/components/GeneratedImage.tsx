import type { ToolResult } from '../lib/types';

export function GeneratedImage({ result, sessionId, running, apiBase }: { result?: ToolResult; sessionId: string; running: boolean; apiBase?: string }) {
  if (!result) return <div className="generated-image-status" role="status">{running && <span className="spinner" />}{running ? 'Создаёт изображение…' : 'Генерация не завершена.'}</div>;
  if (result.isError) return <div className="api-error" role="alert">{result.text || 'Не удалось создать изображение.'}</div>;
  if (!result.imageRefs?.length) return <div className="generated-image-status">Изображение недоступно.</div>;
  return (
    <div className="generated-images">
      {result.imageRefs.map((image) => {
        const split = image.ref.lastIndexOf(':');
        const src = `${apiBase || `/api/sessions/${sessionId}`}/image/${encodeURIComponent(image.ref.slice(0, split))}/${image.ref.slice(split + 1)}`;
        return (
          <figure key={image.ref}>
            <a href={src} target="_blank" rel="noreferrer" aria-label="Открыть изображение">
              <img src={src} alt="Изображение" loading="lazy" />
            </a>
            <figcaption><a className="link-btn" href={src} download>Скачать</a></figcaption>
          </figure>
        );
      })}
    </div>
  );
}
