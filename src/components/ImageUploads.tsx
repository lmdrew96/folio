"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import { FilePanelExtension } from "@blocknote/core/extensions";
import {
  EmbedTab,
  FilePanel,
  FilePanelController,
  useBlockNoteEditor,
  useComponentsContext,
  type FilePanelProps,
} from "@blocknote/react";
import type { FolioEditor } from "@/blocknote/commands";
import type { ImageUploads } from "@/lib/imageUploads";
import { IMAGE_TYPES } from "../../workers/folio-api/src/images";

export const ImageUploadsContext = createContext<ImageUploads | null>(null);

/** "Upload" in an image's panel. The panel closes as soon as a file is chosen;
 *  the tray takes it from there. */
function UploadTab({ blockId }: FilePanelProps) {
  const uploads = useContext(ImageUploadsContext);
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext()!;
  return (
    <Components.FilePanel.TabPanel className="bn-tab-panel">
      <Components.FilePanel.FileInput
        className="bn-file-input"
        // Named types, not image/*: an iPhone then sends its photos as JPEG.
        accept={IMAGE_TYPES.join(",")}
        placeholder="Choose an image"
        value={null}
        onChange={(file) => {
          if (!file) return;
          uploads?.add(editor as unknown as FolioEditor, [file], { blockId, where: "into" });
          editor.getExtension(FilePanelExtension)?.closeMenu();
          editor.focus();
        }}
      />
    </Components.FilePanel.TabPanel>
  );
}

/** Images can be uploaded or embedded; video, audio and files only embedded. */
function MediaPanel({ blockId }: FilePanelProps) {
  const editor = useBlockNoteEditor();
  if (editor.getBlock(blockId)?.type !== "image") return <FilePanel blockId={blockId} />;
  return (
    <FilePanel
      blockId={blockId}
      tabs={[
        { name: "Upload", tabPanel: <UploadTab blockId={blockId} /> },
        { name: "Embed", tabPanel: <EmbedTab blockId={blockId} /> },
      ]}
    />
  );
}

/** Render inside BlockNoteView with `filePanel={false}`. */
export const MediaPanelController = () => <FilePanelController filePanel={MediaPanel} />;

const NOTHING: ReturnType<ImageUploads["list"]> = [];

/** What's uploading, and what didn't make it. */
export function ImageUploadsTray({ uploads }: { uploads: ImageUploads }) {
  const jobs = useSyncExternalStore(uploads.subscribe, uploads.list, () => NOTHING);
  if (jobs.length === 0) return null;
  const button =
    "shrink-0 rounded-full px-2.5 py-1 font-medium text-foreground transition hover:bg-black/5 pointer-coarse:py-2 dark:hover:bg-white/10";
  return (
    <ul
      aria-label="Image uploads"
      className="absolute bottom-16 left-1/2 z-20 max-h-48 w-[min(22rem,calc(100%-2.5rem))] -translate-x-1/2 divide-y divide-[var(--folio-paper-edge)] overflow-y-auto rounded-lg border border-[var(--folio-paper-edge)] bg-[var(--folio-paper)] px-3 text-xs text-foreground shadow-sm print:hidden"
    >
      {jobs.map((job) => (
        <li key={job.id} className="flex items-center gap-2 py-2">
          <div className="min-w-0 flex-1">
            <p className="truncate">{job.name}</p>
            {job.error ? (
              <p role="alert" className="text-muted">
                Not added. {job.error}.
              </p>
            ) : (
              <progress
                className="folio-upload-progress"
                aria-label={`Uploading ${job.name}`}
                // Sent isn't stored yet: no number for the last moment.
                {...(job.sent < 1 ? { value: job.sent } : {})}
              />
            )}
          </div>
          {job.error && job.canRetry && (
            <button type="button" className={button} onClick={() => uploads.retry(job.id)}>
              Retry
            </button>
          )}
          {job.error && (
            <button type="button" className={button} onClick={() => uploads.dismiss(job.id)}>
              Dismiss
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
