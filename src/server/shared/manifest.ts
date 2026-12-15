import { z } from "zod";
import { scrollSchema } from "./scroll.ts";
import { bannerSchema } from "./banner.ts";
import { fitSchema } from "./fit.ts";

export const skinId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const overridesSchema = scrollSchema.extend({ ...bannerSchema.shape, fit: fitSchema, skin: skinId }).partial().strict();
export type ScreenOverrides = z.infer<typeof overridesSchema>;
export interface SkinOption { id: string; name: string }
export const packageLimit = 2 * 1024 * 1024;
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const image = z.string().max(packageLimit).regex(/^data:image\/(?:png;base64,iVBORw0KGgo|webp;base64,UklGR[A-Za-z0-9+/]{6}XRUJQ)[A-Za-z0-9+/]+={0,2}$/);
const font = z.string().max(packageLimit).regex(/^data:font\/woff2;base64,d09GM[g-v][A-Za-z0-9+/]+={0,2}$/);

function luminance(hex: string) {
  const linear = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

function readable(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) >= 4.5;
}

// The same closed schema runs at install time and on the screen. No stylesheet,
// URL, selector, HTML or font family name is interpreted from the package.
const manifest = z.strictObject({
  id: skinId,
  name: z.string().trim().min(1).max(48),
  version: z.literal(1),
  layout: z.enum(["classic", "horizon", "digibox", "teleroll", "pasteup", "teletext", "vhs"]),
  tokens: z.strictObject({ bg: color, panel: color, ink: color, muted: color, focus: color, onFocus: color, accent: color })
    .refine((t) => readable(t.focus, t.onFocus) && [t.ink, t.muted, t.accent].every((fg) => readable(fg, t.bg) && readable(fg, t.panel)),
      "Use at least 4.5:1 contrast for text on background, panel and focus colors."),
  readability: z.strictObject({ minTextVh: z.number().min(2).max(3.2), rows: z.int().min(3).max(6) }),
  assets: z.strictObject({ logo: image.optional(), art: image.optional(), font: font.optional() }).optional(),
});
export type Skin = z.infer<typeof manifest>;

export const classic = manifest.parse({
  id: "classic", name: "Chiba Cable Television", version: 1, layout: "classic",
  tokens: { bg: "#0a1121", panel: "#121c33", ink: "#e8f1ff", muted: "#b8cee8", focus: "#244678", onFocus: "#e8f1ff", accent: "#7ed7ff" },
  readability: { minTextVh: 2, rows: 6 },
});
export const mars = manifest.parse({
  id: "mars-cable", name: "Mars Cable", version: 1, layout: "horizon",
  tokens: { bg: "#101827", panel: "#19263A", ink: "#FFF5DF", muted: "#BED0D8", focus: "#FFAF64", onFocus: "#101827", accent: "#77E4CF" },
  readability: { minTextVh: 2.5, rows: 5 },
});
export const builtins = new Map([classic, mars].map((skin) => [skin.id, skin]));

export function parsePackage(text: string, expectedId?: string): Skin {
  if (new TextEncoder().encode(text).length > packageLimit) throw new Error("Skin exceeds 2 MiB.");
  const skin = manifest.parse(JSON.parse(text));
  if ((expectedId !== undefined && skin.id !== expectedId) || builtins.has(skin.id)) throw new Error("Mismatched or reserved skin ID.");
  return skin;
}
