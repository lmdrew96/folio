"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useEditorState } from "@blocknote/react";
import type { FolioEditor } from "@/blocknote/commands";
import {
  clearSearch,
  readSearch,
  replaceCurrent,
  replaceEvery,
  returnToMatch,
  search,
  stepMatch,
} from "@/blocknote/find";

/** Longest selection that's taken as the thing to search for. */
const MAX_SEED = 100;

/** Cmd+F on a Mac, Ctrl+F elsewhere. Ctrl+F on a Mac moves the cursor. */
const isFindShortcut = (e: KeyboardEvent): boolean => {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.shiftKey && !e.altKey && e.code === "KeyF";
};

/**
 * Find & replace for the document, opened with the shortcut or the toolbar's
 * Find button. It's a row of its own between the toolbar and the page, so it
 * never covers either, or Cleo's panel.
 */
export function FindReplace({
  editor,
  open,
  onOpenChange,
}: {
  editor: FolioEditor;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // In Cleo's chat box or the title, the shortcut stays the browser's.
    const isOurs = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return true;
      if (editor.domElement?.contains(target) || rootRef.current?.contains(target)) return true;
      return !target.isContentEditable && !target.closest("input, textarea, select, [role=dialog]");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isOurs(e.target)) return;
      if (isFindShortcut(e)) {
        e.preventDefault();
        onOpenChange(true);
        fieldRef.current?.select(); // already open: ready to type a new search
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        // From the page itself the cursor is already where it should be.
        if (rootRef.current?.contains(e.target as Node)) returnToMatch(editor);
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editor, open, onOpenChange]);

  if (!open) return null;
  return (
    <div ref={rootRef} role="search" aria-label="Find and replace in this document" className="shrink-0 print:hidden">
      <FindBar
        editor={editor}
        fieldRef={fieldRef}
        onClose={() => {
          returnToMatch(editor);
          onOpenChange(false);
        }}
      />
    </div>
  );
}

function FindBar({
  editor,
  fieldRef,
  onClose,
}: {
  editor: FolioEditor;
  fieldRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(() => {
    const selected = editor.getSelectedText();
    return selected.length <= MAX_SEED && !selected.includes("\n") ? selected : "";
  });
  const [replacement, setReplacement] = useState("");
  const [options, setOptions] = useState({ matchCase: false, wholeWord: false });
  const { count, active } = useEditorState({
    editor,
    selector: ({ editor }) => {
      const found = readSearch(editor.prosemirrorState);
      return { count: found.matches.length, active: found.active };
    },
  });

  useEffect(() => {
    search(editor, query, options);
  }, [editor, query, options]);

  useEffect(() => {
    fieldRef.current?.focus();
    fieldRef.current?.select();
    return () => clearSearch(editor);
  }, [editor, fieldRef]);

  const button = (label: string, content: ReactNode, onClick: () => void, pressed?: boolean) => (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={pressed === undefined && count === 0}
      className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-md px-2 text-sm text-foreground transition hover:bg-chip aria-pressed:bg-chip disabled:opacity-50"
    >
      {content}
    </button>
  );
  const field =
    "min-h-9 min-w-0 flex-1 rounded-md border border-line bg-page px-2 text-sm text-foreground outline-none placeholder:text-muted focus:ring-2 focus:ring-[var(--folio-attr-sibling)] pointer-coarse:text-base";

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-bar px-3 py-1.5 sm:px-6">
      <div className="flex min-w-0 flex-[3_1_20rem] flex-wrap items-center gap-1">
        <input
          ref={fieldRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            stepMatch(editor, e.shiftKey ? -1 : 1);
          }}
          placeholder="Find"
          aria-label="Find"
          autoComplete="off"
          spellCheck={false}
          className={`${field} basis-32`}
        />
        <span aria-live="polite" className="shrink-0 px-1 text-xs tabular-nums text-muted">
          {count > 0 ? `${(active + 1).toLocaleString()} of ${count.toLocaleString()}` : query ? "No matches" : ""}
        </span>
        {button("Previous match", "‹", () => stepMatch(editor, -1))}
        {button("Next match", "›", () => stepMatch(editor, 1))}
        {button("Match case", "Aa", () => setOptions((o) => ({ ...o, matchCase: !o.matchCase })), options.matchCase)}
        {button(
          "Whole words only",
          "Whole word",
          () => setOptions((o) => ({ ...o, wholeWord: !o.wholeWord })),
          options.wholeWord,
        )}
      </div>
      <div className="flex min-w-0 flex-[2_1_18rem] items-center gap-1">
        <input
          value={replacement}
          onChange={(e) => setReplacement(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            replaceCurrent(editor, replacement);
          }}
          placeholder="Replace with"
          aria-label="Replace with"
          autoComplete="off"
          className={field}
        />
        {button("Replace this match", "Replace", () => replaceCurrent(editor, replacement))}
        {button("Replace every match", "Replace all", () => replaceEvery(editor, replacement))}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close find and replace"
          title="Close"
          className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-md text-foreground transition hover:bg-chip"
        >
          ×
        </button>
      </div>
    </div>
  );
}
