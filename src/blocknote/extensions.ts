/**
 * Folio's additions to the BlockNote editor:
 *   - smartTypography: quotes, dashes, ellipsis and arrows as you type, and
 *     `---` on a line of its own for a divider
 *   - carryFormatting: Enter keeps the font, styles and alignment going, and
 *     Tab keeps the styles waiting to be typed
 *   - attribution: the quiet marginal tick showing who last edited a block
 *   - undoSelection: puts the cursor back where it was on undo/redo (ported
 *     from NugNotes, which hit the same y-prosemirror bug)
 */
import { createExtension, type BlockNoteEditor } from "@blocknote/core";
import {
  AllSelection,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import type { Attrs, Mark, Node } from "@tiptap/pm/model";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
  yUndoPluginKey,
  type getRelativeSelection,
} from "y-prosemirror";
import { relativeTime } from "@/lib/time";
import { smartTypography } from "./typography";
import { dispatchAlone } from "./undo";

// ---------------------------------------------------------------------------
// Smart typography
// ---------------------------------------------------------------------------

/** The last conversion, so Backspace right after it puts back what was typed
 *  (the same escape hatch TipTap's input rules had). */
type LastFix = { from: number; to: number; typed: string } | null;
const typographyKey = new PluginKey<LastFix>("folioTypography");

/**
 * On the third hyphen of `---` alone on a line, make it a divider with the
 * cursor on the line below. BlockNote has this rule too, but by then the first
 * two hyphens are already a dash.
 */
const turnIntoDivider = (view: EditorView): boolean => {
  const { selection, schema } = view.state;
  const { $from } = selection;
  const line = cursorBlock(view.state)?.content;
  // "—" is what iOS makes of two hyphens.
  if (line?.type.name !== "paragraph" || !/^(--|–|—)$/.test(line.textContent)) return false;
  if ($from.parentOffset !== line.content.size) return false;

  const marks = $from.marks().filter((m) => !STAYS_BEHIND.has(m.type.name));
  // First what was typed, so that's what undo brings back.
  view.dispatch(view.state.tr.replaceWith($from.start(), $from.pos, schema.text("---", marks)));

  const { tr } = view.state;
  const $end = view.state.selection.$from;
  const start = $end.before();
  tr.replaceWith(start, $end.after(), schema.nodes.divider.create());
  // The line below: one nested under this, or the next block if it's text.
  const $below = tr.doc.resolve(start + 1);
  const next = $below.nodeAfter?.firstChild ?? tr.doc.resolve($below.after()).nodeAfter;
  if (!next?.firstChild?.isTextblock) {
    tr.insert($below.after(), schema.nodes.blockContainer.create(null, schema.nodes.paragraph.create()));
  }
  tr.setSelection(Selection.near(tr.doc.resolve(start + 1), 1));
  dispatchAlone(view, tr.scrollIntoView());
  // After, because BlockNote giving the new line its id clears them.
  if (view.state.selection.$from.parent.content.size === 0) view.dispatch(view.state.tr.setStoredMarks(marks));
  return true;
};

const typographyPlugin = new Plugin<LastFix>({
  key: typographyKey,
  state: {
    init: () => null,
    apply: (tr, value) => {
      const meta = tr.getMeta(typographyKey) as LastFix | undefined;
      if (meta !== undefined) return meta;
      // Anything else that changes the document, or moves the caret, ends it.
      return tr.docChanged || tr.selectionSet ? null : value;
    },
  },
  props: {
    handleTextInput(view, from, to, text) {
      const { state } = view;
      const $from = state.doc.resolve(from);
      if ($from.parent.type.spec.code) return false; // code blocks stay literal
      if ($from.marks().some((m) => m.type.name === "code")) return false;
      if (text === "-" && from === to && turnIntoDivider(view)) return true;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼") + text;
      const fix = smartTypography(before);
      if (!fix) return false;
      const start = from - (fix.remove - text.length);
      if (start < $from.start()) return false;
      const typed = before.slice(before.length - fix.remove);
      const tr = state.tr.insertText(fix.insert, start, to);
      tr.setMeta(typographyKey, { from: start, to: start + fix.insert.length, typed });
      view.dispatch(tr);
      return true;
    },
    handleKeyDown(view, event) {
      if (event.key !== "Backspace" || event.metaKey || event.ctrlKey || event.altKey) return false;
      const last = typographyKey.getState(view.state);
      const { selection } = view.state;
      if (!last || !selection.empty || selection.from !== last.to) return false;
      const tr = view.state.tr.insertText(last.typed, last.from, last.to);
      tr.setMeta(typographyKey, null);
      view.dispatch(tr);
      return true;
    },
  },
});

