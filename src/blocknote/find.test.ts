import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";
import { describe, expect, it } from "vitest";
import { findMatches, findPattern } from "./find";

const plain = { matchCase: false, wholeWord: false };
const docOf = (blocks: PartialBlock[]) =>
  BlockNoteEditor.create({ initialContent: blocks }).prosemirrorState.doc;
const found = (blocks: PartialBlock[], query: string, options = plain) => {
  const doc = docOf(blocks);
  return findMatches(doc, findPattern(query, options)!).map((m) => doc.textBetween(m.from, m.to));
};

describe("findMatches", () => {
  it("finds a phrase that crosses formatting", () => {
    const content = [
      { type: "text" as const, text: "half", styles: { bold: true as const } },
      { type: "text" as const, text: "-bold word", styles: {} },
    ];
    expect(found([{ type: "paragraph", content }], "half-bold")).toEqual(["half-bold"]);
  });

  it("looks inside nested lists and tables, but not across lines", () => {
    const blocks: PartialBlock[] = [
      { type: "bulletListItem", content: "one fox", children: [{ type: "bulletListItem", content: "two Fox" }] },
      { type: "table", content: { type: "tableContent", rows: [{ cells: ["a fox", "b"] }] } },
    ];
    expect(found(blocks, "fox")).toEqual(["fox", "Fox", "fox"]);
    expect(found(blocks, "foxtwo")).toEqual([]);
  });

  it("matches curled quotes from the keyboard's straight ones", () => {
    expect(found([{ type: "paragraph", content: "it’s “here”" }], `it's "here"`)).toEqual(["it’s “here”"]);
  });

  it("honours case and whole words, accents included, and takes symbols literally", () => {
    const blocks = [{ type: "paragraph" as const, content: "Cat cat catch pâtécat a.b axb" }];
    expect(found(blocks, "cat", { matchCase: true, wholeWord: false })).toHaveLength(3);
    expect(found(blocks, "cat", { matchCase: false, wholeWord: true })).toEqual(["Cat", "cat"]);
    expect(found(blocks, "a.b")).toEqual(["a.b"]);
  });
});
