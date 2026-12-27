import { describe, expect, it } from "vitest";
import { pastedFont, pastedFontSize, pastedHighlight, pastedTextColor } from "./pasteStyles";

describe("pasted colors", () => {
  it("maps Google Docs' text colors to the Folio color of the same hue", () => {
    const docs = {
      "#cc0000": "red",
      "rgb(204, 0, 0)": "red",
      "#980000": "red",
      "#ff9900": "orange",
      "#ffff00": "yellow",
      "#00ff00": "green",
      "#38761d": "green",
      "#1155cc": "blue",
      "#0000ff": "blue",
      "#9900ff": "purple",
      "#ff00ff": "pink",
      "#783f04": "brown",
      "#666666": "gray",
    };
    for (const [css, name] of Object.entries(docs)) expect(pastedTextColor(css), css).toBe(name);
  });

  it("leaves body text in the default color, whichever theme it came from", () => {
    for (const css of ["#000000", "rgb(255, 255, 255)", "#434343", "#1f2937", "rgb(31, 35, 40)", "#e6e6e6"]) {
      expect(pastedTextColor(css), css).toBeNull();
    }
    for (const css of ["windowtext", "inherit", "", "rgba(255, 0, 0, 0)", "oklch(0.5 0.2 20)"]) {
      expect(pastedTextColor(css), css).toBeNull();
    }
  });

  it("maps highlights, but not a page's background", () => {
    expect(pastedHighlight("#ffff00")).toBe("yellow");
    expect(pastedHighlight("#fce5cd")).toBe("orange");
    expect(pastedHighlight("#cfe2f3")).toBe("blue");
    for (const css of ["#ffffff", "transparent", "#0d1117", "#f6f8fa"]) expect(pastedHighlight(css), css).toBeNull();
  });
});

describe("pasted fonts and sizes", () => {
  it("matches fonts Folio has by name", () => {
    expect(pastedFont("Lora, serif")).toBe("lora");
    expect(pastedFont('"Work Sans", sans-serif')).toBe("work-sans");
    expect(pastedFont("'Source Serif 4'")).toBe("source-serif");
    expect(pastedFont("Georgia, Lora")).toBeNull();
  });

  it("keeps a chosen size and drops the source's normal one", () => {
    expect(pastedFontSize("14pt")).toBe("19px");
    expect(pastedFontSize("12pt")).toBe("16px");
    expect(pastedFontSize("11pt")).toBeNull();
    expect(pastedFontSize("16px")).toBeNull();
    expect(pastedFontSize("32px")).toBe("32px");
    expect(pastedFontSize("1.2em")).toBeNull();
    expect(pastedFontSize("20pt", 1)).toBeNull();
    expect(pastedFontSize("30pt", 1)).toBe("40px");
  });
});
