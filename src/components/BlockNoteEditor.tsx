"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useAuth } from "@clerk/nextjs";
import { useTheme } from "next-themes";
import * as Y from "yjs";
import { yUndoPluginKey } from "y-prosemirror";
import { withCollaboration, YUndoExtension } from "@blocknote/core/yjs";
import { FilePanelExtension } from "@blocknote/core/extensions";
import { en } from "@blocknote/core/locales";
import { useCreateBlockNote } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import "@blocknote/mantine/style.css";
import type { Id } from "@/lib/ids";
import { folioSchema } from "@/blocknote/schema";
import { attachRoomSync, type RoomHandle } from "@/lib/roomSync";
import { registerPendingSaveFlush } from "@/lib/pendingSave";
import { fontCssValue } from "@/lib/fonts";
import { exportBlockNote, type ExportFormat } from "@/lib/export";
import {
  blockPlainText,
  selectionText,
  toTipTapDoc,
  flatten,
  toRows,
  type BnBlock,
} from "@/blocknote/rows";
import {
  attributionExtension,
  carryFormattingExtension,
  setAttribution,
  smartTypographyExtension,
  undoSelectionExtension,
  type BlockAttribution,
} from "@/blocknote/extensions";
import { findExtension } from "@/blocknote/find";
import { pasteHandler } from "@/blocknote/pasteStyles";
import { BlockHandle } from "./BlockHandle";
import { FindReplace } from "./FindReplace";
import { countWords, EditorToolbar } from "./EditorToolbar";
import { OutlinePanel, OutlineRail, type OutlineHeading } from "./Outline";
import { createImageUploads } from "@/lib/imageUploads";
import { filesIn, placeAtCursor, placeAtPoint } from "@/blocknote/images";
import type { FolioEditor } from "@/blocknote/commands";
import { ImageUploadsContext, ImageUploadsTray, MediaPanelController } from "./ImageUploads";
import { fetchImage, isUploadedImage, openRoomSocket, refetchLive, setPresence, useFolioQuery } from "@/lib/folioData";

/** Where BlockNote keeps the document inside its Y.Doc. */
const FRAGMENT = "blocknote";
/** Quiet time after an edit before the derived block rows are rebuilt. */
const EXTRACT_DEBOUNCE_MS = 1000;
/** Longest the update toast waits for edits to finish saving. */
const SAVE_WAIT_MS = 30_000;
/** Narrowest the editor can be and still fit the outline beside the page. */
const RAIL_MIN_WIDTH = 768;
/** Whether the outline rail beside the page is shown (per device). */
const OUTLINE_KEY = "folio:outline:visible";

type Connection = "connecting" | "synced" | "degraded" | "failed";

