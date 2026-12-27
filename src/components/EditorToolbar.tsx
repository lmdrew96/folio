"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useEditorState } from "@blocknote/react";
import type { Id } from "@/lib/ids";
import {
  currentAlignment,
  insertDivider,
  insertMedia,
  insertTable,
  openEmojiPicker,
  openMediaPanel,
  setAlignment,
  setHeading,
  toggleFoldingHeading,
  toggleLineType,
  type Alignment,
  type FolioEditor,
  type HeadingLevel,
  type LineType,
  type MediaType,
} from "@/blocknote/commands";
import { useDropdownMenu } from "@/lib/useDropdownMenu";
import { useRovingToolbar } from "@/lib/useRovingToolbar";
import { useKeepInViewport } from "@/lib/useKeepInViewport";
import { toolsToTuck, type Unit } from "@/lib/toolbarFit";
import { BODY_FONT_SIZE_PX, fontSizeToDialValue } from "@/lib/cssUnits";
import { EXPORT_FORMATS, type ExportFormat } from "@/lib/export";
import { FONT_OPTIONS, fontCssValue } from "@/lib/fonts";
import { useFolioMutation, useFolioQuery } from "@/lib/folioData";
import { InputForm } from "./InputForm";
import { fieldKeepsItsKeys, focusField, ToolbarMenu, ToolbarMenuHeading, ToolbarMenuItem } from "./ToolbarMenu";

/** Average adult silent-reading speed, for the "min read" estimate. */
const WORDS_PER_MINUTE = 238;

const HEADING_LEVELS: HeadingLevel[] = [1, 2, 3, 4, 5, 6];
const FONT_SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 64];

/** Text colors and highlights, by the name BlockNote stores. Their values are
 *  the --folio-text-* and --folio-wash-* tokens in globals.css. */
const COLORS = ["gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"];
/** The house highlight comes first: "orange" is painted as Folio's coral. */
const HIGHLIGHTS = ["orange", ...COLORS.filter((c) => c !== "orange")];
const textColorValue = (name: string): string => `var(--folio-text-${name})`;
const highlightValue = (name: string): string =>
  name === "orange" ? "var(--folio-highlight)" : `var(--folio-wash-${name})`;
const capitalized = (s: string): string => s[0].toUpperCase() + s.slice(1);

const ALIGNMENTS: { value: Alignment; label: string }[] = [
  { value: "left", label: "Left" },
  { value: "center", label: "Center" },
  { value: "right", label: "Right" },
];
const LISTS: { type: LineType; label: string; icon: string }[] = [
  { type: "bulletListItem", label: "Bulleted list", icon: "•" },
  { type: "numberedListItem", label: "Numbered list", icon: "1." },
  { type: "checkListItem", label: "Checklist", icon: "☑" },
];
const MEDIA_LABELS: Record<MediaType, string> = { image: "Image", video: "Video", audio: "Audio", file: "File" };
const isMedia = (type: string): type is MediaType => type in MEDIA_LABELS;

export type OutlineHeading = { nodeId: string; level: number; text: string };

export const countWords = (text: string): number => {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
};

const parseWordGoal = (input: string) => Math.round(Number(input.replace(/[,\s_]/g, "")));

const BUTTON =
  "inline-flex min-h-9 min-w-9 items-center justify-center rounded-md px-2 text-sm text-foreground transition hover:bg-chip aria-pressed:bg-chip disabled:opacity-50";

/** What the toolbar reflects, read from the editor after every transaction —
 *  which includes a style switched on for the text about to be typed. */
