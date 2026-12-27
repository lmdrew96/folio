import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "y-prosemirror";

/** Make a change as an undo step of its own, not merged with typing around it. */
export const asOwnStep = <T>(state: EditorState, change: () => T): T => {
  const undoManager = yUndoPluginKey.getState(state)?.undoManager;
  undoManager?.stopCapturing();
  const result = change();
  undoManager?.stopCapturing();
  return result;
};

export const dispatchAlone = (view: EditorView, tr: Transaction): void =>
  asOwnStep(view.state, () => view.dispatch(tr));