export const smartTypographyExtension = createExtension({
  key: "folioSmartTypography",
  prosemirrorPlugins: [typographyPlugin],
});

// ---------------------------------------------------------------------------
// Carry formatting across Enter
// ---------------------------------------------------------------------------
//
// BlockNote splits a block by adding a bare paragraph, which drops both the
// text styles at the cursor and the block's own alignment and colors. Enter
// notes them before BlockNote handles the key, and they're put on the new
// empty line in the same step, so one undo takes back both.

/** Styles that belong to the words they're on, not to the writing after them. */
const STAYS_BEHIND = new Set(["link", "code"]);
const CARRIED_PROPS = ["textAlignment", "textColor", "backgroundColor"];

type Carry = { marks: readonly Mark[]; type: string; attrs: Attrs; blockId: unknown; split: boolean } | null;
const carryKey = new PluginKey<Carry>("folioCarryFormatting");

/** The text block the cursor is in and the BlockNote block around it, or null
 *  where Enter isn't a new line of prose (tables, code). */
const cursorBlock = ({ selection: { $from } }: EditorState): { content: Node; blockId: unknown } | null => {
  if ($from.depth < 1 || !$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  const container = $from.node($from.depth - 1);
  return container.type.name === "blockContainer" ? { content: $from.parent, blockId: container.attrs.id } : null;
};

const formattingToCarry = (state: EditorState): Carry => {
  const block = cursorBlock(state);
  // The line after a heading starts as plain body text, as in a word processor.
  if (!block || block.content.type.name === "heading") return null;
  const marks = (state.storedMarks ?? state.selection.$from.marks()).filter(
    (m) => !STAYS_BEHIND.has(m.type.name) && !m.type.spec.blocknoteIgnore,
  );
  return { marks, type: block.content.type.name, attrs: block.content.attrs, blockId: block.blockId, split: false };
};

const carryFormattingPlugin = new Plugin<Carry>({
  key: carryKey,
  state: {
    init: () => null,
    apply: (tr, value) => {
      const noted = tr.getMeta(carryKey) as Carry | undefined;
      if (noted !== undefined) return noted;
      if (!value || !tr.docChanged || tr.getMeta("appendedTransaction")) return value;
      // The first change after Enter is the split; any later one ends it.
      return value.split ? null : { ...value, split: true };
    },
  },
  props: {
    handleKeyDown(view, event) {
      if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
      view.dispatch(view.state.tr.setMeta(carryKey, formattingToCarry(view.state)));
      return false; // BlockNote still does the split
    },
  },
  appendTransaction(trs, oldState, state) {
    if (!trs.some((tr) => tr.docChanged)) return null;
    const carry = carryKey.getState(state);
    if (!carry?.split) return keepPendingStyles(oldState, state);
    const block = cursorBlock(state);
    // Text already after the cursor keeps its own formatting.
    if (!block || !state.selection.empty || block.content.content.size > 0) return null;
    const { type, attrs } = block.content;
    if (type.name !== "paragraph" && type.name !== carry.type) return null;

    const tr = state.tr;
    if (block.blockId !== carry.blockId) {
      const pos = state.selection.$from.before();
      for (const prop of CARRIED_PROPS) {
        if (prop in attrs && prop in carry.attrs && attrs[prop] !== carry.attrs[prop]) {
          tr.setNodeAttribute(pos, prop, carry.attrs[prop]);
        }
      }
    }
    // Last, because any document change clears the stored marks.
    if (tr.docChanged || !sameMarks(state.storedMarks ?? [], carry.marks)) tr.setStoredMarks(carry.marks);
    return tr.docChanged || tr.storedMarksSet ? tr : null;
  },
});

/** Styles waiting for the next letter are cleared by any change to the document.
 *  Put them back if the cursor's own line didn't change: it was indented with
 *  Tab, say, or someone else edited another one. */
const keepPendingStyles = (before: EditorState, after: EditorState): Transaction | null => {
  if (!before.storedMarks || after.storedMarks || !before.selection.empty || !after.selection.empty) return null;
  const was = cursorBlock(before);
  const is = cursorBlock(after);
  const untouched =
    was &&
    is &&
    was.blockId === is.blockId &&
    was.content.content.eq(is.content.content) &&
    before.selection.$from.parentOffset === after.selection.$from.parentOffset;
  return untouched ? after.tr.setStoredMarks(before.storedMarks) : null;
};

const sameMarks = (a: readonly Mark[], b: readonly Mark[]): boolean =>
  a.length === b.length && a.every((m, i) => m.eq(b[i]));

export const carryFormattingExtension = createExtension({
  key: "folioCarryFormatting",
  // List items handle Enter themselves; the formatting has to be noted first.
  runsBefore: [
    "bullet-list-item-shortcuts",
    "numbered-list-item-shortcuts",
    "check-list-item-shortcuts",
    "toggle-list-item-shortcuts",
  ],
  prosemirrorPlugins: [carryFormattingPlugin],
});

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

export type BlockAttribution = { author: string; name: string; lastEditedAt: number };
type AttributionState = { map: Map<string, BlockAttribution>; decorations: DecorationSet };

const attributionKey = new PluginKey<AttributionState>("folioAttribution");

/** A node decoration per attributed block, with the class and data-author
 *  globals.css's `.ProseMirror .folio-attr` rules draw
 *  the tick: hidden for human writers until hover, faintly present for Cleo. */
const buildDecorations = (doc: EditorState["doc"], map: Map<string, BlockAttribution>) => {
  if (map.size === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "blockContainer") return true;
    const a = map.get(node.attrs.id as string);
    if (a) {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: "folio-attr",
          "data-author": a.author === "claude" ? "claude" : "human",
          title: `${a.name} · edited ${relativeTime(a.lastEditedAt)}`,
        }),
      );
    }
    return true; // nested blocks have their own ticks
  });
  return DecorationSet.create(doc, decorations);
};

