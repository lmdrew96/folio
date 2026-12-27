import { BlockNoteEditor } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import type { FolioEditor } from "./commands";
import { placeAtCursor, putImage, refusal } from "./images";
import { toRows, toTipTapDoc, type BnBlock } from "./rows";

const image = (name: string) => ({ url: `/api/folio/documents/d/images/${name}`, name });
const open = (...lines: string[]): FolioEditor =>
  BlockNoteEditor.create({
    initialContent: lines.map((content, i) => ({ id: `l${i}`, type: "paragraph" as const, content })),
  }) as unknown as FolioEditor;
const outline = (editor: FolioEditor) =>
  editor.document.map((b) => (b.type === "image" ? b.props.name : b.type === "paragraph" ? b.content.length : b.type));

describe("adding a picture", () => {
  it("takes the usual image files, up to 10 MB", () => {
    const file = (type: string, size = 1) => new File([new Uint8Array(size)], "x", { type });
    expect(refusal(file("image/webp"))).toBeNull();
    expect(refusal(file("image/svg+xml"))).toMatch(/PNG/);
    expect(refusal(file("application/pdf"))).toMatch(/PNG/);
    expect(refusal(file("image/png", 10 * 1024 * 1024 + 1))).toMatch(/10 MB/);
  });

  it("goes under a written line, and above an empty one so typing carries on", () => {
    const editor = open("words", "");
    editor.setTextCursorPosition("l0");
    putImage(editor, placeAtCursor(editor), image("a"));
    editor.setTextCursorPosition("l1");
    putImage(editor, placeAtCursor(editor), image("b"));
    expect(outline(editor)).toEqual([1, "a", "b", 0]);
    expect(editor.getTextCursorPosition().block.id).toBe("l1");
  });

  it("goes by the cursor when the line it was meant for is gone", () => {
    const editor = open("one", "two");
    editor.setTextCursorPosition("l1");
    putImage(editor, { blockId: "deleted", where: "after" }, image("a"));
    expect(outline(editor)).toEqual([1, 1, "a"]);
    expect(putImage(editor, { blockId: "deleted", where: "into" }, image("b"))).toBeNull();
  });
});

it("an image row reads as its caption or name, and an export gets its address", () => {
  const block: BnBlock = { id: "i", type: "image", props: { ...image("cat.png"), caption: "", showPreview: true }, content: undefined, children: [] };
  expect(JSON.parse(toRows([block])[0].content as string)).toEqual({
    type: "paragraph",
    content: [{ type: "text", text: "cat.png" }],
  });
  expect(toTipTapDoc([block]).content?.[0]).toMatchObject({ type: "image", attrs: { src: block.props.url, alt: "cat.png" } });
});