function readState(editor: FolioEditor) {
  try {
    const styles = editor.getActiveStyles();
    const block = editor.getTextCursorPosition().block;
    const props = block.props as Record<string, unknown>;
    return {
      bold: Boolean(styles.bold),
      italic: Boolean(styles.italic),
      underline: Boolean(styles.underline),
      strike: Boolean(styles.strike),
      font: styles.font as string | undefined,
      fontSize: fontSizeToDialValue(styles.fontSize as string | undefined),
      textColor: (styles.textColor as string | undefined) ?? "default",
      highlight: (styles.backgroundColor as string | undefined) ?? "default",
      link: editor.getSelectedLinkUrl(),
      blockType: block.type as string,
      headingLevel: block.type === "heading" ? Number(block.props.level) : 0,
      foldingHeading: block.type === "heading" && Boolean(block.props.isToggleable),
      alignment: currentAlignment(editor, block),
      canIndent: editor.canNestBlock(),
      canOutdent: editor.canUnnestBlock(),
      media: isMedia(block.type)
        ? {
            id: block.id,
            type: block.type,
            url: String(props.url ?? ""),
            name: String(props.name ?? ""),
            caption: String(props.caption ?? ""),
            // Absent on a plain file, which has nothing to preview.
            showPreview: props.showPreview as boolean | undefined,
          }
        : null,
    };
  } catch {
    // Before the view mounts there's no selection to read.
    return null;
  }
}
type ToolbarState = NonNullable<ReturnType<typeof readState>>;

/** One entry in the toolbar. In the row it's either loose buttons or a menu;
 *  tucked into ⋯ the buttons sit in a line of their own and a menu becomes an
 *  item that opens in place. */
type Tool = Unit & { label: string } & (
    | { buttons: (done?: () => void) => ReactNode }
    | {
        trigger: ReactNode;
        triggerClassName?: string;
        form?: boolean;
        disabled?: boolean;
        content: (done: () => void) => ReactNode;
      }
  );

/**
 * Folio's one formatting toolbar for BlockNote documents: every editor tool,
 * in a single row that stays put while the page scrolls. What doesn't fit
 * moves into the ⋯ menu. Tools act on the editor's selection, so they keep
 * focus in the page (mousedown is prevented) and hand it back after.
 */
