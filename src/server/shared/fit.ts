import { z } from "zod";

export const fitSchema = z.enum(["blur-fill", "black"]);
export type Fit = z.infer<typeof fitSchema>;
export const defaultFit: Fit = "blur-fill";
export const fitChoices = [
  { id: "blur-fill", label: "Blurred picture" },
  { id: "black", label: "Black" },
] satisfies { id: Fit; label: string }[];
