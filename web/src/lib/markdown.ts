import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { toast } from './toast';
import { followPathLink } from './files';
import { extractFileHref, filesUrl, headingSlug, resolvePath } from './filePreview';
import { extractTerminalCommand, isShellLanguage } from './terminalCommands';
import { runCommandInTerminal } from './terminals';
export { extractFileHref, headingSlug } from './filePreview';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import nginx from 'highlight.js/lib/languages/nginx';

const langs: Record<string, any> = {
  bash, csharp, css, diff, dockerfile, go, ini, java, javascript, json, markdown, python, rust, sql, typescript, xml, yaml, nginx,
};
for (const [name, lang] of Object.entries(langs)) hljs.registerLanguage(name, lang);
const ALIASES: Record<string, string> = {
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', js: 'javascript', jsx: 'javascript', mjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', cs: 'csharp', 'c#': 'csharp', html: 'xml', svg: 'xml',
  yml: 'yaml', toml: 'ini', md: 'markdown', rs: 'rust', docker: 'dockerfile', patch: 'diff', jsonc: 'json',
};

export function highlight(code: string, lang?: string): string {
  const l = lang ? ALIASES[lang.toLowerCase()] || lang.toLowerCase() : undefined;
  if (code.length > 200_000) return escapeHtml(code);
  if (l && hljs.getLanguage(l)) {
    try {
      return hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
    } catch {
      /* fall through */
    }
  }
  return escapeHtml(code);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }) {
      const language = (lang || '').split(/\s/)[0];
      const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : '';
      const runnable = isShellLanguage(language) && Boolean(extractTerminalCommand(text, language));
      const langAttr = runnable && language ? ` data-lang="${escapeHtml(language)}"` : '';
      // Actions go after <pre>: iOS WebKit lets a scrollable box swallow taps on an earlier sibling drawn over it.
      const actions = runnable
        ? `<div class="code-actions"><button class="code-run" type="button" data-run title="Запустить в новом терминале" aria-label="Запустить в новом терминале"><span class="code-run-icon" aria-hidden="true"></span>Запустить</button><button class="code-copy" type="button" data-copy>Копировать</button></div>`
        : `<button class="code-copy" type="button" data-copy>Копировать</button>`;
      return `<div class="code-block${runnable ? ' code-block-shell' : ''}"${langAttr}>${label}<pre><code class="hljs">${highlight(text, language)}</code></pre>${actions}</div>`;
    },
  },
});

export function scrollToMarkdownHash(container: HTMLElement, hash: string): boolean {
  const clean = hash.replace(/^#/, '');
  if (!clean) return false;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    /* keep raw */
  }
  const byId = container.querySelector<HTMLElement>(`#${CSS.escape(decoded)}`);
  if (byId) {
    byId.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  const wanted = headingSlug(decoded);
  const wantedCompact = wanted.replace(/-+/g, '-');
  for (const h of container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    const slug = headingSlug(h.textContent || '');
    if (slug === wanted || slug.replace(/-+/g, '-') === wantedCompact) {
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
  }
  return false;
}

if (typeof DOMPurify.addHook === 'function') {
  // Intercept file:// and local paths before DOMPurify strips unknown URI schemes.
  DOMPurify.addHook('beforeSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.removeAttribute('data-file-uri');
      node.removeAttribute('data-line');
      node.removeAttribute('data-end-line');
      node.removeAttribute('data-hash');
      const href = node.getAttribute('href') || '';
      const file = extractFileHref(href);
      if (file) {
        node.removeAttribute('href');
        node.setAttribute('data-path', file.path);
        if (file.line) node.setAttribute('data-line', String(file.line));
        if (file.endLine) node.setAttribute('data-end-line', String(file.endLine));
        if (file.hash) node.setAttribute('data-hash', file.hash);
        if (file.isFileUri) {
          node.setAttribute('data-file-uri', '1');
          const abs = resolvePath(file.path, null, undefined);
          // Give file:// links a real internal href immediately so Tab/Enter focus works out of the box.
          if (abs) node.setAttribute('href', filesUrl(abs, file.line));
        }
      }
    }
    if (node.tagName === 'IMG') {
      const src = node.getAttribute('src') || '';
      if (src && !src.startsWith('data:image/')) {
        const file = extractFileHref(src);
        node.removeAttribute('src');
        if (file) node.setAttribute('data-image-path', file.path);
      }
    }
  });

  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      const isInternalFile = node.getAttribute('data-file-uri') === '1' && href.startsWith('/files/');
      if (!isInternalFile && !/^(https?:|mailto:|#)/i.test(href)) {
        node.removeAttribute('href');
      } else if (/^(https?:|mailto:)/i.test(href)) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
      }
    }
    if (node.tagName === 'IMG') {
      // No remote images: they'd leak that the page is open (and CSP blocks them anyway).
      const src = node.getAttribute('src') || '';
      if (src && !src.startsWith('data:image/')) node.removeAttribute('src');
    }
  });
}

