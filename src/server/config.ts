import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { parseAccess, parseViewerGrant, type Access, type ViewerGrant } from "./access.ts";

export interface ServerConfig {
  access?: Access;
  appAssets?: ReadonlyMap<string, string>;
  viewer?: ViewerGrant;
  host: string;
  port: number;
  publicUrl: string;
  dbPath: string;
  cuelightUrl: string;
  cuelightToken: string;
  cuelightCaFile?: string;
}

export const defaultDbPath = resolve(import.meta.dirname, "../../data/cable.db");

export function dbPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.CABLE_DB_PATH?.trim() || defaultDbPath;
}

export function extenderFiles(env: NodeJS.ProcessEnv = process.env) {
  const { CABLE_EXTENDER_PLAN: plan, CABLE_EXTENDER_OWNED: owned } = env;
  if (plan === undefined && owned === undefined) return;
  if (!plan || !owned || !isAbsolute(plan) || !isAbsolute(owned)) throw new Error("Set absolute CABLE_EXTENDER_PLAN and CABLE_EXTENDER_OWNED paths");
  return { plan, owned };
}

function assetGrants(raw: string | undefined) {
  if (raw === undefined) return;
  const grant = z.strictObject({ deploymentId: z.uuid(), token: z.string().regex(/^[\w.~+/-]+=*$/), id: z.uuid().optional() });
  try {
    const entries = z.array(grant).parse(JSON.parse(raw));
    const grants = new Map(entries.map(({ deploymentId, token }) => [deploymentId, token]));
    if (entries.length === grants.size) return grants;
  } catch {
    // Never include configuration values (including JSON parse errors) in logs.
  }
  throw new Error("Invalid CABLE_APP_ASSETS configuration");
}

/** Reads server configuration from the environment; throws listing every missing variable. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const missing = ["CUELIGHT_URL", "CUELIGHT_TOKEN"].filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`missing required environment: ${missing.join(", ")}`);
  const access = env.CABLE_ACCESS === undefined ? undefined : parseAccess(env.CABLE_ACCESS, env.CABLE_CONTROL_IMPORT);
  if (access) access.extender = extenderFiles(env);
  const host = env.HOST?.trim() || "127.0.0.1";
  const port = Number(env.PORT?.trim() || "4190");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a TCP port, got ${env.PORT}`);
  return {
    host,
    port,
    publicUrl: (env.CABLE_PUBLIC_URL?.trim() || `http://${host.includes(":") ? `[${host}]` : host}:${port}`).replace(/\/+$/, ""),
    dbPath: dbPathFromEnv(env),
    access,
    appAssets: assetGrants(env.CABLE_APP_ASSETS),
    viewer: parseViewerGrant(env, access),
    cuelightUrl: env.CUELIGHT_URL!.trim().replace(/\/+$/, ""),
    cuelightToken: env.CUELIGHT_TOKEN!.trim(),
    cuelightCaFile: env.CUELIGHT_CA_FILE?.trim() || undefined,
  };
}
