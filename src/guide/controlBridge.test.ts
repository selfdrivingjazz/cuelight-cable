import { expect, it } from "vitest";
import { guideChange, guideControls } from "./controlBridge";
import type { RemoteEvent } from "./cuelightApp";

it("offers installed skins and accepts only current, valid guide actions", () => {
  const installed = [{ id: "classic", name: "Classic" }, { id: "night", name: "Night shift" }];
  const controls = guideControls(installed, "night", false, "off", "black", true);
  expect(controls.widgets).toContainEqual({ id: "skin", type: "select", label: "Skin", value: "night", options: [{ id: "classic", label: "Classic" }, { id: "night", label: "Night shift" }] });
  expect(controls.widgets).toContainEqual(expect.objectContaining({ id: "scroll", type: "toggle", value: false }));
  expect(controls.widgets).toContainEqual(expect.objectContaining({ id: "banner", type: "select", value: "off" }));
  const event: RemoteEvent = { type: "control", sequence: 2, revision: "current", controlId: "skin", value: "classic" };
  expect(guideChange(event, "current", installed)).toEqual({ skin: "classic" });
  expect(guideChange(event, "newer", installed)).toBeUndefined();
  expect(guideChange({ ...event, value: "unknown" }, "current", installed)).toBeUndefined();
  expect(guideChange({ ...event, controlId: "scroll", value: false }, "current", installed)).toEqual({ autoScroll: false });
  expect(guideChange({ ...event, controlId: "banner", value: "on-every-item" }, "current", installed)).toEqual({ banner: "on-every-item" });
  expect(guideChange({ ...event, controlId: "banner", value: "always" }, "current", installed)).toBeUndefined();
  expect(controls.widgets).toContainEqual(expect.objectContaining({ id: "fit", value: "black" }));
  const background = { ...event, controlId: "fit" };
  expect(guideChange({ ...background, value: "blur-fill" }, "current", installed)).toEqual({ fit: "blur-fill" });
  expect(guideChange({ ...background, value: "fill" }, "current", installed)).toBeUndefined();
  expect(guideChange({ ...background, value: "auto" }, "current", installed)).toStrictEqual({ fit: undefined });
  expect(guideChange({ ...event, controlId: "reset", value: true }, "current", installed)).toBeNull();
});

it("keeps a valid selected option while browsing a larger skin library", () => {
  const installed = Array.from({ length: 32 }, (_, i) => ({ id: `skin-${i}`, name: `Skin ${i}` }));
  const menu = guideControls(installed, "skin-0", true, "on-tune", undefined, false, 2);
  expect(menu.widgets[0]).toMatchObject({ value: "skin-0", options: [{ id: "skin-0" }, { id: "skin-30" }, { id: "skin-31" }] });
});
