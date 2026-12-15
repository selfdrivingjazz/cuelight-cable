import { describe, expect, it } from "vitest";
import teleroll from "../../../../public/skins/teleroll.json?raw";
import { parsePackage } from "../../../server/shared/manifest";

describe("Teleroll package", () => {
  it("passes the guide's schema and contrast checks with its embedded font", () => {
    const skin = parsePackage(teleroll, "teleroll");
    expect(skin.layout).toBe("teleroll");
    expect(Object.keys(skin.assets ?? {})).toEqual(["font"]);
  });
});