const attributionPlugin = new Plugin<AttributionState>({
  key: attributionKey,
  state: {
    init: () => ({ map: new Map(), decorations: DecorationSet.empty }),
    apply: (tr, value, _old, newState) => {
      const map = tr.getMeta(attributionKey) as Map<string, BlockAttribution> | undefined;
      if (map) return { map, decorations: buildDecorations(newState.doc, map) };
      if (!tr.docChanged) return value;
      return { map: value.map, decorations: value.decorations.map(tr.mapping, tr.doc) };
    },
  },
  props: {
    decorations: (state) => attributionKey.getState(state)?.decorations,
  },
});

export const attributionExtension = createExtension({
  key: "folioAttribution",
  prosemirrorPlugins: [attributionPlugin],
});

/** Hand the editor a fresh blockId → attribution map (no document change, so
 *  it's never saved and never lands in undo history). */
export function setAttribution(
  editor: BlockNoteEditor<any, any, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  map: Map<string, BlockAttribution>,
): void {
  editor.transact((tr) => {
    tr.setMeta(attributionKey, map).setMeta("addToHistory", false);
  });
}

// ---------------------------------------------------------------------------
// Undo selection (from NugNotes src/editor/undo-selection.ts)
// ---------------------------------------------------------------------------
//
// y-prosemirror saves the cursor for each undo step as a Yjs relative
// position. Undoing a change re-creates removed text as new Yjs items, so a
// pointer into removed text (splitting a line with Return) lands elsewhere,
// and the saved spot is only handed over after the undo has redrawn. So each
// undo step also keeps the plain document and selection from just before the
// change; when undo brings the document back to exactly that, the selection
// is restored as-is, otherwise y-prosemirror's relative position is the guess.

