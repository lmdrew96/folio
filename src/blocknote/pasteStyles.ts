/**
 * Turns the colors, fonts and sizes in pasted HTML into Folio's own: colors by
 * name (so they show, and stay readable in both themes), fonts by key, sizes
 * as `Npx`. BlockNote alone keeps a pasted color as raw CSS, which nothing on
 * the page knows how to paint, and drops the other two.
 */
import type { BlockNoteEditorOptions } from "@blocknote/core";
import { cssLengthToPx, normalizeFontSize, parseCssLength } from "../lib/cssUnits";
import { FONT_OPTIONS } from "../lib/fonts";

type Rgb = [r: number, g: number, b: number];

const NAMED: Record<string, Rgb> = {
  red: [255, 0, 0],
  maroon: [128, 0, 0],
  orange: [255, 165, 0],
  yellow: [255, 255, 0],
  olive: [128, 128, 0],
  lime: [0, 255, 0],
  green: [0, 128, 0],
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  teal: [0, 128, 128],
  blue: [0, 0, 255],
  navy: [0, 0, 128],
  purple: [128, 0, 128],
  fuchsia: [255, 0, 255],
  magenta: [255, 0, 255],
  pink: [255, 192, 203],
  brown: [165, 42, 42],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
};

/** `rgb()`, `#hex` or a common name. Anything else — `inherit`, Word's
 *  `windowtext`, something see-through — is null: no color of its own. */
const parseColor = (css: string): Rgb | null => {
  const value = css.trim().toLowerCase();
  if (NAMED[value]) return NAMED[value];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value)?.[1];
  if (hex) {
    const full = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
  }
  const parts = /^rgba?\(([^)]+)\)$/.exec(value)?.[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
  if (!parts || parts.length < 3 || parts.some(Number.isNaN) || (parts[3] ?? 1) < 0.1) return null;
  return [parts[0], parts[1], parts[2]];
};

/** The Folio color of the same hue, and how colorful and light the original is
 *  (0 to 1). Matched by hue, not distance: Folio's colors are muted, so the
 *  nearest one to a bright green would be yellow. */
const describe = ([r, g, b]: Rgb): { name: string; chroma: number; lightness: number } => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const lightness = (max + min) / 2 / 255;
  const sixth = max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  const hue = chroma === 0 ? 0 : sixth * 60;
  const name =
    hue >= 15 && hue < 50 && lightness < 0.35
      ? "brown"
      : hue < 12
        ? "red"
        : hue < 45
          ? "orange"
          : hue < 70
            ? "yellow"
            : hue < 170
              ? "green"
              : hue < 250
                ? "blue"
                : hue < 290
                  ? "purple"
                  : hue < 345
                    ? "pink"
                    : "red";
  return { name, chroma: chroma / 255, lightness };
};

/** Folio's name for a text color, or null for ordinary text: black, white and
 *  the near-blacks documents and websites use for body copy. */
export const pastedTextColor = (css: string): string | null => {
  const rgb = parseColor(css);
  if (!rgb) return null;
  const { name, chroma, lightness } = describe(rgb);
  if (lightness < 0.12 || lightness > 0.95) return null;
  if (chroma >= 0.13) return name;
  return lightness < 0.35 || lightness > 0.8 ? null : "gray";
};

/** Folio's name for a highlight, or null for a page's own background. */
export const pastedHighlight = (css: string): string | null => {
  const rgb = parseColor(css);
  if (!rgb) return null;
  const { name, chroma, lightness } = describe(rgb);
  if (chroma >= 0.06) return name;
  return lightness < 0.2 || lightness > 0.95 ? null : "gray";
};