export function EditorToolbar({
  editor,
  documentId,
  editable,
  wordCount,
  selectedWordCount,
  findOpen,
  onToggleFind,
  outlineOpen,
  onToggleOutline,
  onExport,
}: {
  editor: FolioEditor;
  documentId: Id<"documents">;
  editable: boolean;
  wordCount: number;
  selectedWordCount: number;
  findOpen: boolean;
  onToggleFind: () => void;
  outlineOpen: boolean;
  onToggleOutline: () => void;
  onExport: (format: ExportFormat) => Promise<void>;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const roving = useRovingToolbar(barRef);
  const state = useEditorState({ editor, selector: () => readState(editor) });
  const disabled = !editable || state === null;
  const toText = () => editor.focus();

  const words = useWordReadout(documentId, wordCount, selectedWordCount);

  /** A button that acts on the text. `done` is given inside the ⋯ menu. */
  const button = (
    label: string,
    content: ReactNode,
    act: () => void,
    { pressed, off = false, done }: { pressed?: boolean; off?: boolean; done?: () => void } = {},
  ) => (
    <button
      type="button"
      role={done && (pressed === undefined ? "menuitem" : "menuitemcheckbox")}
      aria-label={label}
      title={label}
      aria-pressed={done ? undefined : pressed}
      aria-checked={done ? pressed : undefined}
      disabled={disabled || off}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        act();
        if (done) done();
        else toText();
      }}
      className={`${BUTTON} aria-checked:bg-chip`}
    >
      <span aria-hidden="true">{content}</span>
    </button>
  );

  /** A button that shows or hides something beside the page. */
  const panelButton = (label: string, short: string, open: boolean, toggle: () => void, done?: () => void) =>
    done ? (
      <ToolbarMenuItem
        selected={open}
        onPick={() => {
          done();
          toggle();
        }}
      >
        {label}
      </ToolbarMenuItem>
    ) : (
      <button
        type="button"
        aria-pressed={open}
        title={label}
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
        className={`${BUTTON} border border-line px-3`}
      >
        {short}
      </button>
    );

  const tools: Tool[] = [
    {
      id: "history",
      group: 0,
      rank: 1,
      label: "Undo and redo",
      buttons: (done) => (
        <>
          {button("Undo", "↶", () => editor.undo(), { done })}
          {button("Redo", "↷", () => editor.redo(), { done })}
        </>
      ),
    },
    {
      id: "style",
      group: 1,
      rank: 0,
      label: "Paragraph style",
      buttons: () => (
        <select
          aria-label="Paragraph style"
          title="Paragraph style"
          value={state?.blockType === "paragraph" || state?.headingLevel ? String(state.headingLevel) : "other"}
          disabled={disabled}
          onChange={(e) => {
            setHeading(editor, Number(e.target.value) as 0 | HeadingLevel);
            toText();
          }}
          className="min-h-9 w-28 rounded-md border border-line bg-transparent px-2 text-sm text-foreground disabled:opacity-50 pointer-coarse:text-base [&>option]:bg-page"
        >
          <option value="0">Paragraph</option>
          {HEADING_LEVELS.map((level) => (
            <option key={level} value={level}>
              Heading {level}
            </option>
          ))}
          {state && state.blockType !== "paragraph" && !state.headingLevel && (
            <option value="other" disabled>
              Other
            </option>
          )}
        </select>
      ),
    },
    {
      id: "font",
      group: 1,
      rank: 4,
      label: "Font",
      trigger: (
        <>
          <span className="w-24 truncate text-left">
            {FONT_OPTIONS.find((f) => f.key === state?.font)?.label ?? "Document font"}
          </span>
          <Caret />
        </>
      ),
      triggerClassName: "border border-line",
      content: (done) => (
        <>
          <ToolbarMenuItem
            icon={<span style={{ fontFamily: "var(--folio-prose-font)" }}>Aa</span>}
            selected={!state?.font}
            onPick={() => {
              editor.removeStyles({ font: "" });
              done();
            }}
          >
            Document font
          </ToolbarMenuItem>
          {FONT_OPTIONS.map((f) => (
            <ToolbarMenuItem
              key={f.key}
              icon={<span style={{ fontFamily: fontCssValue(f.key) }}>Aa</span>}
              selected={f.key === state?.font}
              onPick={() => {
                editor.addStyles({ font: f.key });
                done();
              }}
            >
              {f.label}
            </ToolbarMenuItem>
          ))}
        </>
      ),
    },
    {
      id: "size",
      group: 1,
      rank: 9,
      label: "Font size",
      trigger: (
        <>
          <span className="min-w-6 text-left tabular-nums">{state?.fontSize || "Size"}</span>
          <Caret />
        </>
      ),
      triggerClassName: "border border-line",
      content: (done) => (
        <>
          <ToolbarMenuItem
            selected={!state?.fontSize}
            hint={state?.headingLevel ? undefined : BODY_FONT_SIZE_PX}
            onPick={() => {
              editor.removeStyles({ fontSize: "" });
              done();
            }}
          >
            Normal size
          </ToolbarMenuItem>
          {FONT_SIZES.map((px) => (
            <ToolbarMenuItem
              key={px}
              selected={state?.fontSize === String(px)}
              onPick={() => {
                editor.addStyles({ fontSize: `${px}px` });
                done();
              }}
            >
              {px}
            </ToolbarMenuItem>
          ))}
        </>
      ),
    },
    {
      id: "marks",
      group: 2,
      rank: 3,
      label: "Bold, italic, underline, strikethrough",
      buttons: (done) => (
        <>
          {button("Bold", <b>B</b>, () => editor.toggleStyles({ bold: true }), { pressed: state?.bold ?? false, done })}
          {button("Italic", <i>I</i>, () => editor.toggleStyles({ italic: true }), {
            pressed: state?.italic ?? false,
            done,
          })}
          {button("Underline", <u>U</u>, () => editor.toggleStyles({ underline: true }), {
            pressed: state?.underline ?? false,
            done,
          })}
          {button("Strikethrough", <s>S</s>, () => editor.toggleStyles({ strike: true }), {
            pressed: state?.strike ?? false,
            done,
          })}
        </>
      ),
    },
    {
      id: "color",
      group: 3,
      rank: 11,
      label: "Text color",
      trigger: (
        <span
          className="border-b-2 px-0.5 leading-tight"
          style={{ borderColor: state && state.textColor !== "default" ? textColorValue(state.textColor) : "currentColor" }}
        >
          A
        </span>
      ),
      content: (done) => (
        <ColorChoices
          names={COLORS}
          current={state?.textColor}
          defaultLabel="Default color"
          swatch={(name) => <span style={{ color: name ? textColorValue(name) : undefined }}>A</span>}
          onPick={(name) => {
            if (name) editor.addStyles({ textColor: name });
            else editor.removeStyles({ textColor: "" });
            done();
          }}
        />
      ),
    },
    {
      id: "highlight",
      group: 3,
      rank: 12,
      label: "Highlight",
      trigger: (
        <span
          className="rounded-sm px-1"
          style={{ background: highlightValue(state && state.highlight !== "default" ? state.highlight : "orange") }}
        >
          ab
        </span>
      ),
      content: (done) => (
        <ColorChoices
          names={HIGHLIGHTS}
          current={state?.highlight}
          defaultLabel="No highlight"
          swatch={(name) => (
            <span className="rounded-sm px-1" style={{ background: name ? highlightValue(name) : undefined }}>
              ab
            </span>
          )}
          onPick={(name) => {
            if (name) editor.addStyles({ backgroundColor: name });
            else editor.removeStyles({ backgroundColor: "" });
            done();
          }}
        />
      ),
    },
    {
      id: "link",
      group: 4,
      rank: 10,
      label: state?.link ? "Edit link" : "Link",
      trigger: <span className="text-ink-blue">Link</span>,
      triggerClassName: state?.link ? "bg-chip" : undefined,
      form: true,
      content: (done) => (
        <InputForm
          fieldLabel="Link address"
          placeholder="https://…"
          inputMode="url"
          initialValue={state?.link ?? ""}
          validate={(v) => (/^\S+$/.test(v) ? null : "A link can't contain spaces.")}
          onApply={(url) => {
            // With nothing selected, the address becomes the link's text.
            editor.createLink(url, editor.getSelectedText() ? undefined : url);
          }}
          done={done}
        />
      ),
    },
    {
      id: "align",
      group: 5,
      rank: 13,
      label: "Align",
      trigger: (
        <>
          <AlignIcon to={state?.alignment ?? "left"} />
          <Caret />
        </>
      ),
      content: (done) =>
        ALIGNMENTS.map((a) => (
          <ToolbarMenuItem
            key={a.value}
            icon={<AlignIcon to={a.value} />}
            selected={state?.alignment === a.value}
            onPick={() => {
              setAlignment(editor, a.value);
              done();
            }}
          >
            {a.label}
          </ToolbarMenuItem>
        )),
    },
    {
      id: "lists",
      group: 5,
      rank: 5,
      label: "Lists",
      trigger: (
        <>
          <span>Lists</span>
          <Caret />
        </>
      ),
      triggerClassName: LISTS.some((l) => l.type === state?.blockType) ? "bg-chip" : undefined,
      content: (done) => <LineChoices choices={LISTS} current={state?.blockType} editor={editor} done={done} />,
    },
    {
      id: "indent",
      group: 5,
      rank: 14,
      label: "Indent",
      buttons: (done) => (
        <>
          {button("Outdent", "⇤", () => editor.unnestBlock(), { off: !state?.canOutdent, done })}
          {button("Indent", "⇥", () => editor.nestBlock(), { off: !state?.canIndent, done })}
        </>
      ),
    },
    {
      id: "insert",
      group: 6,
      rank: 0,
      label: "Insert",
      trigger: (
        <>
          <span>Insert</span>
          <Caret />
        </>
      ),
      content: (done) => <InsertChoices editor={editor} state={state} done={done} />,
    },
    ...(state?.media
      ? [
          {
            id: "media",
            group: 6,
            rank: 2,
            label: `${MEDIA_LABELS[state.media.type]} options`,
            trigger: (
              <>
                <span>{MEDIA_LABELS[state.media.type]}</span>
                <Caret />
              </>
            ),
            // Remounts for another block, so a half-typed caption can't land on it.
            content: (done: () => void) => (
              <MediaChoices key={state.media!.id} editor={editor} media={state.media!} done={done} />
            ),
          },
        ]
      : []),
    {
      id: "find",
      group: 7,
      rank: 8,
      label: "Find & replace",
      buttons: (done) => panelButton("Find & replace", "Find", findOpen, onToggleFind, done),
    },
    {
      id: "outline",
      group: 7,
      rank: 6,
      label: "Outline",
      buttons: (done) => panelButton("Outline", "Outline", outlineOpen, onToggleOutline, done),
    },
    {
      id: "words",
      group: 7,
      rank: 7,
      label: words.label,
      trigger: (
        <span className="tabular-nums" aria-live="polite">
          {words.text}
        </span>
      ),
      triggerClassName: "px-3 text-ink-blue",
      form: true,
      disabled: false,
      content: words.form,
    },
  ];

  const tucked = useTuckedTools(barRef, tools);
  const shown = tools.filter((t) => !tucked.includes(t.id));
  const inRow = (t: Tool) => (
    <div key={t.id} data-tool={t.id} className="flex shrink-0 items-center gap-1 whitespace-nowrap">
      {"buttons" in t ? (
        t.buttons()
      ) : (
        <ToolbarMenu
          label={t.label}
          trigger={t.trigger}
          triggerClassName={`${BUTTON} ${t.triggerClassName ?? ""}`}
          disabled={t.disabled ?? disabled}
          form={t.form}
          returnFocus={toText}
        >
          {t.content}
        </ToolbarMenu>
      )}
    </div>
  );
  const LAST_LEFT_GROUP = 6; // find, outline and word count sit at the right end

  return (
    // role="toolbar" is only honest alongside useRovingToolbar (one tab stop,
    // arrow keys within).
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Formatting"
      aria-orientation="horizontal"
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
      className="flex shrink-0 items-center gap-1 border-b border-line bg-bar px-3 py-1.5 sm:px-6 print:hidden"
    >
      {shown
        .filter((t) => t.group <= LAST_LEFT_GROUP)
        .flatMap((t, i, row) => [
          i > 0 && row[i - 1].group !== t.group && (
            <span key={`before-${t.id}`} aria-hidden="true" className="mx-1.5 h-5 w-px shrink-0 bg-line" />
          ),
          inRow(t),
        ])}
      <div className="ml-auto flex items-center gap-1">
        {shown.filter((t) => t.group > LAST_LEFT_GROUP).map(inRow)}
        <div data-tool="more" className="shrink-0">
          <MoreMenu tools={tools.filter((t) => tucked.includes(t.id))} returnFocus={toText} onExport={onExport} />
        </div>
      </div>
    </div>
  );
}