type Doc = EditorState["doc"];
type BeforeChange = { doc: Doc; selection: Selection };
type StackItemEvent = { stackItem: { meta: Map<unknown, unknown> } };

const beforeChangeKey = new PluginKey<BeforeChange>("folioBeforeChange");

const undoSelectionPlugin = new Plugin<BeforeChange>({
  key: beforeChangeKey,
  state: {
    init: (_config, state) => ({ doc: state.doc, selection: state.selection }),
    // Transactions plugins append (BlockNote giving a new block its id) keep
    // the state from before the original, or a split is remembered half-done.
    apply: (tr, value, oldState) =>
      tr.getMeta("appendedTransaction") ? value : { doc: oldState.doc, selection: oldState.selection },
  },
  view: (view) => {
    const undoManager = yUndoPluginKey.getState(view.state)?.undoManager;
    if (!undoManager) return {};

    const remember = ({ stackItem }: StackItemEvent) => {
      const beforeChange = beforeChangeKey.getState(view.state);
      if (beforeChange) stackItem.meta.set(beforeChangeKey, beforeChange);
    };

    const restore = ({ stackItem }: StackItemEvent) => {
      const binding = ySyncPluginKey.getState(view.state)?.binding;
      if (binding) {
        // y-prosemirror parks its saved spot on the binding after the undo,
        // so the next remote update would jump the cursor there.
        queueMicrotask(() => {
          binding.beforeTransactionSelection = null;
        });
      }
      const { doc, tr } = view.state;
      const beforeChange = stackItem.meta.get(beforeChangeKey) as BeforeChange | undefined;
      const selection = beforeChange?.doc.eq(doc)
        ? Selection.fromJSON(doc, beforeChange.selection.toJSON())
        : binding && fromRelativeSelection(binding, stackItem.meta.get(binding), doc);
      if (selection) view.dispatch(tr.setSelection(selection).setMeta("addToHistory", false));
    };

    undoManager.on("stack-item-added", remember);
    undoManager.on("stack-item-popped", restore);
    return {
      destroy: () => {
        undoManager.off("stack-item-added", remember);
        undoManager.off("stack-item-popped", restore);
      },
    };
  },
});

type Binding = NonNullable<ReturnType<typeof ySyncPluginKey.getState>>["binding"];

const fromRelativeSelection = (binding: NonNullable<Binding>, saved: unknown, doc: Doc): Selection | null => {
  const relSel = saved as ReturnType<typeof getRelativeSelection> | undefined;
  if (!relSel?.anchor || !relSel.head) return null;
  if (relSel.type === "all") return new AllSelection(doc);
  const anchor = relativePositionToAbsolutePosition(binding.doc, binding.type, relSel.anchor, binding.mapping);
  const head = relativePositionToAbsolutePosition(binding.doc, binding.type, relSel.head, binding.mapping);
  if (anchor === null || head === null) return null;
  if (relSel.type === "node") return NodeSelection.create(doc, anchor);
  return TextSelection.between(doc.resolve(anchor), doc.resolve(head));
};

export const undoSelectionExtension = createExtension({
  key: "folioUndoSelection",
  prosemirrorPlugins: [undoSelectionPlugin],
});
