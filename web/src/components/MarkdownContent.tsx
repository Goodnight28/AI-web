import { useMemo } from 'react';
import { marked } from 'marked';
import { renderMarkdown } from '../lib/markdown';

type Part = { type: 'markdown' | 'visualization'; text: string };

function partsOf(text: string): Part[] {
  if (!text.includes('html-visualization')) return [{ type: 'markdown', text }];
  const parts: Part[] = [];
  let markdown = '';
  for (const token of marked.lexer(text)) {
    // Wait for the closing fence before executing a streaming visualization.
    const visual = token.type === 'code' && token.lang?.trim() === 'html-visualization'
      && /^ {0,3}(`{3,}|~{3,})html-visualization\s*\n[\s\S]*\n {0,3}\1\s*(?:\n|$)/.test(token.raw);
    if (!visual) { markdown += token.raw; continue; }
    if (markdown) parts.push({ type: 'markdown', text: markdown });
    markdown = '';
    parts.push({ type: 'visualization', text: token.text });
  }
  if (markdown) parts.push({ type: 'markdown', text: markdown });
  return parts;
}

export function MarkdownContent({ text, cache = true }: { text: string; cache?: boolean }) {
  const parts = useMemo(() => partsOf(text), [text]);
  return parts.map((part, index) => part.type === 'visualization'
    ? <iframe key={index} className="chat-visualization" title="Интерактивная визуализация" sandbox="allow-scripts" src={`/api/visualization#${encodeURIComponent(part.text)}`} />
    : <div key={index} dangerouslySetInnerHTML={{ __html: renderMarkdown(part.text, cache) }} />);
}
