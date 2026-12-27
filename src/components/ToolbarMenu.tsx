"use client";

import type { ReactNode } from "react";
import { useDropdownMenu } from "@/lib/useDropdownMenu";
import { useKeepInViewport } from "@/lib/useKeepInViewport";

/**
 * A dropdown in the editor's toolbar. Picking an item, or pressing Escape,
 * closes it and hands focus back to the page (`returnFocus`), so whatever is
 * typed next lands in the text.
 */
export function ToolbarMenu({
  label,
  trigger,
  triggerClassName,
  disabled,
  returnFocus,
  children,
}: {
  /** Accessible name + tooltip of the button, and the menu's name. */
  label: string;
  trigger: ReactNode;
  triggerClassName: string;
  disabled?: boolean;
  returnFocus: () => void;
  /** The menu's items. Each calls `done` after acting. */
  children: (done: () => void) => ReactNode;
}) {
  const { open, setOpen, close, rootRef, triggerRef, onTriggerKeyDown, onPanelKeyDown } = useDropdownMenu(returnFocus);
  const panelRef = useKeepInViewport<HTMLDivElement>(open);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        // Keep the page's selection while the button is clicked.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onTriggerKeyDown}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        title={label}
        className={`${triggerClassName} aria-expanded:bg-chip`}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panelRef}
          role="menu"
          aria-label={label}
          onKeyDown={onPanelKeyDown}
          className="absolute left-0 top-11 z-30 w-56 rounded-lg border border-line bg-page p-1.5 shadow-md print:hidden"
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

/** One choice in a ToolbarMenu. `selected` makes it a radio-style item with a
 *  tick; leave it out for an item that just does something. */
export function ToolbarMenuItem({
  icon,
  selected,
  onPick,
  children,
}: {
  icon?: ReactNode;
  selected?: boolean;
  onPick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={selected === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={selected}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      className="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm text-foreground transition hover:bg-chip focus-visible:bg-chip"
    >
      {icon && (
        <span aria-hidden="true" className="flex w-6 shrink-0 justify-center">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {selected && <span aria-hidden="true">✓</span>}
    </button>
  );
}
