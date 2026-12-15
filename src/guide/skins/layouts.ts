import type { ComponentType } from "react";
import type { LegacyGuideProps } from "../components/LegacyGuide";
import type { Occurrence, Presentation } from "../presentation";
import type { Skin } from "../../server/shared/manifest";

interface Layout {
  Guide: ComponentType<LegacyGuideProps>;
  Banner?: ComponentType<{ occurrence: Occurrence; presentation: Presentation; skin: Skin }>;
}

// Only bundled code may define a layout. Packages choose one by schema ID.
const layouts = import.meta.glob<Layout>("./*/layout.ts", { eager: true });
export function layoutFor(skin: Skin) {
  return layouts[`./${skin.layout}/layout.ts`]!;
}
