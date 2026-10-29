import { marked, type Token, type Tokens } from 'marked';

/**
 * Markdown (as Claude writes it) → Telegram's HTML subset, cut into messages that fit
 * Telegram's 4096-character limit. Telegram allows only b/i/s/u/a/code/pre/blockquote
 * and rejects unbalanced tags, so every block is rendered on its own and chunks are cut
 * between blocks only.
 */

const LIMIT = 3800;

export function escapeTg(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeTg(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/** What the user sees: Telegram counts the limit after tags are stripped. */
export function htmlToPlain(html: string): string {
  return unescapeTg(html.replace(/<[^>]+>/g, ''));
}

function safeHref(href: string): string | null {
  return /^(https?:|mailto:|tg:)/i.test(href) ? href.replace(/"/g, '%22') : null;
}

function inline(tokens: Token[] | undefined): string {
  let out = '';
  for (const t of tokens || []) {
    switch (t.type) {
      case 'text':
        out += (t as Tokens.Text).tokens ? inline((t as Tokens.Text).tokens) : escapeTg(t.text);
        break;
      case 'escape':
        out += escapeTg(t.text);
        break;
      case 'strong':
        out += `<b>${inline((t as Tokens.Strong).tokens)}</b>`;
        break;
      case 'em':
        out += `<i>${inline((t as Tokens.Em).tokens)}</i>`;
        break;
      case 'del':
        out += `<s>${inline((t as Tokens.Del).tokens)}</s>`;
        break;
      case 'codespan':
        out += `<code>${escapeTg(t.text)}</code>`;
        break;
      case 'br':
        out += '\n';
        break;
      case 'link': {
        const href = safeHref((t as Tokens.Link).href);
        const text = inline((t as Tokens.Link).tokens);
        out += href ? `<a href="${href}">${text}</a>` : text;
        break;
      }
      case 'image':
        out += escapeTg(`[${(t as Tokens.Image).text || 'изображение'}]`);
        break;
      default:
        out += escapeTg((t as { text?: string }).text ?? (t as { raw?: string }).raw ?? '');
    }
  }
  return out;
}

function plainInline(tokens: Token[] | undefined): string {
  return htmlToPlain(inline(tokens));
}

function codeBlock(text: string, lang?: string): string {
  const l = lang && /^[\w+#.-]{1,20}$/.test(lang) ? lang : '';
  return l ? `<pre><code class="language-${l}">${escapeTg(text)}</code></pre>` : `<pre>${escapeTg(text)}</pre>`;
}

function list(t: Tokens.List, depth: number): string {
  const pad = '   '.repeat(depth);
  const start = typeof t.start === 'number' ? t.start : 1;
  return t.items
    .map((item, k) => {
      const marker = item.task ? (item.checked ? '☑' : '☐') : t.ordered ? `${start + k}.` : '•';
      const content = item.tokens.filter((c) => c.type !== 'checkbox' && c.type !== 'space');
      const lines = content.map((c) => (c.type === 'list' ? list(c as Tokens.List, depth + 1) : block(c, depth + 1)));
      // the item's own text goes on the marker line; a nested list starts below it
      const head = content[0] && content[0].type !== 'list' ? lines.shift() : '';
      return [`${pad}${marker} ${head}`.trimEnd(), ...lines].join('\n');
    })
    .join('\n');
}

function table(t: Tokens.Table): string {
  const rows = [t.header.map((c) => plainInline(c.tokens)), ...t.rows.map((r) => r.map((c) => plainInline(c.tokens)))];
  const widths = rows[0].map((_, i) => Math.min(40, Math.max(...rows.map((r) => (r[i] || '').length))));
  const line = (r: string[]) => r.map((c, i) => (c || '').padEnd(widths[i])).join(' │ ').trimEnd();
  const sep = widths.map((w) => '─'.repeat(w)).join('─┼─');
  return `<pre>${escapeTg([line(rows[0]), sep, ...rows.slice(1).map(line)].join('\n'))}</pre>`;
}

function block(t: Token, depth = 0): string {
  switch (t.type) {
    case 'heading':
      return `<b>${inline((t as Tokens.Heading).tokens)}</b>`;
    case 'paragraph':
      return inline((t as Tokens.Paragraph).tokens);
    case 'text':
      return (t as Tokens.Text).tokens ? inline((t as Tokens.Text).tokens) : escapeTg(t.text);
    case 'code':
      return codeBlock((t as Tokens.Code).text, (t as Tokens.Code).lang);
    case 'list':
      return list(t as Tokens.List, depth);
    case 'table':
      return table(t as Tokens.Table);
    case 'blockquote': {
      // Telegram does not nest quotes: inner blocks lose their own quote.
      const inner = (t as Tokens.Blockquote).tokens.map((c) => (c.type === 'blockquote' ? escapeTg(htmlToPlain(block(c))) : block(c))).filter(Boolean);
      return `<blockquote>${inner.join('\n')}</blockquote>`;
    }
    case 'hr':
      return '———';
    case 'space':
      return '';
    default:
      return escapeTg((t as { raw?: string }).raw ?? '');
  }
}

/** A block too long for one message: code splits by lines, anything else loses formatting. */
function splitBlock(html: string, token: Token): string[] {
  if (token.type === 'code') {
    const out: string[] = [];
    let cur: string[] = [];
    for (const line of (token as Tokens.Code).text.split('\n')) {
      for (let s = line; ; ) {
        const piece = s.slice(0, LIMIT - 50);
        if (cur.join('\n').length + piece.length + 1 > LIMIT - 50) {
          out.push(codeBlock(cur.join('\n'), (token as Tokens.Code).lang));
          cur = [];
        }
        cur.push(piece);
        s = s.slice(piece.length);
        if (!s) break;
      }
    }
    if (cur.length) out.push(codeBlock(cur.join('\n'), (token as Tokens.Code).lang));
    return out;
  }
  const plain = htmlToPlain(html);
  const out: string[] = [];
  for (let i = 0; i < plain.length; i += LIMIT) out.push(escapeTg(plain.slice(i, i + LIMIT)));
  return out;
}

export function markdownToTelegram(md: string): string[] {
  const parts: string[] = [];
  for (const t of marked.lexer(md)) {
    const html = block(t);
    if (!html) continue;
    if (htmlToPlain(html).length > LIMIT) parts.push(...splitBlock(html, t));
    else parts.push(html);
  }
  const chunks: string[] = [];
  let cur = '';
  for (const p of parts) {
    const next = cur ? `${cur}\n\n${p}` : p;
    if (cur && htmlToPlain(next).length > LIMIT) {
      chunks.push(cur);
      cur = p;
    } else cur = next;
  }
  if (cur) chunks.push(cur);
  return chunks;
}
