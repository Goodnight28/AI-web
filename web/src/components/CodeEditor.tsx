import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField, Transaction, type Text } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  scrollPastEnd,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, LanguageDescription, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { languages } from '@codemirror/language-data';
import { tags as t } from '@lezer/highlight';

export interface Reveal {
  line?: number;
  endLine?: number;
  /** text to find and highlight (an edit's new text) */
  find?: string;
  /** bump to re-trigger scroll/highlight when the same target is clicked again */
  key?: number;
}

export interface EditorHandle {
  /** the document and its text, taken together so the saved state matches what was sent */
  snapshot(): { doc: Text; text: string };
  markSaved(doc: Text): void;
  /** the text on disk replaces the document and becomes the saved state */
  replaceText(text: string, opts?: { preserveReveal?: boolean }): void;
  openSearch(): void;
}

// Safari on iPhone zooms into any field under 16px
const touch = typeof matchMedia !== 'undefined' && matchMedia('(hover: none)').matches;

const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: 'var(--hl-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted, t.character], color: 'var(--hl-string)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color], color: 'var(--hl-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--hl-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--hl-title)' },
  { tag: [t.propertyName, t.attributeName, t.self], color: 'var(--hl-attr)' },
  { tag: [t.typeName, t.className, t.namespace, t.annotation], color: 'var(--hl-type)' },
  { tag: [t.tagName, t.deleted, t.invalid], color: 'var(--hl-del)' },
  { tag: [t.meta, t.processingInstruction, t.documentMeta], color: 'var(--muted)' },
  { tag: t.heading, color: 'var(--hl-title)', fontWeight: 'bold' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--accent)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: touch ? '16px' : '13px', color: 'var(--text)', backgroundColor: 'var(--bg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55', overscrollBehavior: 'contain' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', border: 'none', borderRight: '1px solid var(--border)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 10px', minWidth: '28px' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--surface-2)', color: 'var(--text-2)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--surface-2) 55%, transparent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--series-1) 28%, transparent)',
  },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--series-1) 14%, transparent)' },
  '&.cm-focused .cm-matchingBracket, .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)', outline: 'none' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--warn) 28%, transparent)', outline: 'none' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'color-mix(in srgb, var(--warn) 55%, transparent)' },
  '.cm-reveal': { backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)' },
  '.cm-specialChar': { color: 'var(--danger)' },
  '.cm-panels': { backgroundColor: 'var(--surface)', color: 'var(--text)' },
  '.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panel.cm-search': { padding: '6px 34px 6px 8px', fontFamily: 'var(--sans)', fontSize: '13px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 6px' },
  '.cm-panel.cm-search br': { flexBasis: '100%', height: 0, content: '""' },
  '.cm-panel.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '3px', fontSize: '12.5px', color: 'var(--text-2)', margin: 0 },
  '.cm-panel.cm-search [name=close]': { position: 'absolute', top: '6px', right: '6px', width: '26px', height: '26px', fontSize: '18px', color: 'var(--text-2)', cursor: 'pointer' },
  '.cm-textfield': {
    fontSize: touch ? '16px' : '13px', padding: '4px 8px', margin: 0, borderRadius: '6px', border: '1px solid var(--border)',
    backgroundColor: 'var(--bg)', color: 'var(--text)', minWidth: 0, flex: '1 1 140px', maxWidth: '320px',
  },
  '.cm-button': {
    fontSize: '12.5px', padding: '4px 10px', margin: 0, borderRadius: '6px', border: '1px solid var(--border)',
    backgroundImage: 'none', backgroundColor: 'var(--surface-2)', color: 'var(--text)', cursor: 'pointer',
  },
});

const phrases = EditorState.phrases.of({
  Find: 'Найти',
  Replace: 'Заменить на',
  next: 'дальше',
  previous: 'назад',
  all: 'все',
  'match case': 'регистр',
  'by word': 'слово целиком',
  regexp: 'regexp',
  replace: 'заменить',
  'replace all': 'заменить все',
  close: 'закрыть',
  'current match': 'текущее совпадение',
  'on line': 'на строке',
  'replaced match on line $': 'заменено на строке $',
  'replaced $ matches': 'заменено: $',
  'Go to line': 'Перейти к строке',
  go: 'перейти',
});

// Lines a chat link pointed at stay tinted until the first edit.
const setReveal = StateEffect.define<{ from: number; to: number }>();
const revealLine = Decoration.line({ class: 'cm-reveal' });
const revealField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (!e.is(setReveal)) continue;
      const b = new RangeSetBuilder<Decoration>();
      for (let n = e.value.from; n <= Math.min(e.value.to, e.value.from + 300); n++) {
        const l = tr.state.doc.line(n);
        b.add(l.from, l.from, revealLine);
      }
      return b.finish();
    }
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

function revealRange(doc: Text, r: Reveal): { from: number; to: number } | null {
  let from = -1;
  let to = -1;
  if (r.find?.trim()) {
    // positions count every line break as one character, as "\n" does here
    from = doc.sliceString(0, doc.length, '\n').indexOf(r.find);
    to = from + r.find.length;
  }
  if (from < 0 && r.line) {
    const startNum = Math.min(Math.max(1, r.line), doc.lines);
    const endNum = r.endLine ? Math.min(Math.max(startNum, r.endLine), doc.lines) : startNum;
    from = doc.line(startNum).from;
    to = doc.line(endNum).to;
  }
  return from < 0 ? null : { from, to };
}

