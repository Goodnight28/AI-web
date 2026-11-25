import { memo, useMemo } from 'react';
import { handleMarkdownClick } from '../lib/markdown';
import { splitSettled } from '../lib/streamSplit';
import { MarkdownContent } from './MarkdownContent';

/** A settled part of a streaming answer: parsed once, its DOM stays as it is while the rest grows. */
const StreamChunk = memo(function StreamChunk({ src }: { src: string }) {
  return <div className="md-chunk"><MarkdownContent text={src} cache={false} /></div>;
});

export function StreamText({ text, className = '' }: { text: string; className?: string }) {
  const { settled, tail } = useMemo(() => splitSettled(text), [text]);
  return (
    <div className={`md streaming${className ? ` ${className}` : ''}`} onClick={handleMarkdownClick}>
      {settled.map((src, k) => (
        <StreamChunk key={k} src={src} />
      ))}
      <StreamChunk key={settled.length} src={tail} />
    </div>
  );
}