/** Every tool is in the toolbar, so the page only prompts when it's blank. */
const DICTIONARY = {
  ...en,
  placeholders: { ...en.placeholders, default: "", emptyDocument: "Start writing…" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Uploaded pictures as addresses the page can show, kept until it's left.
 *  Fetched like everything else, so one that arrives after the laptop slept
 *  isn't refused for a stale session, as a plain <img> would be. */
const shown = new Map<string, Promise<string>>();
const resolveFileUrl = async (url: string): Promise<string> => {
  if (!isUploadedImage(url)) return url;
  let address = shown.get(url);
  if (!address) {
    address = fetchImage(url).then(URL.createObjectURL);
    shown.set(url, address);
  }
  try {
    return await address;
  } catch (e) {
    shown.delete(url);
    console.error("Folio: couldn't load an image", e);
    return url;
  }
};

/**
 * A document edited in BlockNote. Its Y.Doc lives in the document's DocRoom
 * (workers/folio-api), synced on the page by src/lib/roomSync.ts.
 * This component also:
 *   - rebuilds the derived `blocks` rows after local edits settle, keyed by
 *     BlockNote's own block ids, so the diff panel, attribution, Cleo and the
 *     MCP door keep working,
 *   - tells the writer when edits aren't reaching the server, and guards
 *     unload until they have.
 * Key it on documentId: the Y.Doc and editor are made once per document.
 */
export function BlockNoteEditor({ documentId }: { documentId: Id<"documents"> }) {
  const { getToken } = useAuth();
  const { resolvedTheme } = useTheme();
  const meta = useFolioQuery("documents:get", { documentId });

  const [ydoc] = useState(() => new Y.Doc());
  const [uploads] = useState(() => createImageUploads(documentId));
  const editor = useCreateBlockNote(
    withCollaboration({
      schema: folioSchema,
      dictionary: DICTIONARY,
      resolveFileUrl,
      pasteHandler: (context) => {
        const files = filesIn(context.event.clipboardData);
        if (files.length === 0) return pasteHandler(context);
        const target = context.editor as unknown as FolioEditor;
        uploads.add(target, files, placeAtCursor(target));
        return true;
      },
      extensions: [smartTypographyExtension, carryFormattingExtension, attributionExtension, undoSelectionExtension, findExtension],
      collaboration: {
        fragment: ydoc.getXmlFragment(FRAGMENT),
        // No cursors are shared yet; the name is required.
        user: { name: "Folio", color: "" },
      },
    }),
    [ydoc],
  );

  useEffect(() => () => uploads.stop(), [uploads]);

  // y-prosemirror destroys its undo manager when the editor view unmounts,
  // but the editor keeps the dead one — so a remount (StrictMode does one in
  // dev) leaves undo doing nothing. Re-add the plugin when that happens
  // (NugNotes notes-editor.tsx).
  useEffect(() => {
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    if (undoManager && !undoManager.trackedOrigins.has(undoManager)) {
      editor.unregisterExtension("yUndo");
      editor.registerExtension(YUndoExtension());
    }
  });

  // ---- connection + save state ----
  const [connection, setConnection] = useState<Connection>("connecting");
  const connectionRef = useRef<Connection>("connecting");
  const unpushed = useRef(false);
  const synced = useRef(false);
  // The first sync has landed. A page from a DocRoom arrives with its first
  // block, so typing before it does would start a second, competing page.
  const [opened, setOpened] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const unsynced = connection === "degraded" || connection === "failed";

  const waitUntilSaved = useCallback(async (): Promise<boolean> => {
    const deadline = Date.now() + SAVE_WAIT_MS;
    while (unpushed.current) {
      if (Date.now() > deadline) return false;
      await sleep(100);
    }
    return true;
  }, []);

  // ---- live view of the document (word count, outline, attribution) ----
  const [liveBlocks, setLiveBlocks] = useState<BnBlock[]>([]);
  const [selectedWordCount, setSelectedWordCount] = useState(0);

  // ---- derived block rows ----
  const extractTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const extracting = useRef<Promise<void> | null>(null);
  const extractAgain = useRef(false);
  const extractFailed = useRef(false);
  const room = useRef<RoomHandle | null>(null);

  const extract = useCallback(async (): Promise<void> => {
    // Before the first sync the editor is empty; writing that would wipe the rows.
    if (!synced.current) return;
    if (extracting.current) {
      extractAgain.current = true; // an edit landed mid-run; go once more after
      return extracting.current;
    }
    extracting.current = (async () => {
      do {
        extractAgain.current = false;
        try {
          const blocks = toRows(editor.document as unknown as BnBlock[]);
          if (room.current) await room.current.saveBlocks(blocks);
          extractFailed.current = false;
        } catch (e) {
          extractFailed.current = true;
          // The Y.Doc (the real content) is unaffected; the rows catch up on
          // the next edit or reconnect. Logged, not surfaced — nothing the writer can do.
          console.error("Folio: block extraction failed", e);
        }
      } while (extractAgain.current);
    })();
    try {
      await extracting.current;
    } finally {
      extracting.current = null;
    }
  }, [editor]);

  const scheduleExtract = useCallback(() => {
    clearTimeout(extractTimer.current);
    extractTimer.current = setTimeout(() => void extract(), EXTRACT_DEBOUNCE_MS);
  }, [extract]);

  // Local edits rebuild the rows; every change (a collaborator's too)
  // refreshes the live view. Remote edits are their writer's to reconcile,
  // or they'd be attributed to whoever happened to have the tab open.
  useEffect(() => {
    let viewTimer: ReturnType<typeof setTimeout> | undefined;
    const offLocal = editor.onChange(() => scheduleExtract(), false);
    const offAll = editor.onChange(() => {
      clearTimeout(viewTimer);
      viewTimer = setTimeout(() => setLiveBlocks(editor.document as unknown as BnBlock[]), 300);
    });
    const offSelection = editor.onSelectionChange(() =>
      setSelectedWordCount(
        countWords(editor.transact((tr) => selectionText(tr.doc, tr.selection.from, tr.selection.to))),
      ),
    );
    return () => {
      clearTimeout(viewTimer);
      offLocal();
      offAll();
      offSelection();
    };
  }, [editor, scheduleExtract]);

  // ---- open ----
  const setState = useCallback((state: Connection) => {
    console.debug(`Folio: BlockNote sync ${connectionRef.current} → ${state}`);
    connectionRef.current = state;
    setConnection(state);
  }, []);

  // One socket to the document's room.
  useEffect(() => {
    const handle = attachRoomSync({
      ydoc,
      openSocket: async () => {
        const token = await getToken();
        return token ? openRoomSocket(documentId, token) : null;
      },
      callbacks: {
        onSynced: () => {
          setState("synced");
          if (!synced.current) {
            synced.current = true;
            setOpened(true);
            setLiveBlocks(editor.document as unknown as BnBlock[]);
          }
          if (extractFailed.current) void extract();
        },
        onDegraded: () => setState("degraded"),
        onFailed: (detail) => {
          console.error("Folio: BlockNote sync failed", detail);
          setState("failed");
          if (!synced.current) setOpenError("This document couldn't be opened.");
        },
        onSaveStatus: ({ unpushed: u }) => {
          unpushed.current = u;
        },
        onChanged: (what) => refetchLive(documentId, what),
        onPresence: (people) => setPresence(documentId, people),
      },
    });
    room.current = handle;
    // `room` keeps the handle: the last extraction runs just after this, and
    // destroy() waits for it and for any unsent edits before disconnecting.
    return () => {
      setPresence(documentId, []);
      void handle.destroy();
    };
  }, [documentId, editor, extract, getToken, setState, ydoc]);

  // Closing or reloading the tab can't wait for a save, so it asks instead.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!unpushed.current && !uploads.unfinished() && connectionRef.current !== "degraded" && connectionRef.current !== "failed") return;
      e.preventDefault();
      e.returnValue = ""; // some browsers still require this to show the prompt
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [uploads]);

  // The update toast flushes through here before reloading.
  useEffect(
    () =>
      registerPendingSaveFlush(async () => {
        // A picture still going up lands in the text first.
        await Promise.race([uploads.settled(), sleep(SAVE_WAIT_MS)]);
        if (uploads.unfinished()) return false;
        clearTimeout(extractTimer.current);
        const [saved] = await Promise.all([waitUntilSaved(), extract()]);
        return saved && connectionRef.current !== "degraded" && connectionRef.current !== "failed";
      }),
    [extract, uploads, waitUntilSaved],
  );

  useEffect(
    () => () => {
      // Leaving the document: rebuild the rows one last time.
      if (extractTimer.current) {
        clearTimeout(extractTimer.current);
        void extract();
      }
    },
    [extract],
  );

  // ---- attribution: block rows (who/when) → the editor's ticks ----
  const rows = useFolioQuery("blocks:list", { documentId });
  useEffect(() => {
    if (!rows) return;
    const map = new Map<string, BlockAttribution>();
    for (const r of rows) {
      map.set(r.blockId, {
        author: r.author ?? "",
        name: r.author === "claude" ? "Cleo" : (r.authorName ?? "Nae"),
        lastEditedAt: r.lastEditedAt,
      });
    }
    try {
      setAttribution(editor, map);
    } catch (e) {
      // Only before the view mounts; the next rows update carries it.
      console.debug("Folio: attribution not applied yet", e);
    }
  }, [editor, rows]);

  // ---- toolbar: word count + outline ----
  const [findOpen, setFindOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(() => {
    try {
      return localStorage.getItem(OUTLINE_KEY) !== "0";
    } catch {
      return true;
    }
  });
  // Without room beside the page the outline is a panel over it, closed until
  // asked for; the remembered setting is only about the rail.
  const rootRef = useRef<HTMLDivElement>(null);
  const [roomForRail, setRoomForRail] = useState(true);
  const [outlinePanelOpen, setOutlinePanelOpen] = useState(false);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const observer = new ResizeObserver(() => {
      const room = root.clientWidth >= RAIL_MIN_WIDTH;
      flushSync(() => {
        setRoomForRail(room);
        if (room) setOutlinePanelOpen(false);
      });
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const toggleOutline = () => {
    if (!roomForRail) {
      setOutlinePanelOpen((open) => !open);
      return;
    }
    setOutlineOpen((prev) => {
      try {
        localStorage.setItem(OUTLINE_KEY, prev ? "0" : "1");
      } catch {
        // not persisted; still toggles for this session
      }
      return !prev;
    });
  };
  const all = useMemo(() => flatten(liveBlocks), [liveBlocks]);
  const wordCount = useMemo(() => all.reduce((n, b) => n + countWords(blockPlainText(b)), 0), [all]);
  const headings = useMemo<OutlineHeading[]>(
    () =>
      all
        .filter((b) => b.type === "heading")
        .map((b) => ({ nodeId: b.id, level: Number(b.props.level) || 1, text: blockPlainText(b).trim() })),
    [all],
  );
  const jumpTo = (id: string) => {
    document.querySelector(`.bn-block[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
    editor.setTextCursorPosition(id, "start");
    editor.focus();
  };

  // The blank paper below the last line is still the page: a click there
  // puts the cursor at the end, like a word processor.
  const focusEndOnBlankPaper = (e: React.MouseEvent<HTMLDivElement>) => {
    // Only the sheet itself — not a menu or toolbar BlockNote opens on it,
    // which can sit below the last line of a short document.
    if (e.target !== e.currentTarget) return;
    const content = e.currentTarget.querySelector(".bn-editor");
    if (!content || e.clientY <= content.getBoundingClientRect().bottom) return;
    const last = editor.document.at(-1);
    if (!last) return;
    e.preventDefault(); // keep the focus the editor is about to get
    editor.setTextCursorPosition(last, "end");
    editor.focus();
  };

  // Tab stays in the text. BlockNote lets the browser have it when a line can't
  // be indented (the first one has nothing to go under) and whenever text is
  // selected. Shift+Tab on a line that isn't indented still goes to the toolbar,
  // so the keyboard has a way out.
  const keepTab = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab" || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!editor.domElement?.contains(e.target as Node)) return;
    if (editor.getExtension(FilePanelExtension)?.store.state !== undefined) return; // Tab goes into the panel
    if (e.shiftKey && !editor.canUnnestBlock()) return;
    e.preventDefault();
    if (e.shiftKey) editor.unnestBlock();
    else if (editor.canNestBlock()) editor.nestBlock();
  };

  // Files dropped anywhere around the page go in it, rather than replacing
  // Folio with the picture. Runs after BlockNote, which leaves files alone.
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");
  const dropFiles = (e: React.DragEvent) => {
    if (e.defaultPrevented || !hasFiles(e)) return;
    e.preventDefault();
    const files = filesIn(e.dataTransfer);
    if (opened && files.length) uploads.add(editor, files, placeAtPoint(editor, e.clientX, e.clientY));
  };

  if (openError) return <p className="px-6 py-10 text-muted">{openError}</p>;

  return (
    <div
      ref={rootRef}
      className="folio-blocknote relative flex min-h-0 flex-1 flex-col"
      onDragOver={(e) => hasFiles(e) && e.preventDefault()}
      onDrop={dropFiles}
      onKeyDown={keepTab}
    >
      <EditorToolbar
        editor={editor}
        documentId={documentId}
        editable
        wordCount={wordCount}
        selectedWordCount={selectedWordCount}
        findOpen={findOpen}
        onToggleFind={() => setFindOpen((open) => !open)}
        outlineOpen={roomForRail ? outlineOpen : outlinePanelOpen}
        onToggleOutline={toggleOutline}
        onExport={(format: ExportFormat) => {
          const blocks = editor.document as unknown as BnBlock[];
          return exportBlockNote(toTipTapDoc(blocks), editor.blocksToHTMLLossy(), meta?.title || "Untitled", format);
        }}
      />
      <FindReplace editor={editor} open={findOpen} onOpenChange={setFindOpen} />
      {/* The scroller only scrolls. The row inside it is at least a view tall and
          grows with the text, so the sheet stretched along it reaches the bottom
          of the view when the text is short and grows with it when it's long.
          (Laying out the scroller itself as a row capped the sheet at one view's
          height: a row stretches its items to the scroller's height, not the
          text's.) The outline sits beside the sheet, or over it when there's no
          room. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className={`flex min-h-full gap-6 pt-6 sm:pt-10 ${roomForRail ? "px-6" : ""}`}>
            {roomForRail && outlineOpen && <OutlineRail headings={headings} onJump={jumpTo} />}
            <div
              className="folio-paper mx-auto mb-6 w-full min-w-0 max-w-3xl flex-1 cursor-text sm:mb-10"
              style={{ "--folio-prose-font": fontCssValue(meta?.fontFamily) } as React.CSSProperties}
              onMouseDown={focusEndOnBlankPaper}
            >
              <BlockNoteView
                editor={editor}
                editable={opened}
                theme={resolvedTheme === "dark" ? "dark" : "light"}
                formattingToolbar={false}
                slashMenu={false}
                sideMenu={false}
                filePanel={false}
              >
                <BlockHandle />
                <ImageUploadsContext value={uploads}>
                  <MediaPanelController />
                </ImageUploadsContext>
              </BlockNoteView>
            </div>
          </div>
        </div>
        {outlinePanelOpen && (
          <OutlinePanel
            headings={headings}
            onJump={(id) => {
              setOutlinePanelOpen(false);
              jumpTo(id);
            }}
            onClose={(hadFocus) => {
              setOutlinePanelOpen(false);
              if (hadFocus) editor.focus();
            }}
          />
        )}
      </div>
      <ImageUploadsTray uploads={uploads} />
      {/* A quiet pill when edits aren't reaching the server. */}
      <div
        className={`absolute bottom-5 left-1/2 z-20 flex print:hidden -translate-x-1/2 items-center gap-2 rounded-full border border-[var(--folio-paper-edge)] bg-[var(--folio-paper)] px-3 py-1 text-xs text-foreground shadow-sm transition-opacity duration-200 ${
          unsynced ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        <span aria-live="polite">
          {connection === "failed" ? "Not saved — this document can't sync right now" : "Not saved — reconnecting…"}
        </span>
      </div>
    </div>
  );
}
