"use client";

import { useState } from "react";
import { ClerkLoading, Show, SignInButton, UserButton } from "@clerk/nextjs";
import { DocList } from "./DocList";
import { ThemeToggle } from "./ThemeToggle";
import { ChangeLog } from "./ChangeLog";
import { ConnectAIDialog } from "./ConnectAIDialog";
import { SettingsDialog } from "./SettingsDialog";

/** The desk: signed-out gets the pitch, signed-in gets their documents. */
export function HomeScreen() {
  const [connectOpen, setConnectOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  return (
    <div className="flex min-h-dvh flex-col bg-[var(--folio-backdrop)]">
      <header className="flex items-center justify-between px-6 py-3">
        <span className="font-serif text-[26px] leading-none text-foreground">
          Folio
        </span>
        <div className="flex items-center gap-1">
          <ChangeLog />
          <Show when="signed-in">
            <button
              type="button"
              onClick={() => setConnectOpen(true)}
              title="Connect an AI"
              aria-label="Connect an AI"
              className="flex h-8 w-8 items-center justify-center rounded-md text-muted transition hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
            >
              {/* A plug: this is where outside assistants connect in. */}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Settings"
              aria-label="Settings"
              className="flex h-8 w-8 items-center justify-center rounded-md text-muted transition hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
            >
              {/* Sliders. A gear at this size looks like the theme toggle's sun. */}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
                <circle cx="16" cy="7" r="2" />
                <circle cx="8" cy="17" r="2" />
              </svg>
            </button>
          </Show>
          <ThemeToggle />
          <Show when="signed-in">
            <UserButton />
          </Show>
        </div>
      </header>

      <ClerkLoading>
        <p className="flex-1 px-6 py-16 text-center text-muted">
          Loading…
        </p>
      </ClerkLoading>

      <Show when="signed-out">
        <main className="flex flex-1 flex-col items-center justify-center gap-6 px-6 text-center">
          <div className="space-y-3">
            <h1 className="font-serif text-5xl text-foreground">Folio</h1>
            <p className="max-w-md text-balance text-muted">
              A writing space that knows what changed since you last looked — so
              Claude can react to your edits, not re-read your whole document.
            </p>
          </div>
          <SignInButton mode="modal">
            <button className="rounded-full bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-opacity hover:opacity-90">
              Sign in to start
            </button>
          </SignInButton>
        </main>
      </Show>

      <Show when="signed-in">
        <main className="flex flex-1 flex-col">
          <DocList />
        </main>
        {connectOpen && <ConnectAIDialog onClose={() => setConnectOpen(false)} />}
        {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
      </Show>
    </div>
  );
}
