"use client";

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import type { Id } from "@/lib/ids";
import { usePresence } from "@/lib/folioData";
import { useKeepInViewport } from "@/lib/useKeepInViewport";

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1][0] : "";
  return (first + last).toUpperCase() || "?";
}

/** Who else is looking at this document right now, as its room reports it:
 *  a small stack of avatar circles in the header. */
export function PresenceBadge({ documentId }: { documentId: Id<"documents"> }) {
  const people = usePresence(documentId);
  const { userId } = useAuth();
  const [open, setOpen] = useState(false);
  const panelRef = useKeepInViewport<HTMLDivElement>(open);
  const ref = useRef<HTMLDivElement>(null);

  // The `title` tooltip that reveals names never fires on touch — tapping
  // the stack opens the same names as a small list instead.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const others = people.filter((p) => p.userId !== userId);
  if (others.length === 0) return null;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`Also viewing this document: ${others.map((r) => r.displayName).join(", ")}`}
        className="flex items-center -space-x-2"
      >
        {others.map((r) => (
          <span
            key={r.userId}
            title={r.displayName}
            className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-[var(--folio-backdrop)] bg-[var(--folio-attr-nae)] text-[11px] font-medium text-white"
          >
            {initials(r.displayName)}
          </span>
        ))}
      </button>
      {open && (
        <div
          ref={panelRef}
          className="absolute right-0 top-9 z-30 flex max-w-[calc(100vw-1rem)] flex-col gap-1 whitespace-nowrap rounded-lg border border-foreground/10 bg-[var(--folio-paper)] px-3 py-2 text-sm text-foreground/80 shadow-md">
          {others.map((r) => (
            <span key={r.userId} className="truncate">
              {r.displayName}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
