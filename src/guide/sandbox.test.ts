import { describe, expect, it } from "vitest";
import { sandboxSource } from "./sandbox";

const guide = "https://guide.test";
const directory = `${guide}/wrapped/?skin=light`;
const wrapper = `${directory}#cable-sandbox=play/`;

describe("interactive sandbox entry", () => {
  it("preserves the query and only bypasses the wrapper inside an opaque same-origin frame", () => {
    expect(sandboxSource(wrapper, guide, true)).toBe(`${guide}/wrapped/play/?skin=light`);
    expect(sandboxSource(wrapper, guide, false)).toBe(wrapper);
    expect(sandboxSource(wrapper, "https://guide.test:9000", true)).toBe(wrapper);
    const file = `${guide}/wrapped/index.html#cable-sandbox=play/`;
    expect(sandboxSource(file, guide, true)).toBe(file);
  });
  it.each(["./", "../", "../play/", "play/../", "/play/", "//other.test/", "https://other.test/", "data:x/", "javascript:x/", "play/?x", "play/#x", "play/&x/", "%2e%2e/", "%252e%252e/", "play%2f../", "play\\../", "one/two/"])("does not redirect %s", child => {
    const url = `${directory}#cable-sandbox=${child}`;
    expect(sandboxSource(url, guide, true)).toBe(url);
  });
});