/** The ids of tools that don't fit in the row right now. Re-measured whenever
 *  the bar or any tool in it changes size, before the browser paints. */
function useTuckedTools(barRef: RefObject<HTMLDivElement | null>, tools: Tool[]): string[] {
  const [tucked, setTucked] = useState<string[]>([]);
  const widths = useRef(new Map<string, number>()); // a tucked tool keeps its last width
  const units = useRef<Unit[]>([]);
  const ids = tools.map((t) => t.id).join();

  useEffect(() => {
    units.current = [...tools, { id: "more", group: 7, rank: 0 }];
  });

  const shownKey = `${ids}|${tucked.join()}`;
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => {
      const style = getComputedStyle(bar);
      const available = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      for (const el of bar.querySelectorAll<HTMLElement>("[data-tool]")) {
        widths.current.set(el.dataset.tool!, el.offsetWidth);
      }
      const next = toolsToTuck(units.current, widths.current, available);
      flushSync(() => setTucked((prev) => (prev.join() === next.join() ? prev : next)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    for (const el of bar.querySelectorAll("[data-tool]")) observer.observe(el);
    return () => observer.disconnect();
  }, [barRef, shownKey]);

  return tucked;
}

const Caret = () => (
  <span aria-hidden="true" className="ml-1 text-xs text-muted">
    ▾
  </span>
);

/** Three lines of text, set to one side. */
const AlignIcon = ({ to }: { to: Alignment }) => {
  const short = { left: 3, center: 5, right: 7 }[to];
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d={`M2 4h12M${short - 1} 8h8M2 12h12`} strokeLinecap="round" />
    </svg>
  );
};