const PURIFY_CFG = {
  ALLOWED_TAGS: [
    'a', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input',
    'li', 'ol', 'p', 'pre', 's', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul', 'button', 'details', 'summary',
  ],
  ALLOWED_ATTR: [
    'href', 'class', 'title', 'src', 'alt', 'type', 'checked', 'disabled', 'aria-label', 'aria-hidden',
    'data-copy', 'data-run', 'data-lang', 'data-path', 'data-file-uri', 'data-line', 'data-end-line', 'data-hash', 'data-image-path', 'align', 'start',
  ],
};

const cache = new Map<string, string>();
const MAX_CACHE = 1500;

export function renderMarkdown(src: string, useCache = true): string {
  const hit = useCache ? cache.get(src) : undefined;
  if (hit !== undefined) {
    cache.delete(src);
    cache.set(src, hit);
    return hit;
  }
  const raw = marked.parse(src, { async: false }) as string;
  const html = DOMPurify.sanitize(raw, PURIFY_CFG) as unknown as string;
  if (useCache && src.length < 200_000) {
    cache.set(src, html);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
  }
  return html;
}

/** Delegated click handler for the copy buttons, anchor links, and file links inside rendered markdown. */
export function handleMarkdownClick(e: React.MouseEvent) {
  const target = e.target as HTMLElement;
  const modified = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;
  // Let Cmd/Ctrl/Shift-click on real internal file anchors use native browser open-in-new-tab behavior.
  if (modified && target.closest<HTMLAnchorElement>('a[data-path][href^="/files/"]')) return;
  if (followPathLink(target, { fullPage: modified })) {
    e.preventDefault();
    return;
  }
  const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
  if (anchor) {
    const md = anchor.closest<HTMLElement>('.md');
    const hash = anchor.getAttribute('href') || '';
    if (md && scrollToMarkdownHash(md, hash)) {
      e.preventDefault();
      return;
    }
  }
  const runBtn = target.closest('[data-run]') as HTMLButtonElement | null;
  if (runBtn) {
    if (runBtn.disabled) return;
    const block = runBtn.closest<HTMLElement>('.code-block');
    const code = block?.querySelector('pre')?.textContent || '';
    const cmd = extractTerminalCommand(code, block?.dataset.lang);
    if (!cmd) return;
    runBtn.disabled = true;
    runBtn.classList.add('busy');
    void runCommandInTerminal(cmd).finally(() => {
      runBtn.disabled = false;
      runBtn.classList.remove('busy');
    });
    return;
  }
  const btn = target.closest('[data-copy]') as HTMLElement | null;
  if (!btn) return;
  const pre = (btn.closest('.code-block') || btn.parentElement)?.querySelector('pre');
  const code = pre?.textContent || '';
  void copyText(code).then((ok) => {
    if (!ok && pre) {
      // Leave the code selected so it can be copied from the system menu.
      getSelection()?.selectAllChildren(pre);
      toast('Не удалось скопировать — код выделен, скопируйте вручную', 'error', 5000);
    }
    btn.textContent = ok ? 'Скопировано' : 'Не удалось';
    setTimeout(() => (btn.textContent = 'Копировать'), 1500);
  });
}

/** Resolves false when the browser refused. Must be called straight from a tap/click handler. */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall back */
    }
  }
  return legacyCopy(text);
}

function legacyCopy(text: string): boolean {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.readOnly = true; // no on-screen keyboard
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px'; // 16px: no iOS zoom
  document.body.appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  ta.setSelectionRange(0, text.length); // iOS ignores select()
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    /* unsupported */
  }
  ta.remove();
  return ok;
}

/** copyText with a toast either way. */
export function copyWithToast(text: string, done = 'Скопировано', ms?: number) {
  void copyText(text).then((ok) => (ok ? toast(done, 'ok', ms) : toast('Не удалось скопировать', 'error')));
}
