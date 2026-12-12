"use client";

import { useState } from "react";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useFolioMutation, useFolioQuery } from "@/lib/folioData";

/** The title field in the document header: a local draft that follows the
 *  server title whenever the field isn't focused. */
export function DocTitleEditor({ documentId }: { documentId: Id<"documents"> }) {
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

  const commit = (): void => {
    const next = draft.trim();
    if (next !== doc.title) {
      void rename({ documentId, title: next }).catch((e) =>
        console.error("Folio: rename failed", e),
      );
    }
    setDraft(next || "Untitled"); // reflect the effective title immediately
  };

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
          setDraft(doc.title);
          e.currentTarget.blur();
        }
      }}
      placeholder="Untitled"
      aria-label="Document title"
      className="w-48 max-w-[40vw] truncate rounded bg-transparent px-1.5 py-0.5 font-serif text-base text-foreground/70 outline-none transition placeholder:text-muted hover:bg-black/5 focus:bg-black/5 focus:text-foreground dark:hover:bg-white/10 dark:focus:bg-white/10"
    />
  );
}
