/**
 * Find & replace. The search lives in an editor plugin, so matches stay right
 * as the text changes; components/FindReplace.tsx is the bar that drives it.
 *
 * Text blocks are immutable, so each one's matches are remembered: an edit
 * re-searches only the block it touched, however long the document is.
 */
import { createExtension } from "@blocknote/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "y-prosemirror";
import type { FolioEditor } from "./commands";

export type FindOptions = { matchCase: boolean; wholeWord: boolean };
export type FindMatch = { from: number; to: number };

type FindState = {
  pattern: RegExp | null;
  /** Matches by text block, relative to the block's start; for `pattern` only. */
  cache: WeakMap<Node, FindMatch[]>;
  matches: FindMatch[];
  /** Index of the current match, or -1. */
  active: number;
  /** The current match is the first at or after this position. */
  at: number;
  decorations: DecorationSet;
};
type FindMeta = { pattern?: RegExp | null; at?: number };

/** Matches painted at once. A search for "e" can have tens of thousands, and
 *  only the ones around the current match are anywhere near the screen. */
const MAX_PAINTED = 600;

const findKey = new PluginKey<FindState>("folioFind");

/**
 * Compile a query. Quotes match in any form: Folio curls them as they're
 * typed, so the page has “ ” ‘ ’ where the keyboard gives " and '.
 */
export const findPattern = (query: string, { matchCase, wholeWord }: FindOptions): RegExp | null => {
  if (!query) return null;
  const folded = query
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/["“”]/g, '["“”]')
    .replace(/['‘’]/g, "['‘’]");
  // Not \b, which would treat every accented letter as a word edge.
  const source = wholeWord ? `(?<![\\p{L}\\p{N}_])${folded}(?![\\p{L}\\p{N}_])` : folded;
  return new RegExp(source, `gu${matchCase ? "" : "i"}`);
};

/** Matches in one text block. Its text is searched as a whole, so formatting
 *  inside a word doesn't hide it; anything inline that isn't text ends a run,
 *  since a position after it wouldn't line up. */
const matchesInBlock = (block: Node, pattern: RegExp): FindMatch[] => {
  const matches: FindMatch[] = [];
  let run = "";
  let start = 0;
  const search = () => {
    for (const m of run.matchAll(pattern)) matches.push({ from: start + m.index, to: start + m.index + m[0].length });
    run = "";
  };
  block.forEach((child, offset) => {
    if (!child.isText) return search();
    if (!run) start = offset;
    run += child.text;
  });
  search();
  return matches;
};

/** Every match in the document, in order. */
export const findMatches = (
  doc: Node,
  pattern: RegExp,
  cache: WeakMap<Node, FindMatch[]> = new WeakMap(),
): FindMatch[] => {
  const all: FindMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let found = cache.get(node);
    if (!found) cache.set(node, (found = matchesInBlock(node, pattern)));
    for (const m of found) all.push({ from: pos + 1 + m.from, to: pos + 1 + m.to });
    return false;
  });
  return all;
};

const NOTHING = { matches: [], active: -1, decorations: DecorationSet.empty };

const locate = (doc: Node, base: Pick<FindState, "pattern" | "cache" | "at">, known?: FindMatch[]): FindState => {
  const { pattern, cache, at } = base;
  if (!pattern) return { ...base, ...NOTHING };
  const matches = known ?? findMatches(doc, pattern, cache);
  if (matches.length === 0) return { ...base, ...NOTHING };
  const active = Math.max(0, matches.findIndex((m) => m.from >= at)); // past the last, back to the first
  const first = Math.max(0, Math.min(active - MAX_PAINTED / 2, matches.length - MAX_PAINTED));
  const decorations = matches
    .slice(first, first + MAX_PAINTED)
    .map((m, i) =>
      Decoration.inline(m.from, m.to, {
        class: first + i === active ? "folio-find folio-find-active" : "folio-find",
      }),
    );
  return { ...base, matches, active, decorations: DecorationSet.create(doc, decorations) };
};

