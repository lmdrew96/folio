/**
 * What the editor toolbar's buttons and menus do to the document. Each works
 * on the selection, or on the cursor's block when nothing is selected, and is
 * one undo step.
 */
import { mapTableCell } from "@blocknote/core";
import {
  FilePanelExtension,
  insertOrUpdateBlockForSlashMenu,
  SuggestionMenu,
  TableHandlesExtension,
} from "@blocknote/core/extensions";
import type { folioSchema } from "./schema";

export type FolioEditor = typeof folioSchema.BlockNoteEditor;
type FolioBlock = typeof folioSchema.Block;
type FolioPartial = typeof folioSchema.PartialBlock;

export type Alignment = "left" | "center" | "right";
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;
/** Block types a line can be switched to and back from. */
export type LineType =
  | "bulletListItem"
  | "numberedListItem"
  | "checkListItem"
  | "toggleListItem"
  | "quote"
  | "codeBlock";
export type MediaType = "image" | "video" | "audio" | "file";

const targetBlocks = (editor: FolioEditor): FolioBlock[] =>
  editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];

/** Run `change`, which leaves the text where it is, and put the selection back.
 *  BlockNote moves the cursor to the next block when it has to rebuild one: a
 *  table, or formatted text turning into code. */
const keepingSelection = (editor: FolioEditor, change: () => void): void => {
  const { from, to } = editor.prosemirrorState.selection;
  change();
  const now = editor.prosemirrorState.selection;
  if (now.from !== from || now.to !== to) editor._tiptapEditor.commands.setTextSelection({ from, to });
};

const updateEach = (editor: FolioEditor, update: (b: FolioBlock) => FolioPartial): void => {
  const blocks = targetBlocks(editor).filter((b) => Array.isArray(b.content)); // not tables or media
  keepingSelection(editor, () =>
    editor.transact(() => {
      for (const b of blocks) editor.updateBlock(b, update(b));
    }),
  );
};

/** 0 is a plain paragraph. */
export const setHeading = (editor: FolioEditor, level: 0 | HeadingLevel): void =>
  updateEach(editor, () =>
    level === 0 ? { type: "paragraph" } : { type: "heading", props: { level, isToggleable: false } },
  );

/** Switch the lines to `type`, or back to paragraphs if they all are already. */
export const toggleLineType = (editor: FolioEditor, type: LineType): void => {
  const off = targetBlocks(editor).every((b) => b.type === type);
  updateEach(editor, () => ({ type: off ? "paragraph" : type }));
};

/** A heading that folds the lines nested under it. */
export const toggleFoldingHeading = (editor: FolioEditor): void =>
  updateEach(editor, (b) =>
    b.type === "heading"
      ? { type: "heading", props: { isToggleable: !b.props.isToggleable } }
      : { type: "heading", props: { level: 2, isToggleable: true } },
  );

/** Align lines, or the selected cells when the cursor is in a table. */
export const setAlignment = (editor: FolioEditor, textAlignment: Alignment): void => {
  const table = editor.getTextCursorPosition().block;
  if (table.type !== "table") {
    editor.transact(() => {
      for (const b of targetBlocks(editor)) {
        if ("textAlignment" in b.props) editor.updateBlock(b, { props: { textAlignment } } as FolioPartial);
      }
    });
    return;
  }
  const selected = editor.getExtension(TableHandlesExtension)?.getCellSelection();
  if (!selected) return;
  const rows = table.content.rows.map((row) => ({ ...row, cells: row.cells.map((cell) => mapTableCell(cell)) }));
  for (const { row, col } of selected.cells) rows[row].cells[col].props.textAlignment = textAlignment;
  keepingSelection(editor, () =>
    editor.updateBlock(table, { type: "table", content: { ...table.content, rows } }),
  );
};

/** The alignment the toolbar shows for the cursor's block or cell. */
export const currentAlignment = (editor: FolioEditor, block: FolioBlock): Alignment => {
  let value: unknown;
  if (block.type === "table") {
    const cell = editor.getExtension(TableHandlesExtension)?.getCellSelection()?.from;
    const found = cell && block.content.rows[cell.row]?.cells[cell.col];
    value = found && mapTableCell(found).props.textAlignment;
  } else if ("textAlignment" in block.props) {
    value = block.props.textAlignment;
  }
  return value === "center" || value === "right" ? value : "left";
};

/** Put a new block on the cursor's line if it's empty, otherwise below it. */
const insertBlock = (editor: FolioEditor, block: FolioPartial): FolioBlock =>
  editor.transact(() => {
    const here = editor.getTextCursorPosition().block;
    if (here.content === undefined) {
      // On an image or divider there's no line to replace, so start one.
      const [line] = editor.insertBlocks([{ type: "paragraph" }], here, "after");
      editor.setTextCursorPosition(line);
    }
    return insertOrUpdateBlockForSlashMenu(editor, block);
  });

export const insertTable = (editor: FolioEditor): void => {
  const cells = () => ({ cells: ["", "", ""] });
  insertBlock(editor, { type: "table", content: { type: "tableContent", rows: [cells(), cells()] } });
};

export const insertDivider = (editor: FolioEditor): void => {
  insertBlock(editor, { type: "divider" });
};

/** An empty image, video, audio or file block, with its panel open. */
export const insertMedia = (editor: FolioEditor, type: MediaType): void => {
  const block = insertBlock(editor, { type });
  editor.getExtension(FilePanelExtension)?.showMenu(block.id);
};

/** The panel for choosing what an existing media block shows. */
export const openMediaPanel = (editor: FolioEditor, blockId: string): void =>
  editor.getExtension(FilePanelExtension)?.showMenu(blockId);

export const openEmojiPicker = (editor: FolioEditor): void =>
  editor.getExtension(SuggestionMenu)?.openSuggestionMenu(":", {
    deleteTriggerCharacter: true,
    ignoreQueryLength: true,
  });
