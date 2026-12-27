"use client";

import { SideMenuExtension } from "@blocknote/core/extensions";
import { DragHandleButton, SideMenu, SideMenuController, useExtensionState } from "@blocknote/react";

/** How far down from its block's top the handle sits, so it's level with the
 *  first line. BlockNote works this out for its own, much larger headings;
 *  these follow the sizes in globals.css (18px above a heading, then half its
 *  line, less half a paragraph's). Other blocks keep BlockNote's numbers. */
const HEADING_OFFSETS = [18, 15, 13, 11, 10, 9];

const handleOffset = (type: string, props: Record<string, unknown>): number => {
  if (type === "heading") return HEADING_OFFSETS[Number(props.level) - 1] ?? 0;
  if ("url" in props && !props.url) return 12; // the "Add image" button
  if (type === "audio" || type === "table") return 15;
  return type === "file" ? 4 : 0;
};

const HandleOnly = () => (
  <SideMenu>
    <DragHandleButton />
  </SideMenu>
);

/** The ⋮⋮ beside each block: drag to move it, click for delete and colors.
 *  Render inside BlockNoteView with `sideMenu={false}`. */
export function BlockHandle() {
  const down = useExtensionState(SideMenuExtension, {
    selector: (state) => (state ? handleOffset(state.block.type, state.block.props) : 0),
  });
  return (
    <SideMenuController
      sideMenu={HandleOnly}
      floatingUIOptions={{
        useFloatingOptions: { middleware: [{ name: "firstLine", fn: ({ x, y }) => ({ x, y: y + down }) }] },
      }}
    />
  );
}