/** "Default" and then each named color. Picks undefined for the default. */
function ColorChoices({
  names,
  current,
  defaultLabel,
  swatch,
  onPick,
}: {
  names: string[];
  current: string | undefined;
  defaultLabel: string;
  swatch: (name?: string) => ReactNode;
  onPick: (name?: string) => void;
}) {
  return (
    <>
      <ToolbarMenuItem icon={swatch()} selected={current === "default"} onPick={() => onPick()}>
        {defaultLabel}
      </ToolbarMenuItem>
      {names.map((name) => (
        <ToolbarMenuItem key={name} icon={swatch(name)} selected={current === name} onPick={() => onPick(name)}>
          {names === HIGHLIGHTS && name === "orange" ? "Coral" : capitalized(name)}
        </ToolbarMenuItem>
      ))}
    </>
  );
}

/** Choices that switch the current lines to a type, or back to paragraphs. */
function LineChoices({
  choices,
  current,
  editor,
  done,
}: {
  choices: { type: LineType; label: string; icon: string }[];
  current: string | undefined;
  editor: FolioEditor;
  done: () => void;
}) {
  return choices.map((c) => (
    <ToolbarMenuItem
      key={c.type}
      icon={c.icon}
      selected={current === c.type}
      onPick={() => {
        toggleLineType(editor, c.type);
        done();
      }}
    >
      {c.label}
    </ToolbarMenuItem>
  ));
}

