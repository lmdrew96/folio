"use client";

import { useEffect, useState } from "react";
import { useFolioMutation, useFolioQuery } from "@/lib/folioData";
import { folioClaudeLabel } from "@/lib/identity";

/** Matches folio-api's limit (workers/folio-api/src/api/settings.ts). */
const CLEO_ABOUT_MAX = 4000;

/** Your own Folio settings. For now: how Cleo should know and talk to you. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const name = folioClaudeLabel();
  const settings = useFolioQuery("settings:get");
  const save = useFolioMutation("settings:save");
  // null until you type, so a background refetch never overwrites your draft.
  const [draft, setDraft] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);

  const saved = settings?.cleoAbout ?? "";
  const text = draft ?? saved;
  const dirty = text.trim() !== saved;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus("saving");
    setError(null);
    try {
      await save({ cleoAbout: text });
      setDraft(null);
      setStatus("saved");
    } catch (err) {
      console.error("Folio: saving settings failed", err);
      setError(err instanceof Error ? err.message : "Couldn't save that. Try again.");
      setStatus("idle");
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        aria-label="Close"
        // A stray click outside shouldn't throw away unsaved writing.
        onClick={() => {
          if (!dirty) onClose();
        }}
        className="absolute inset-0 cursor-default bg-black/30"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="folio-card relative flex max-h-[90dvh] w-full max-w-md flex-col gap-4 overflow-y-auto p-5"
      >
        <div className="flex items-center justify-between">
          <h2 className="font-serif text-lg text-foreground">Settings</h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <form onSubmit={submit} className="flex flex-col gap-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted">{name}</h3>
          <label htmlFor="folio-cleo-about" className="text-sm text-foreground">
            How should {name} know you and talk to you?
          </label>
          <p id="folio-cleo-about-hint" className="text-xs text-muted">
            {name} reads this before every reply, in every document. Only you can see it here. Leave
            it empty and {name} works as usual.
          </p>
          <textarea
            id="folio-cleo-about"
            value={text}
            disabled={settings === undefined || status === "saving"}
            maxLength={CLEO_ABOUT_MAX}
            rows={9}
            onChange={(e) => {
              setDraft(e.target.value);
              setStatus("idle");
              setError(null);
            }}
            placeholder={
              settings === undefined
                ? "Loading…"
                : "Your name and pronouns, what you're working on, the kind of feedback that helps, what to skip…"
            }
            aria-describedby={error ? "folio-cleo-about-hint folio-cleo-about-error" : "folio-cleo-about-hint"}
            aria-invalid={error ? true : undefined}
            className="resize-y rounded-lg border border-[var(--folio-paper-edge)] bg-[var(--folio-paper)] px-3 py-2 text-sm text-foreground outline-none transition placeholder:text-muted focus:ring-2 focus:ring-[var(--folio-attr-sibling)] disabled:opacity-60 pointer-coarse:text-base"
          />
          {error && (
            <p id="folio-cleo-about-error" role="alert" className="text-xs text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <div className="flex items-center justify-end gap-3">
            <span role="status" className="text-xs text-muted">
              {status === "saved" ? "Saved" : dirty ? "Not saved yet" : ""}
            </span>
            <button
              type="submit"
              disabled={!dirty || status === "saving"}
              className="rounded-full bg-foreground px-4 py-1.5 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {status === "saving" ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
