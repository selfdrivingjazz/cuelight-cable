import { z } from "zod";

export const bannerSchema = z.object({
  banner: z.enum(["on-tune", "on-every-item", "off"]),
  bannerSeconds: z.number().min(1).max(30),
});
export type BannerSettings = z.infer<typeof bannerSchema>;
export const defaultBanner: BannerSettings = { banner: "on-tune", bannerSeconds: 4 };
export const bannerChoices = [
  { id: "on-tune", label: "On channel change" },
  { id: "on-every-item", label: "Every item" },
  { id: "off", label: "Off" },
] satisfies { id: BannerSettings["banner"]; label: string }[];

export function bannerQuery(query: URLSearchParams): Partial<BannerSettings> {
  const banner = bannerSchema.shape.banner.safeParse(query.get("banner")).data;
  const bannerSeconds = bannerSchema.shape.bannerSeconds.safeParse(Number(query.get("bannerSeconds"))).data;
  return { ...(banner && { banner }), ...(bannerSeconds && { bannerSeconds }) };
}