/** The Insert menu: new things first, then ways to change the current line. */
function InsertChoices({
  editor,
  state,
  done,
}: {
  editor: FolioEditor;
  state: ToolbarState | null;
  done: () => void;
}) {
  // Focus goes back to the page first: the panel and the emoji list open from there.
  const after = (act: () => void) => () => {
    done();
    act();
  };
  return (
    <>
      <ToolbarMenuItem icon="▦" onPick={after(() => insertTable(editor))}>
        Table
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="▣" onPick={after(() => insertMedia(editor, "image"))}>
        Image
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="—" onPick={after(() => insertDivider(editor))}>
        Divider
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="☺" onPick={after(() => openEmojiPicker(editor))}>
        Emoji
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="▷" onPick={after(() => insertMedia(editor, "video"))}>
        Video
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="♪" onPick={after(() => insertMedia(editor, "audio"))}>
        Audio
      </ToolbarMenuItem>
      <ToolbarMenuItem icon="▤" onPick={after(() => insertMedia(editor, "file"))}>
        File
      </ToolbarMenuItem>
      <ToolbarMenuHeading>Turn this line into</ToolbarMenuHeading>
      <LineChoices
        choices={[
          { type: "quote", label: "Quote", icon: "❝" },
          { type: "toggleListItem", label: "Toggle", icon: "▸" },
          { type: "codeBlock", label: "Code block", icon: "{ }" },
        ]}
        current={state?.blockType}
        editor={editor}
        done={done}
      />
      <ToolbarMenuItem
        icon="▸"
        selected={state?.foldingHeading ?? false}
        onPick={() => {
          toggleFoldingHeading(editor);
          done();
        }}
      >
        Toggle heading
      </ToolbarMenuItem>
    </>
  );
}