function reveal(view: EditorView, r: Reveal, scroll = true) {
  const { doc } = view.state;
  const range = revealRange(doc, r);
  if (!range) return;
  const effect = setReveal.of({ from: doc.lineAt(range.from).number, to: doc.lineAt(range.to).number });
  if (scroll) {
    view.dispatch({
      selection: { anchor: range.from },
      effects: [EditorView.scrollIntoView(range.from, { y: 'center' }), effect],
    });
  } else {
    view.dispatch({ effects: effect });
  }
}

interface Props {
  path: string;
  text: string;
  readOnly: boolean;
  /** false disables contenteditable (prevents on-screen keyboard on touch devices in read-only previews) */
  editable?: boolean;
  wrap: boolean;
  reveal?: Reveal;
  hidden?: boolean;
  onDirty?: (dirty: boolean) => void;
  onSave?: () => void;
}

export const CodeEditor = forwardRef<EditorHandle, Props>(function CodeEditor({ path, text, readOnly, editable = true, wrap, reveal: rev, hidden, onDirty, onSave }, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef<Text | null>(null);
  const dirty = useRef(false);
  const mounted = useRef(false);
  const revRef = useRef(rev);
  revRef.current = rev;
  const cb = useRef({ onDirty, onSave });
  cb.current = { onDirty, onSave };
  const parts = useMemo(() => ({ lang: new Compartment(), wrap: new Compartment(), ro: new Compartment(), ed: new Compartment() }), []);

  const checkDirty = (doc: Text) => {
    const d = !!saved.current && !doc.eq(saved.current);
    if (d !== dirty.current) {
      dirty.current = d;
      cb.current.onDirty?.(d);
    }
  };

  // One editor per opened file: the parent remounts this component for another path.
  useEffect(() => {
    const state = EditorState.create({
      doc: text,
      extensions: [
        // keep Windows line ends as they are
        /\r\n/.test(text.slice(0, 200_000)) ? EditorState.lineSeparator.of('\r\n') : [],
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(highlightStyle),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        scrollPastEnd(),
        keymap.of([
          { key: 'Mod-s', preventDefault: true, run: () => (cb.current.onSave?.(), true) },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        parts.lang.of([]),
        parts.wrap.of(wrap ? EditorView.lineWrapping : []),
        parts.ro.of(EditorState.readOnly.of(readOnly)),
        parts.ed.of(EditorView.editable.of(editable)),
        EditorView.contentAttributes.of({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
        EditorView.updateListener.of((u) => u.docChanged && checkDirty(u.state.doc)),
        theme,
        phrases,
        revealField,
      ],
    });
    const v = new EditorView({ state, parent: host.current! });
    view.current = v;
    saved.current = state.doc;
    mounted.current = false;
    const lang = LanguageDescription.matchFilename(languages, path.split('/').pop() || '');
    lang
      ?.load()
      .then((support) => view.current === v && v.dispatch({ effects: parts.lang.reconfigure(support) }))
      .catch(() => {});
    if (rev) reveal(v, rev);
    return () => {
      v.destroy();
      view.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    view.current?.dispatch({ effects: parts.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap, parts]);

  useEffect(() => {
    view.current?.dispatch({ effects: parts.ro.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly, parts]);

  useEffect(() => {
    view.current?.dispatch({ effects: parts.ed.reconfigure(EditorView.editable.of(editable)) });
  }, [editable, parts]);

  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    if (view.current && rev && (rev.line || rev.find)) {
      reveal(view.current, rev);
    }
  }, [rev?.line, rev?.endLine, rev?.find, rev?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useImperativeHandle(
    ref,
    () => ({
      snapshot() {
        const s = view.current!.state;
        // sliceDoc, unlike doc.toString(), joins lines with the file's own line break
        return { doc: s.doc, text: s.sliceDoc() };
      },
      markSaved(doc) {
        saved.current = doc;
        checkDirty(view.current!.state.doc);
      },
      replaceText(text, opts) {
        const v = view.current!;
        const next = v.state.toText(text);
        // touch only the changed middle, so the cursor and scroll stay put;
        // "\n" for every line break keeps string offsets equal to document positions
        const x = v.state.doc.sliceString(0, v.state.doc.length, '\n');
        const y = next.sliceString(0, next.length, '\n');
        if (x !== y) {
          let a = 0;
          while (a < x.length && a < y.length && x[a] === y[a]) a++;
          let b = 0;
          while (b < x.length - a && b < y.length - a && x[x.length - 1 - b] === y[y.length - 1 - b]) b++;
          v.dispatch({
            changes: { from: a, to: x.length - b, insert: next.slice(a, y.length - b) },
            annotations: Transaction.addToHistory.of(false),
          });
        }
        saved.current = v.state.doc;
        checkDirty(v.state.doc);
        if (opts?.preserveReveal && revRef.current) {
          reveal(v, revRef.current, false);
        }
      },
      openSearch() {
        if (view.current) openSearchPanel(view.current);
      },
    }),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  return <div className="files-editor" ref={host} hidden={hidden} />;
});
