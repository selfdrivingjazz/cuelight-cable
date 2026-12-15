import { describe, expect, it } from "vitest";
import vhs from "../../../../public/skins/vhs.json?raw";
import { parsePackage } from "../../../server/shared/manifest";

describe("VHS skin", () => {
  it("ships as a package the guide accepts, with its logo, slide and font", () => {
    const skin = parsePackage(vhs, "vhs");
    expect(skin.layout).toBe("vhs");
    expect(Object.keys(skin.assets ?? {}).sort()).toEqual(["art", "font", "logo"]);
  });
});