/** What can be done to the image, video, audio or file the cursor is on. */
function MediaChoices({
  editor,
  media,
  done,
}: {
  editor: FolioEditor;
  media: NonNullable<ToolbarState["media"]>;
  done: () => void;
}) {
  const [editing, setEditing] = useState<"caption" | "name" | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editing) focusField(ref.current);
  }, [editing]);

  if (editing) {
    return (
      <div ref={ref}>
        <InputForm
          key={editing}
          fieldLabel={editing === "caption" ? "Caption" : "Name"}
          initialValue={media[editing]}
          onApply={(v) => editor.updateBlock(media.id, { props: { [editing]: v } })}
          onClear={() => editor.updateBlock(media.id, { props: { [editing]: "" } })}
          clearLabel={media[editing] ? "Clear" : undefined}
          done={done}
        />
      </div>
    );
  }

  const open = async () => {
    // Opened before the await, or the browser blocks it as a pop-up.
    const tab = window.open("", "_blank");
    try {
      const url = new URL((await editor.resolveFileUrl?.(media.url)) ?? media.url, window.location.href);
      if (!tab || !/^(https?|blob):$/.test(url.protocol)) throw new Error("not something a tab can open");
      tab.opener = null;
      tab.location.href = url.href;
    } catch (e) {
      tab?.close();
      console.error("Folio: couldn't open the file", e);
    }
  };

  return (
    <>
      <ToolbarMenuItem
        onPick={() => {
          done();
          openMediaPanel(editor, media.id);
        }}
      >
        {media.url ? "Replace…" : "Choose…"}
      </ToolbarMenuItem>
      <ToolbarMenuItem onPick={() => setEditing("caption")}>Caption…</ToolbarMenuItem>
      <ToolbarMenuItem onPick={() => setEditing("name")}>Rename…</ToolbarMenuItem>
      {media.url && (
        <ToolbarMenuItem
          onPick={() => {
            void open();
            done();
          }}
        >
          Open in a new tab
        </ToolbarMenuItem>
      )}
      {media.showPreview !== undefined && (
        <ToolbarMenuItem
          selected={media.showPreview}
          onPick={() => {
            editor.updateBlock(media.id, { props: { showPreview: !media.showPreview } });
            done();
          }}
        >
          Show preview
        </ToolbarMenuItem>
      )}
      <ToolbarMenuItem
        onPick={() => {
          editor.removeBlocks([media.id]);
          done();
        }}
      >
        Delete
      </ToolbarMenuItem>
    </>
  );
}

/** "N words · N min read", and the form behind it that sets the word goal. */
function useWordReadout(documentId: Id<"documents">, wordCount: number, selectedWordCount: number) {
  const doc = useFolioQuery("documents:get", { documentId });
  const setWordGoal = useFolioMutation("documents:setWordGoal");
  const goal = doc?.wordGoal;
  const minutes = Math.max(1, Math.ceil(wordCount / WORDS_PER_MINUTE));
  const words =
    selectedWordCount > 0
      ? `${selectedWordCount.toLocaleString()} / ${wordCount.toLocaleString()} words`
      : goal
        ? `${wordCount.toLocaleString()} / ${goal.toLocaleString()} words`
        : `${wordCount.toLocaleString()} words`;

  return {
    label: `${words}, ${minutes} min read — ${goal ? "edit" : "set a"} word goal`,
    text: (
      <>
        {words}
        <span className="hidden 2xl:inline"> · {minutes} min read</span>
      </>
    ),
    form: (done: () => void) => (
      <InputForm
        fieldLabel="Word count goal"
        placeholder="e.g. 2000"
        inputMode="numeric"
        initialValue={goal ? String(goal) : ""}
        validate={(v) => {
          const n = parseWordGoal(v);
          return Number.isFinite(n) && n >= 1 ? null : "Enter a whole number of words, 1 or more.";
        }}
        onApply={(v) => void setWordGoal({ documentId, wordGoal: parseWordGoal(v) })}
        onClear={goal ? () => void setWordGoal({ documentId, wordGoal: null }) : undefined}
        clearLabel="Clear goal"
        done={done}
      />
    ),
  };
}

