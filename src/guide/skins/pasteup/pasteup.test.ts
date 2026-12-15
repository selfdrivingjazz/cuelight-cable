import { expect, it } from "vitest";
import publicAccess from "../../../../public/skins/public-access.json?raw";
import { parsePackage } from "../../../server/shared/manifest";

it("ships Public Access as a package the guide accepts on the paste-up layout", () => {
  expect(parsePackage(publicAccess, "public-access").layout).toBe("pasteup");
});
