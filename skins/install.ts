import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { packageLimit, parsePackage } from "../src/server/shared/manifest.ts";

const file = process.argv[2];
if (!file) throw new Error("Usage: node skins/install.ts package.json");
if ((await stat(file)).size > packageLimit) throw new Error("Skin exceeds 2 MiB.");
const text = await readFile(file, "utf8");
const skin = parsePackage(text);
const root = resolve(import.meta.dirname, "..");
const dirs = existsSync(resolve(root, "dist")) ? ["public", "dist"] : ["public"];
for (const dir of dirs) {
  const folder = resolve(root, dir, "skins");
  await mkdir(folder, { recursive: true });
  await writeFile(resolve(folder, `${skin.id}.json`), text);
}
console.log(`Installed ${skin.name}. Select ${skin.id} in Cable or add &skin=${skin.id} to the guide URL.`);