/** The outline rail beside the page: the document's headings, to jump to. */
export function OutlineRail({
  headings,
  onJump,
}: {
  headings: OutlineHeading[];
  onJump: (id: string) => void;
}) {
  return (
    <nav
      aria-label="Outline"
      className="flex w-full shrink-0 flex-col gap-1 px-4 text-sm md:sticky md:px-0 md:top-10 md:w-52 md:self-start print:hidden"
    >
      <span className="mb-1 font-serif text-lg text-muted">Outline</span>
      {headings.length === 0 ? (
        <p className="text-sm text-muted">Headings you add show up here.</p>
      ) : (
        headings.map((h) => (
          <button
            key={h.nodeId}
            type="button"
            onClick={() => onJump(h.nodeId)}
            style={{ paddingLeft: `${(h.level - 1) * 12 + 10}px` }}
            className="block min-h-9 w-full truncate rounded-md pr-2 text-left text-muted transition hover:bg-chip hover:text-foreground"
          >
            {h.text || "Untitled heading"}
          </button>
        ))
      )}
    </nav>
  );
}

/** The ⋯ menu at the right end of the toolbar: the tools that didn't fit in the
 *  row, then the export formats. A tool with choices of its own opens in place,
 *  so nothing has to fit beside this menu on a phone. */
function MoreMenu({
  tools,
  returnFocus,
  onExport,
}: {
  tools: Tool[];
  returnFocus: () => void;
  onExport: (format: ExportFormat) => Promise<void>;
}) {
  const { open, setOpen, close, rootRef, triggerRef, onTriggerKeyDown, onPanelKeyDown } = useDropdownMenu(returnFocus);
  const panelRef = useKeepInViewport<HTMLDivElement>(open);
  const [insideId, setInsideId] = useState<string | null>(null);
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [failed, setFailed] = useState(false);
  const found = open ? tools.find((t) => t.id === insideId) : undefined;
  const inside = found && "content" in found ? found : undefined;

  useEffect(() => {
    if (!insideId) return;
    const panel = panelRef.current;
    if (panel?.querySelector("input")) focusField(panel);
    else panel?.querySelector("button")?.focus();
  }, [insideId, panelRef]);

  const pickExport = async (format: ExportFormat) => {
    setBusy(format);
    setFailed(false);
    try {
      // Close first so the menu isn't on the page when PDF opens the print dialog.
      if (format === "pdf") setOpen(false);
      await onExport(format);
      setOpen(false);
    } catch (err) {
      console.error(`Folio: ${format} export failed`, err);
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  const label = tools.length > 0 ? "More tools and export" : "More: export";
  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setFailed(false);
          setInsideId(null);
          setOpen((o) => !o);
        }}
        onKeyDown={onTriggerKeyDown}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        title={label}
        className={`${BUTTON} aria-expanded:bg-chip`}
      >
        ⋯
      </button>
      {open && (
        <div
          ref={panelRef}
          role={inside?.form ? "dialog" : "menu"}
          aria-label={inside?.label ?? label}
          onKeyDown={(e) => fieldKeepsItsKeys(e) || onPanelKeyDown(e)}
          className="absolute right-0 top-11 z-30 w-64 rounded-lg border border-line bg-page p-1.5 shadow-md print:hidden"
        >
          {inside ? (
            <>
              <ToolbarMenuItem icon="‹" onPick={() => setInsideId(null)}>
                {inside.label}
              </ToolbarMenuItem>
              {inside.content(close)}
            </>
          ) : (
            <>
              {tools.map((t) =>
                "buttons" in t ? (
                  <div key={t.id} className="flex items-center gap-1">
                    {t.buttons(close)}
                  </div>
                ) : (
                  <ToolbarMenuItem key={t.id} hint="›" onPick={() => setInsideId(t.id)}>
                    {t.id === "words" ? t.trigger : t.label}
                  </ToolbarMenuItem>
                ),
              )}
              <ToolbarMenuHeading>Export as</ToolbarMenuHeading>
              {EXPORT_FORMATS.map((f) => (
                <ToolbarMenuItem
                  key={f.id}
                  hint={`.${f.ext}`}
                  disabled={busy !== null}
                  onPick={() => void pickExport(f.id)}
                >
                  {busy === f.id ? "Exporting…" : f.label}
                </ToolbarMenuItem>
              ))}
              {failed && (
                <p className="px-2 pt-1 text-xs text-muted" role="alert">
                  That export didn&apos;t work — try again.
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
