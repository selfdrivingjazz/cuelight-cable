import { z } from "zod";

export const scrollSchema = z.object({
  autoScroll: z.boolean(),
  rowsPerMinute: z.number().min(1).max(120),
  topHoldSeconds: z.number().min(0).max(120),
  bottomHoldSeconds: z.number().min(0).max(120),
});
export type ScrollSettings = z.infer<typeof scrollSchema>;
export const defaultScroll: ScrollSettings = { autoScroll: true, rowsPerMinute: 15, topHoldSeconds: 5, bottomHoldSeconds: 3 };

export function scrollQuery(query: URLSearchParams): Partial<ScrollSettings> {
  const result: Partial<ScrollSettings> = {};
  const enabled = query.get("autoScroll");
  if (enabled === "true" || enabled === "false") result.autoScroll = enabled === "true";
  for (const key of ["rowsPerMinute", "topHoldSeconds", "bottomHoldSeconds"] as const) {
    const raw = query.get(key);
    if (!raw?.trim()) continue;
    const n = scrollSchema.shape[key].safeParse(Number(raw));
    if (n.success) result[key] = n.data;
  }
  return result;
}
