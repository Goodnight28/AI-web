export interface OpenFileOptions {
  computerId?: string;
  line?: number;
  endLine?: number;
  find?: string;
  hash?: string;
  /** Skip the in-chat preview panel and open the full /files page directly. */
  fullPage?: boolean;
}

export interface PathRef {
  path: string;
  line?: number;
  endLine?: number;
  hash?: string;
}

export interface ExtractedFileHref extends PathRef {
  isFileUri: boolean;
}

export interface PreviewTab {
  path: string;
  line?: number;
  endLine?: number;
  find?: string;
  hash?: string;
  /** Increments when an already-open tab is re-targeted (e.g. a new #L.. link). */
  rev: number;
}

export interface PreviewState {
  tabs: PreviewTab[];
  active: string | null;
}

export const EMPTY_PREVIEW: PreviewState = { tabs: [], active: null };
const MAX_TABS = 12;
const EXPLICIT_FORBIDDEN = /[\0\r\n]/;

/** /home/dev/x → /files/home/dev/x */
export function filesUrl(p: string, line?: number) {
  const tail = p === '/' ? '' : p.slice(1).split('/').map(encodeURIComponent).join('/');
  return `/files/${tail}${line ? `?line=${line}` : ''}`;
}

function safeDecodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    try {
      return decodeURI(raw);
    } catch {
      return raw;
    }
  }
}

/**
 * Extracts a local file path and separate line/range/anchor metadata from a markdown link or image URL.
 * Parses `#...` fragments and `:line` suffixes before percent-decoding so encoded `#` (`%23`) or `:` (`%3A`)
 * remain part of the filename.
 */
export function extractFileHref(rawHref: string): ExtractedFileHref | null {
  const href = rawHref.trim();
  if (!href || href.startsWith('#') || href.startsWith('//')) return null;

  let isFileUri = false;
  let body = href;
  if (/^file:/i.test(href)) {
    const m = /^file:(?:\/\/(?:localhost)?)?(\/.*)$/i.exec(href);
    if (!m) return null;
    isFileUri = true;
    body = m[1];
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[^/:]+\.[a-z0-9]{1,10}:\d+(?:[-:]\d+)?$/i.test(href)) {
    return null;
  }

  let line: number | undefined;
  let endLine: number | undefined;
  let hash: string | undefined;

  const hashIdx = body.indexOf('#');
  let rawPath = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
  const frag = hashIdx >= 0 ? body.slice(hashIdx + 1) : '';
  if (frag) {
    const lm = /^L(\d+)(?:-L?(\d+))?$/i.exec(frag);
    if (lm) {
      line = Number(lm[1]) || undefined;
      endLine = Number(lm[2]) || undefined;
      if (line && endLine && endLine < line) endLine = undefined;
    } else {
      hash = safeDecodePath(frag);
    }
  }

  const qIdx = isFileUri ? rawPath.indexOf('?') : -1;
  if (qIdx >= 0) rawPath = rawPath.slice(0, qIdx);

  if (!line) {
    const cm = /^(.+?):(\d+)(?:(?::\d+)|(?:-(\d+)))?$/.exec(rawPath);
    if (cm) {
      rawPath = cm[1];
      line = Number(cm[2]) || undefined;
      endLine = Number(cm[3]) || undefined;
      if (line && endLine && endLine < line) endLine = undefined;
    }
  }

  if (!rawPath) return null;
  const decoded = safeDecodePath(rawPath);
  if (!decoded || decoded.length > 4096 || EXPLICIT_FORBIDDEN.test(decoded)) return null;

  return {
    path: decoded,
    isFileUri,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(hash ? { hash } : {}),
  };
}

