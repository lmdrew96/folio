/**
 * Pictures added from the writer's own device: which files count, and where
 * they go in the document.
 */
import { IMAGE_TYPES, MAX_IMAGE_BYTES, TOO_LARGE, WRONG_TYPE } from "../../workers/folio-api/src/images";
import type { FolioEditor } from "./commands";
import { asOwnStep } from "./undo";

/** Where a picture goes: next to a block, or into an image block already there. */
export type ImagePlace = { blockId: string; where: "before" | "after" | "into" };

/** Why a file can't be added, or null when it can. */
export const refusal = (file: File): string | null =>
  !IMAGE_TYPES.includes(file.type) ? WRONG_TYPE : file.size > MAX_IMAGE_BYTES ? TOO_LARGE : null;

/** The files in a paste or drop, when files are what it's about. Copying text
 *  from Word or a spreadsheet brings a picture of it along; that's still text. */
export const filesIn = (data: DataTransfer | null): File[] => {
  if (!data?.files.length || data.types.includes("blocknote/html")) return [];
  const html = data.getData("text/html");
  if (html && new DOMParser().parseFromString(html, "text/html").body.textContent?.trim()) return [];
  return [...data.files];
};

/** Beside the cursor. On an empty line the picture goes above it, so the
 *  cursor stays put and typing carries on underneath. */
export const placeAtCursor = (editor: FolioEditor): ImagePlace => {
  const { block } = editor.getTextCursorPosition();
  const empty = Array.isArray(block.content) && block.content.length === 0;
  return { blockId: block.id, where: empty ? "before" : "after" };
};

/** Where a drop at this point on the screen goes: above or below the nearest
 *  block, or at the end when it's off the text. */
export const placeAtPoint = (editor: FolioEditor, x: number, y: number): ImagePlace => {
  const element = document
    .elementsFromPoint(x, y)
    .find((el) => editor.domElement?.contains(el) && el.closest(".bn-block"))
    ?.closest<HTMLElement>(".bn-block");
  if (element?.dataset.id && editor.getBlock(element.dataset.id)) {
    const { top, bottom } = element.getBoundingClientRect();
    return { blockId: element.dataset.id, where: y < (top + bottom) / 2 ? "before" : "after" };
  }
  const last = editor.document[editor.document.length - 1];
  const empty = Array.isArray(last.content) && last.content.length === 0;
  return { blockId: last.id, where: empty ? "before" : "after" };
};

/** Put an uploaded picture in the page and return its block's id, or null if
 *  the image block it was chosen for has been deleted. If the text it was
 *  beside is gone, it goes by the cursor. */
export const putImage = (
  editor: FolioEditor,
  place: ImagePlace,
  props: { url: string; name: string },
): string | null => {
  const there = editor.getBlock(place.blockId);
  if (place.where === "into" && !there) return null;
  const { blockId, where } = there ? place : placeAtCursor(editor);
  return asOwnStep(editor.prosemirrorState, () =>
    where === "into"
      ? editor.updateBlock(blockId, { type: "image", props }).id
      : editor.insertBlocks([{ type: "image", props }], blockId, where)[0].id,
  );
};
