import { putImage, refusal, type ImagePlace } from "@/blocknote/images";
import type { FolioEditor } from "@/blocknote/commands";
import { uploadImage } from "./folioData";
import type { Id } from "./ids";

export type ImageUpload = {
  id: number;
  name: string;
  /** 0 to 1. */
  sent: number;
  /** Why it didn't go in; unset while it's on its way. */
  error?: string;
  /** False for a file Folio can't take: trying again wouldn't help. */
  canRetry: boolean;
};

type Job = ImageUpload & { editor: FolioEditor; file: File; batch: number; place: ImagePlace };

/**
 * One document's pictures on their way up. Nothing goes in the text until a
 * file has arrived, so a failed upload leaves no broken picture for others to
 * see; until then it's a line in the ImageUploads tray. Sent one at a time,
 * which keeps several dropped together in order.
 */
export const createImageUploads = (documentId: Id<"documents">) => {
  let jobs: Job[] = [];
  let nextId = 1;
  let running: Promise<void> | null = null;
  let stop = new AbortController();
  const listeners = new Set<() => void>();

  const set = (next: Job[]) => {
    jobs = next;
    for (const listener of listeners) listener();
  };
  const patch = (id: number, change: Partial<Job>) =>
    set(jobs.map((job) => (job.id === id ? { ...job, ...change } : job)));
  const dismiss = (id: number) => set(jobs.filter((job) => job.id !== id));

  const run = async (): Promise<void> => {
    const { signal } = stop;
    for (let job = jobs.find((j) => !j.error); job; job = jobs.find((j) => !j.error)) {
      const { id, editor, file, batch } = job;
      try {
        const url = await uploadImage(documentId, file, (sent) => patch(id, { sent }), signal);
        if (signal.aborted) return;
        const place = jobs.find((j) => j.id === id)?.place ?? job.place;
        const blockId = putImage(editor, place, { url, name: file.name });
        // The rest of the same drop follows this one.
        set(
          jobs
            .filter((j) => j.id !== id)
            .map((j) => (j.batch === batch && !j.error && blockId ? { ...j, place: { blockId, where: "after" } } : j)),
        );
      } catch (e) {
        if (signal.aborted) return;
        console.error("Folio: image upload failed", e);
        patch(id, { error: e instanceof Error ? e.message : "Upload failed", sent: 0 });
      }
    }
  };
  const start = () => {
    running ??= run().finally(() => {
      running = null;
      // Added between the last look and here.
      if (!stop.signal.aborted && jobs.some((j) => !j.error)) start();
    });
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    list: (): readonly ImageUpload[] => jobs,
    add: (editor: FolioEditor, files: File[], place: ImagePlace) => {
      const batch = nextId;
      const added = files.map((file): Job => {
        const error = refusal(file) ?? undefined;
        return { id: nextId++, name: file.name, sent: 0, error, canRetry: !error, editor, file, batch, place };
      });
      set([...jobs, ...added]);
      start();
    },
    retry: (id: number) => {
      patch(id, { error: undefined });
      start();
    },
    dismiss,
    /** Whether leaving now would lose a picture. */
    unfinished: () => jobs.some((j) => j.canRetry),
    /** Resolves when nothing is being sent. */
    settled: async () => {
      while (running) await running;
    },
    /** The document was closed. */
    stop: () => {
      stop.abort();
      stop = new AbortController();
      set([]);
    },
  };
};

export type ImageUploads = ReturnType<typeof createImageUploads>;