/** Resolves `src/a.ts`, `./a`, `~/x`, `/etc/x` against the chat's folder. */
export function resolvePath(raw: string, base: string | null | undefined, home: string | undefined): string | null {
  let p = raw;
  if (p === '~' || p.startsWith('~/')) {
    if (!home) return null;
    p = home + p.slice(1);
  } else if (!p.startsWith('/')) {
    if (!base) return null;
    p = base + '/' + p;
  }
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

const PATH_CHARS = /^[\p{L}\p{N}_.@+~/-]+$/u;

/** `server/src/index.ts:419` or `file.md#L10-L20` → path + line/range/hash. */
export function parsePathRef(text: string, opts: { explicit?: boolean } = {}): PathRef | null {
  const s = text.trim();
  const maxLen = opts.explicit ? 4096 : 500;
  if (!s || s.length > maxLen) return null;
  if (!opts.explicit && s.length < 3) return null;

  let body = s;
  let line: number | undefined;
  let endLine: number | undefined;
  let hash: string | undefined;

  const hashIdx = body.lastIndexOf('#');
  if (hashIdx >= 0) {
    const frag = body.slice(hashIdx + 1);
    const lm = /^L(\d+)(?:-L?(\d+))?$/i.exec(frag);
    if (lm) {
      body = body.slice(0, hashIdx);
      line = Number(lm[1]) || undefined;
      endLine = Number(lm[2]) || undefined;
      if (line && endLine && endLine < line) endLine = undefined;
    } else if (frag && opts.explicit) {
      body = body.slice(0, hashIdx);
      hash = safeDecodePath(frag);
    }
  }

  if (!line) {
    const cm = /^(.+?):(\d+)(?:(?::\d+)|(?:-(\d+)))?$/.exec(body);
    if (cm) {
      body = cm[1];
      line = Number(cm[2]) || undefined;
      endLine = Number(cm[3]) || undefined;
      if (line && endLine && endLine < line) endLine = undefined;
    }
  }

  if (!body) return null;
  if (opts.explicit) {
    if (EXPLICIT_FORBIDDEN.test(body)) return null;
  } else {
    if (!PATH_CHARS.test(body) || body.startsWith('-') || !/\p{L}/u.test(body)) return null;
    if (!body.includes('/') && !/\.[A-Za-z0-9]{1,10}$/.test(body)) return null;
  }

  return {
    path: body,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(hash ? { hash } : {}),
  };
}

export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-');
}

const extOf = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] || '').toLowerCase();

export function previewKindFor(path: string, isText: boolean): 'md' | 'svg' | null {
  if (!isText) return null;
  const ext = extOf(path);
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'md';
  if (ext === 'svg') return 'svg';
  return null;
}

export function defaultPreviewMode(
  path: string,
  isText: boolean,
  target?: { line?: number; find?: string },
): 'preview' | 'code' {
  return previewKindFor(path, isText) && !target?.line && !target?.find ? 'preview' : 'code';
}

export function openPreviewTab(state: PreviewState, path: string, opts: OpenFileOptions = {}): PreviewState {
  const existing = state.tabs.find((t) => t.path === path);
  if (existing) {
    const updated: PreviewTab = {
      path,
      line: opts.line,
      endLine: opts.endLine,
      find: opts.find,
      hash: opts.hash,
      rev: existing.rev + 1,
    };
    return {
      tabs: state.tabs.map((t) => (t.path === path ? updated : t)),
      active: path,
    };
  }
  const nextTab: PreviewTab = {
    path,
    line: opts.line,
    endLine: opts.endLine,
    find: opts.find,
    hash: opts.hash,
    rev: 1,
  };
  let tabs = [...state.tabs, nextTab];
  if (tabs.length > MAX_TABS) {
    const dropIdx = tabs.findIndex((t) => t.path !== state.active && t.path !== path);
    if (dropIdx >= 0) tabs = [...tabs.slice(0, dropIdx), ...tabs.slice(dropIdx + 1)];
  }
  return { tabs, active: path };
}

export function closePreviewTab(state: PreviewState, path: string): PreviewState {
  const idx = state.tabs.findIndex((t) => t.path === path);
  if (idx < 0) return state;
  const tabs = state.tabs.filter((t) => t.path !== path);
  if (!tabs.length) return EMPTY_PREVIEW;
  if (state.active !== path) return { tabs, active: state.active };
  const nextActive = tabs[Math.min(idx, tabs.length - 1)].path;
  return { tabs, active: nextActive };
}

/** Maximum width the preview panel may take while leaving at least 340 px for the chat alongside sibling panels. */
export function maxPreviewWidth(containerWidth: number, siblingWidth = 0): number {
  const min = 320;
  const available = Math.max(0, containerWidth - siblingWidth);
  return Math.round(Math.max(min, Math.min(available - 340, Math.round(available * 0.72))));
}

export function clampPreviewWidth(width: number, containerWidth: number, siblingWidth = 0): number {
  const min = 320;
  const max = maxPreviewWidth(containerWidth, siblingWidth);
  return Math.round(Math.min(Math.max(width, min), max));
}
