/** Shared by local transcripts and team snapshots. Queries are literal, including punctuation. */
export function clean(text: string) {
  return text.replace(/\s+/gu, ' ').trim();
}

export function searchText(raw: string) {
  const text = clean(raw);
  return { text, folded: text.toLowerCase() };
}

export function searchPhrase(raw: string, whole = false) {
  const phrase = clean(raw).toLowerCase();
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = whole ? new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])${literal}(?![\\p{L}\\p{N}\\p{M}_])`, 'u') : null;
  return ({ text, folded }: ReturnType<typeof searchText>) => {
    let index = folded.indexOf(phrase);
    if (index < 0) return;
    if (boundary) {
      index = folded.search(boundary);
      if (index < 0) return;
    }
    const start = Math.max(0, index - 50);
    const end = Math.min(text.length, Math.max(start + 180, index + phrase.length + 30));
    return {
      snippet: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''),
      highlight: index - start + Number(start > 0),
    };
  };
}
