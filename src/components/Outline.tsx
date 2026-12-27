"use client";

import { useEffect, useRef } from "react";

export type OutlineHeading = { nodeId: string; level: number; text: string };

/** The document's headings, to jump to. */
function OutlineList({ headings, onJump }: { headings: OutlineHeading[]; onJump: (id: string) => void }) {
  if (headings.length === 0) return <p className="text-sm text-muted">Headings you add show up here.</p>;
  return headings.map((h) => (
    <button
      key={h.nodeId}
      type="button"
      onClick={() => onJump(h.nodeId)}
      style={{ paddingLeft: `${(h.level - 1) * 12 + 10}px` }}
      className="block min-h-9 w-full shrink-0 truncate rounded-md pr-2 text-left text-muted transition hover:bg-chip hover:text-foreground"
    >
      {h.text || "Untitled heading"}
    </button>
  ));
}

/** The outline beside the page, when there's room for it. */
export function OutlineRail(props: { headings: OutlineHeading[]; onJump: (id: string) => void }) {
  return (
    <nav
      aria-label="Outline"
      className="sticky top-10 flex w-52 shrink-0 flex-col gap-1 self-start text-sm print:hidden"
    >
      <span className="mb-1 font-serif text-lg text-muted">Outline</span>
      <OutlineList {...props} />
    </nav>
  );
}

/** The outline over the page, when there isn't. Escape or a tap anywhere else
 *  closes it. `onClose` is told whether the focus was in here, and so needs
 *  somewhere to go. */
export function OutlinePanel({
  onClose,
  ...props
}: {
  headings: OutlineHeading[];
  onJump: (id: string) => void;
  onClose: (hadFocus: boolean) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const panel = ref.current;
    panel?.focus();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element;
      // The Outline button closes it by itself; closing here too would reopen it.
      if (!panel?.contains(target) && !target.closest('[data-tool="outline"]')) close.current(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close.current(panel?.contains(document.activeElement) ?? false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    // Ahead of everything else that listens for Escape: this is on top.
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  return (
    <nav
      ref={ref}
      tabIndex={-1}
      aria-label="Outline"
      className="absolute right-3 top-2 z-20 flex max-h-[calc(100%-1rem)] w-72 max-w-[calc(100%-1.5rem)] flex-col gap-1 overflow-y-auto rounded-lg border border-line bg-page p-3 text-sm shadow-md outline-none print:hidden"
    >
      <span className="mb-1 font-serif text-lg text-muted">Outline</span>
      <OutlineList {...props} />
    </nav>
  );
}
