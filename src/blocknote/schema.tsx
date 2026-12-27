/**
 * Folio's BlockNote schema — the defaults plus a per-selection font — and the
 * selection bubble.
 *
 * The font style stores a key from Folio's curated list (src/lib/fonts.ts),
 * not a CSS value, so it renders through the same font variables as the rest
 * of Folio. Text with no font style is in the document's font.
 */
import { BlockNoteSchema, defaultStyleSpecs } from "@blocknote/core";
import {
  createReactStyleSpec,
  FormattingToolbar,
  FormattingToolbarController,
  getFormattingToolbarItems,
} from "@blocknote/react";
import { fontCssValue } from "@/lib/fonts";

const Font = createReactStyleSpec(
  { type: "font", propSchema: "string" },
  {
    render: ({ value, contentRef }) => (
      <span data-font={value} style={{ fontFamily: fontCssValue(value) }} ref={contentRef} />
    ),
  },
);

export const folioSchema = BlockNoteSchema.create({
  styleSpecs: { ...defaultStyleSpecs, font: Font },
});

/** Controls the always-visible row (components/EditorToolbar.tsx) already
 *  has; the selection bubble leaves them out so no control shows twice. */
const IN_STATIC_TOOLBAR = new Set([
  "blockTypeSelect",
  "boldStyleButton",
  "italicStyleButton",
  "underlineStyleButton",
  "strikeStyleButton",
  "createLinkButton",
]);

const FolioToolbar = () => {
  const rest = getFormattingToolbarItems().filter((item) => !IN_STATIC_TOOLBAR.has(String(item.key)));
  return <FormattingToolbar>{rest}</FormattingToolbar>;
};

/** The selection bubble: what the static row doesn't carry (colors, alignment,
 *  nesting, table and file tools). Render inside BlockNoteView with `formattingToolbar={false}`. */
export const FolioFormattingToolbar = () => <FormattingToolbarController formattingToolbar={FolioToolbar} />;
