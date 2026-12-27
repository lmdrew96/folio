import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "y-prosemirror";

/** Dispatch as an undo step of its own, not merged with typing around it. */
export const dispatchAlone = (view: EditorView, tr: Transaction): void => {
  const undoManager = yUndoPluginKey.getState(view.state)?.undoManager;
  undoManager?.stopCapturing();
  view.dispatch(tr);
  undoManager?.stopCapturing();
};
