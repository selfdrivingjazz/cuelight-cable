import { readFileSync, statSync } from "node:fs";
import { Agent } from "undici";
import { z } from "zod";
import { createViewer, guideAssets } from "./viewer.ts";

const https = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password;
});
const origin = https.refine(value => new URL(value).origin === value);
const env = z.object({
  VIEWER_DEPLOYMENT: z.uuid(),
  VIEWER_CABLE_URL: z.union([origin, z.literal("http://127.0.0.1:4190")]).default("http://127.0.0.1:4190"),
  VIEWER_CONTROL_URL: origin,
  VIEWER_CA_FILE: z.string().optional(),
  VIEWER_TOKEN_FILE: z.string().min(1),
  VIEWER_WEB_FILE: z.string().optional(),
  VIEWER_MBIT: z.coerce.number().int().min(1).max(1000).default(100),
}).parse(process.env);
const tokenFile = statSync(env.VIEWER_TOKEN_FILE);
if (!tokenFile.isFile() || tokenFile.mode & 0o077) throw new Error("Viewer token must be a private file");
const web = env.VIEWER_WEB_FILE ? z.array(https).parse(JSON.parse(readFileSync(env.VIEWER_WEB_FILE, "utf8"))) : [];
const viewer = createViewer({
  deployment: env.VIEWER_DEPLOYMENT,
  cable: env.VIEWER_CABLE_URL,
  control: env.VIEWER_CONTROL_URL,
  token: readFileSync(env.VIEWER_TOKEN_FILE, "utf8").trim(),
  dispatcher: env.VIEWER_CA_FILE ? new Agent({ connect: { ca: readFileSync(env.VIEWER_CA_FILE, "utf8") } }) : undefined,
  assets: guideAssets("dist"),
  web: new Set(web),
  bytesPerSecond: env.VIEWER_MBIT * 125_000,
});
viewer.listen(4191, "127.0.0.1");