/** The key of the Folio font a CSS font-family starts with, or null. */
export const pastedFont = (family: string): string | null => {
  const plain = (name: string) =>
    name
      .toLowerCase()
      .replace(/["']/g, "")
      .replace(/ (thin|extralight|light|regular|medium|semibold|extrabold|bold|black|variable|pro|4)\b/g, "")
      .trim();
  const wanted = plain(family.split(",")[0]);
  return FONT_OPTIONS.find((f) => plain(f.label) === wanted)?.key ?? null;
};

/** Google Docs' own sizes for Heading 1 to 6, in points. */
const DOCS_HEADING_PT = [20, 16, 14, 12, 11, 11];

/**
 * A pasted size as `Npx`, or null for Folio's normal size. Normal means what
 * the source calls normal: 11pt in Docs and Word, and on a website (sizes in
 * px) the usual range for body text, or whatever its headings happen to be.
 */
export const pastedFontSize = (css: string, headingLevel = 0): string | null => {
  const length = parseCssLength(css);
  if (!length) return null;
  if (length.unit === "px") {
    if (headingLevel || (length.n >= 13 && length.n <= 18)) return null;
  } else {
    const px = cssLengthToPx(css);
    const normal = cssLengthToPx(`${headingLevel ? DOCS_HEADING_PT[headingLevel - 1] : 11}pt`);
    if (px === null || normal === null || Math.abs(px - normal) < 0.1) return null;
  }
  return normalizeFontSize(css);
};

const INLINE = new Set(
  "A,ABBR,B,CITE,CODE,DEL,EM,FONT,I,INS,LABEL,MARK,S,SMALL,SPAN,STRIKE,STRONG,SUB,SUP,U".split(","),
);

/** The first value found on the way up from `el`. */
const inherited = (el: HTMLElement | null, read: (el: HTMLElement) => string | null | undefined): string => {
  for (let at = el; at; at = at.parentElement) {
    const value = read(at);
    if (value && value !== "inherit") return value;
  }
  return "";
};

/** Rewrite pasted HTML so each run of text carries Folio's own styles. */
export const withFolioStyles = (html: string): string => {
  // Made by BlockNote: already in these terms.
  if (html.includes("data-style-type")) return html;
  const { body } = new DOMParser().parseFromString(html, "text/html");

  const texts: Text[] = [];
  const walker = body.ownerDocument.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */);
  while (walker.nextNode()) texts.push(walker.currentNode as Text);

  const wraps = texts.map((text): [Text, Record<string, string | null>] => {
    const el = text.parentElement;
    // Space between blocks isn't text; wrapping it would make it a paragraph.
    if (!el || (!text.data.trim() && !INLINE.has(el.tagName))) return [text, {}];
    if (el.closest("pre, code")) return [text, {}];
    const level = Number(el.closest("h1, h2, h3, h4, h5, h6")?.tagName[1] ?? 0);
    const color = inherited(el, (e) => e.style.color || e.getAttribute("color"));
    const highlight = inherited(el, (e) => (INLINE.has(e.tagName) ? e.style.backgroundColor : null));
    return [
      text,
      {
        // A link has its own color.
        textColor: el.closest("a") ? null : pastedTextColor(color),
        backgroundColor: pastedHighlight(highlight),
        font: pastedFont(inherited(el, (e) => e.style.fontFamily || e.getAttribute("face"))),
        fontSize: pastedFontSize(
          inherited(el, (e) => (cssLengthToPx(e.style.fontSize) === null ? null : e.style.fontSize)),
          level,
        ),
      },
    ];
  });

  for (const el of body.querySelectorAll<HTMLElement>("*")) {
    if (!el.style) continue; // SVG in some browsers
    if (!INLINE.has(el.tagName)) {
      // A shaded paragraph or table cell.
      const shade = pastedHighlight(el.style.backgroundColor);
      if (shade) el.setAttribute("data-background-color", shade);
    }
    for (const property of ["color", "background-color", "background", "font-family", "font-size"]) {
      el.style.removeProperty(property);
    }
  }

  for (const [text, styles] of wraps) {
    const { parentNode, nextSibling } = text;
    let run: Node = text;
    for (const [type, value] of Object.entries(styles)) {
      if (!value) continue;
      const span = body.ownerDocument.createElement("span");
      span.setAttribute("data-style-type", type);
      span.setAttribute("data-value", value);
      span.appendChild(run);
      run = span;
    }
    if (run !== text) parentNode?.insertBefore(run, nextSibling);
  }
  return body.innerHTML;
};

/** Marks in the clipboard HTML of Google Docs, Word, LibreOffice and Pages. */
const FROM_A_WORD_PROCESSOR = /docs-internal-guid|schemas-microsoft-com|mso-|LibreOffice|Cocoa HTML Writer/;

/** Plain text that BlockNote might read as Markdown. Broader than its own
 *  check, which it doesn't export; it still makes the decision. */
const MIGHT_BE_MARKDOWN = /[*`|]|\b_|_\b|~~|==|\+\+|\]\(|^\s*(#{1,6}|-|\d+\.|>)\s|^(-{2,}|=+)$/m;

type PasteHandler = NonNullable<BlockNoteEditorOptions<any, any, any>["pasteHandler"]>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * BlockNote's paste, except for formatted text from elsewhere. BlockNote
 * prefers Markdown when the plain text looks like it, which a Docs page with a
 * numbered list does; that would lose its formatting.
 */
export const pasteHandler: PasteHandler = ({ event, editor, defaultPasteHandler }) => {
  const data = event.clipboardData;
  const html = data?.getData("text/html");
  const inCode = editor.prosemirrorState.selection.$from.parent.type.spec.code;
  // Kinds BlockNote prefers to HTML.
  const better = ["vscode-editor-data", "blocknote/html", "text/markdown"].some((type) => data?.types.includes(type));
  if (!html || inCode || better) return defaultPasteHandler();
  if (!FROM_A_WORD_PROCESSOR.test(html) && MIGHT_BE_MARKDOWN.test(data?.getData("text/plain") ?? "")) {
    return defaultPasteHandler();
  }
  editor.pasteHTML(withFolioStyles(html));
  return true;
};
