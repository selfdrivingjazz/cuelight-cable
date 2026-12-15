import { describe, expect, it } from "vitest";
import teletext from "../../../../public/skins/teletext.json?raw";
import { parsePackage } from "../../../server/shared/manifest";
import { broadcastColour, fit, headerClock, listingTime, mosaic, placeBlocks, wrap } from "./cells";

describe("teletext page cells", () => {
  it("ships as a package on the teletext layout", () => {
    expect(parsePackage(teletext, "teletext").layout).toBe("teletext");
  });

  it("wraps titles onto whole cells without losing the grid width", () => {
    expect(wrap("Palm Springs WX", 11, 2)).toEqual(["Palm       ", "Springs WX "]);
    expect(wrap("Cosmos Laundromat: First Cycle", 8, 2)).toEqual(["Cosmos  ", "Laundrom"]);
    expect(fit("Fractal Overnight", 9)).toBe("Fractal O");
  });

  it("tiles a time window with blocks that share edges and never overlap", () => {
    const at = (minutes: number) => minutes * 60_000;
    const blocks = [
      { start: at(-20), end: at(30), item: "a" }, { start: at(30), end: at(30.5), item: "blip" },
      { start: at(30.5), end: at(60), item: "b" }, { start: at(60), end: at(200), item: "c" },
    ];
    const placed = placeBlocks(blocks, 0, at(90), 25);
    expect(placed.map(({ item, left, width }) => [item, left, width])).toEqual([["a", 0, 8], ["b", 8, 9], ["c", 17, 8]]);
  });

  it("draws mosaics two pixels wide and three tall per cell", () => {
    expect(mosaic(["#.", ".#", "##"])).toEqual([String.fromCharCode(0xe200 + 1 + 8 + 16 + 32)]);
  });

  it("snaps channel accents to broadcast colours", () => {
    expect(["#77e4cf", "#f0c674", "#f49db5", "#99ccff", "#ed9cea", "#d0d0d0"].map(broadcastColour))
      .toEqual(["cyan", "yellow", "magenta", "cyan", "magenta", "white"]);
  });

  it("prints times in the presentation's zone", () => {
    const at = Date.parse("2026-12-16T05:04:36Z");
    expect(listingTime("America/Los_Angeles")(at, true)).toBe("9.04pm");
    expect(headerClock("America/Los_Angeles").time(at)).toBe("21:04/36");
    expect(headerClock("America/Los_Angeles").date(at)).toBe("Tue 15 Dec");
  });
});