const findPlugin = new Plugin<FindState>({
  key: findKey,
  state: {
    init: () => ({ pattern: null, cache: new WeakMap(), at: 0, ...NOTHING }),
    apply(tr, value) {
      const meta = tr.getMeta(findKey) as FindMeta | undefined;
      if (!meta && (!tr.docChanged || !value.pattern)) return value;
      const pattern = meta?.pattern === undefined ? value.pattern : meta.pattern;
      // Undo and other people's edits replace the whole document; the current
      // match then keeps its position rather than jumping to the end.
      const moved = tr.mapping.mapResult(value.at);
      return locate(
        tr.doc,
        {
          pattern,
          cache: pattern === value.pattern ? value.cache : new WeakMap(),
          at: meta?.at ?? (moved.deleted ? value.at : moved.pos),
        },
        !tr.docChanged && pattern === value.pattern ? value.matches : undefined,
      );
    },
  },
  props: {
    decorations: (state) => findKey.getState(state)?.decorations,
  },
});

export const findExtension = createExtension({ key: "folioFind", prosemirrorPlugins: [findPlugin] });

/** Open any folded toggle around the current match, then bring it into view. */
const reveal = (view: EditorView): void => {
  const match = view.dom.querySelector(".folio-find-active");
  for (let block = match?.closest(".bn-block-outer"); block; block = block.parentElement?.closest(".bn-block-outer")) {
    // A toggle's own line stays visible, so only the blocks around the match's.
    const parent = block.parentElement?.closest(".bn-block-outer");
    parent
      ?.querySelector<HTMLElement>(
        ':scope > .bn-block > .bn-block-content .bn-toggle-wrapper[data-show-children="false"] .bn-toggle-button',
      )
      ?.click();
  }
  match?.scrollIntoView({ block: "nearest" }); // scroll-margin in globals.css keeps it off the edge
};

const update = (editor: FolioEditor, meta: FindMeta): void => {
  const view = editor.prosemirrorView;
  view.dispatch(view.state.tr.setMeta(findKey, meta).setMeta("addToHistory", false));
  reveal(view);
};

/** Search for `query`, starting from the cursor. */
export const search = (editor: FolioEditor, query: string, options: FindOptions): void =>
  update(editor, { pattern: findPattern(query, options), at: editor.prosemirrorState.selection.from });

export const clearSearch = (editor: FolioEditor): void => {
  const view = editor.prosemirrorView;
  if (view && !view.isDestroyed) view.dispatch(view.state.tr.setMeta(findKey, { pattern: null }));
};

/** Go to the next match (1) or the previous one (-1), around the ends. */
export const stepMatch = (editor: FolioEditor, by: 1 | -1): void => {
  const { matches, active } = readSearch(editor.prosemirrorState);
  if (active !== -1) update(editor, { at: matches[(active + by + matches.length) % matches.length].from });
};

export const readSearch = (state: EditorState): Pick<FindState, "matches" | "active"> =>
  findKey.getState(state) ?? NOTHING;

/** Swap a match for plain text in the formatting its first letter had. */
const replaceMatch = (tr: Transaction, doc: Node, { from, to }: FindMatch, text: string): void => {
  if (text) tr.replaceWith(from, to, doc.type.schema.text(text, doc.nodeAt(from)?.marks));
  else tr.delete(from, to);
};

/** Dispatch as an undo step of its own, not merged with typing around it. */
const dispatchAlone = (view: EditorView, tr: Transaction): void => {
  const undoManager = yUndoPluginKey.getState(view.state)?.undoManager;
  undoManager?.stopCapturing();
  view.dispatch(tr);
  undoManager?.stopCapturing();
};

/** Replace the current match and move on to the next. */
export const replaceCurrent = (editor: FolioEditor, text: string): void => {
  const view = editor.prosemirrorView;
  const { matches, active } = readSearch(view.state);
  if (active === -1) return;
  const { tr, doc } = view.state;
  replaceMatch(tr, doc, matches[active], text);
  dispatchAlone(view, tr.setMeta(findKey, { at: matches[active].from + text.length }));
  reveal(view);
};

export const replaceEvery = (editor: FolioEditor, text: string): void => {
  const view = editor.prosemirrorView;
  const { matches } = readSearch(view.state);
  if (matches.length === 0) return;
  const { tr, doc } = view.state;
  // Last to first, so the positions still to come don't move.
  for (let i = matches.length - 1; i >= 0; i--) replaceMatch(tr, doc, matches[i], text);
  dispatchAlone(view, tr);
};

/** Put the cursor back in the page, on the current match if there is one. */
export const returnToMatch = (editor: FolioEditor): void => {
  const { matches, active } = readSearch(editor.prosemirrorState);
  if (active !== -1) editor._tiptapEditor.commands.setTextSelection(matches[active]);
  editor.focus();
};
