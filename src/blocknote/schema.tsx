/**
 * Folio's BlockNote schema: the defaults plus a font and a size for any run of
 * text.
 *
 * The font style stores a key from Folio's curated list (src/lib/fonts.ts),
 * not a CSS value, so it renders through the same font variables as the rest
 * of Folio. Size is stored as `Npx` (src/lib/cssUnits.ts). Text with neither
 * is in the document's font at its paragraph or heading size.
 *
 * Adding a style or block here? Raise SCHEMA_VERSION in
 * workers/folio-api/src/room/protocol.ts: a tab still running the old schema
 * deletes text whose style it doesn't know, so the room has to refuse it.
 */
import { BlockNoteSchema, createStyleSpec, defaultStyleSpecs } from "@blocknote/core";
import { fontCssValue } from "@/lib/fonts";

const styledSpan = (css: "fontFamily" | "fontSize", value: string) => {
  const dom = document.createElement("span");
  dom.style[css] = value;
  return { dom, contentDOM: dom };
};

// Plain elements, not React ones: React fills its element in a moment too late,
// so the cursor for the first letter typed in a new style lands before it.
const Font = createStyleSpec(
  { type: "font", propSchema: "string" },
  { render: (key) => styledSpan("fontFamily", fontCssValue(key)) },
);

const FontSize = createStyleSpec(
  { type: "fontSize", propSchema: "string" },
  { render: (size) => styledSpan("fontSize", size) },
);

export const folioSchema = BlockNoteSchema.create({
  styleSpecs: { ...defaultStyleSpecs, font: Font, fontSize: FontSize },
});
