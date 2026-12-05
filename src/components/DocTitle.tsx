"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useFolioMutation, useFolioQuery } from "@/lib/folioData";

/**
 * A document title being edited: a local draft that follows the server title
 * whenever this field isn't focused, and commits through `documents.rename`.
 * The header field and the title on the sheet each hold their own draft, so
 * they stay in step through the server rather than through each other.
 */
const useTitleDraft = (documentId: Id<"documents">) => {
  const doc = useFolioQuery(api.documents.get, { documentId });
  const rename = useFolioMutation(api.documents.rename);
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [syncedTitle, setSyncedTitle] = useState<string | null>(null);

  // Keep the field synced to the server title whenever we're not mid-edit.
  // Adjusted during render (the blessed "store the previous prop" pattern)
  // rather than in an effect, and converges once draft matches.
  if (doc && !focused && doc.title !== syncedTitle) {
    setSyncedTitle(doc.title);
    setDraft(doc.title);
  }

  const commit = (): void => {
    if (!doc) return;
    const next = draft.trim();
    if (next !== doc.title) {
      void rename({ documentId, title: next }).catch((e) =>
        console.error("Folio: rename failed", e),
      );
    }
    setDraft(next || "Untitled"); // reflect the effective title immediately
  };

  const revert = (): void => {
    if (doc) setDraft(doc.title);
  };

  return { doc, draft, setDraft, setFocused, commit, revert };
};

/** The small title field in the document header. */
export function DocTitleEditor({ documentId }: { documentId: Id<"documents"> }) {
  const { doc, draft, setDraft, setFocused, commit, revert } = useTitleDraft(documentId);

  if (doc === undefined) {
    return <span className="text-sm text-muted">Loading…</span>;
  }
  if (doc === null) return null;

  // rename is owner-only server-side — an editor gets a static title instead
  // of an input that looks editable but silently fails to save on blur.
  if (doc.role !== "owner") {
    return (
      <span className="w-48 max-w-[40vw] truncate px-1.5 py-0.5 font-serif text-base text-foreground/70">
        {doc.title || "Untitled"}
      </span>
    );
  }

  return (
    <input
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          revert();
          e.currentTarget.blur();
        }
      }}
      placeholder="Untitled"
      aria-label="Document title"
      className="w-48 max-w-[40vw] truncate rounded bg-transparent px-1.5 py-0.5 font-serif text-base text-foreground/70 outline-none transition placeholder:text-muted hover:bg-black/5 focus:bg-black/5 focus:text-foreground dark:hover:bg-white/10 dark:focus:bg-white/10"
    />
  );
}

// The sheet title sits in the same column as the text: BlockNote pads its
// editor 54px each side to leave room for the block handles.
const SHEET_TITLE_CLASS =
  "mb-6 block w-full px-[54px] font-serif text-[clamp(2.25rem,6vw,3.25rem)] font-normal leading-[1.15] text-foreground";

/**
 * The document's title set large on the page, as in the Squid Ink mockup.
 * Owners edit it in place (it wraps rather than scrolling sideways); Enter
 * saves and drops the cursor into the text. Others see it as a heading.
 */
export function SheetTitle({
  documentId,
  onEnter,
}: {
  documentId: Id<"documents">;
  onEnter: () => void;
}) {
  const { doc, draft, setDraft, setFocused, commit, revert } = useTitleDraft(documentId);
  const ref = useRef<HTMLTextAreaElement>(null);

  // Grow the field to fit a title that wraps onto more lines.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft, doc?.role]);

  if (!doc) return null;

  if (doc.role !== "owner") {
    return <h1 className={SHEET_TITLE_CLASS}>{doc.title || "Untitled"}</h1>;
  }

  return (
    <textarea
      ref={ref}
      rows={1}
      value={draft}
      // A title is one line of text, even when it wraps.
      onChange={(e) => setDraft(e.target.value.replace(/\n/g, " "))}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
          onEnter();
        } else if (e.key === "Escape") {
          revert();
          e.currentTarget.blur();
        }
      }}
      placeholder="Untitled"
      aria-label="Document title"
      className={`${SHEET_TITLE_CLASS} resize-none overflow-hidden bg-transparent outline-none placeholder:text-muted`}
    />
  );
}
