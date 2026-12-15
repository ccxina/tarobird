import { describe, expect, it } from "vitest";
import { packSnapshot, unpackSnapshot } from "../src/widget-runtime/snapshot.js";

const image = "data:image/png;base64," + "A".repeat(1024);
const node = { localName: "img", getAttribute: (key: string) => key === "src" ? image : null };
const markup = '<img src="' + image + '">';

describe("widget snapshot transport", () => {
  it("bounds text by UTF-16 units and accounts for annotations separately", () => {
    const full = "🐦".repeat(256 * 1024);
    expect(packSnapshot(full, [])).toBe(full);
    expect(packSnapshot(full + "x", [])).toBeUndefined();
    expect(packSnapshot(full + "x".repeat(32), [node])).toBeDefined();
    expect(packSnapshot(full + "x".repeat(33), [node])).toBeUndefined();
  });

  it("sends one image per snapshot and preserves literal markup exactly", () => {
    const raw = '<p>1,2,3</p>' + markup.repeat(64);
    const packed = packSnapshot(raw, Array(64).fill(node));
    expect(JSON.stringify(packed).split(image)).toHaveLength(2);
    expect(unpackSnapshot(packed)).toBe(raw);
    expect(packSnapshot(markup, [node])).toBe(markup);
    expect(packSnapshot(markup.repeat(600), [node])).toBeUndefined();
  });

  it("rejects references to markup, non-image values, missing images, or other references", () => {
    for (const invalid of [
      [image, 0, ""], ["", image, "", 2, ""], ["", 3, "", image, ""],
      ["", image, "", 1, "", 3, ""], ["", "text", ""], ["", image, "", {}, ""],
      ["", image, "", 1.5, ""], ["", image], ["", image, "", -1, ""],
    ]) expect(unpackSnapshot(invalid)).toBeUndefined();
  });

  it("bounds the expanded string before restoring the DOM", () => {
    const large = "data:image/jpeg;base64," + "A".repeat(256 * 1024);
    const packed = ["", large, "", 1, "", 1, "", 1, ""];
    expect(unpackSnapshot(packed)).toBe(large.repeat(4));
    expect(unpackSnapshot([...packed, 1, "", 1, "", 1, "", 1, ""])).toBeUndefined();
    expect(unpackSnapshot(["x".repeat(600 * 1024), image, ""])).toBeUndefined();
    expect(packSnapshot(markup.repeat(2048), Array(2048).fill(node))).toBeUndefined();
  });
});
