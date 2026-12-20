import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.ts";
import type { ExtenderFiles } from "./editor-playlist.ts";
import { controlClient, type ImportMedia, type ControlScreen } from "./control-import.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const role = z.enum(["member", "organizer"]);
const identity = z.strictObject({ sub: z.string().min(1).max(128), name: z.string().min(1).max(128), role });
const delegate = z.strictObject({ issuer: z.string().min(1), audience: z.string().min(1),
  kioskSubject: z.string().regex(/^kiosk:[a-z0-9][a-z0-9-]{0,63}$/).optional(), publicKey: z.string().transform(value => {
  const key = createPublicKey({ key: Buffer.from(value, "base64url"), type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519");
  return key;
}) });
const grant = z.strictObject({
  sha256: digest, deployment: z.uuid(), scopes: z.array(z.enum([
    "read", "channels", "lineup", "delete", "audit", "schedule", "appearance", "library", "publish", "screens", "deployments", "tune", "editor_prepare",
  ])).min(1),
  editorService: z.string().regex(/^service:[\w.-]+$/).optional(),
  principal: z.union([identity, delegate]), maxRole: role.default("member"),
});
const localGrant = z.strictObject({ sha256: digest, deployment: z.uuid() });
const access = z.strictObject({
  editor: digest, scheduler: localGrant.optional(),
  grants: z.array(grant).min(1),
}).refine(a => {
  const keys = [a.editor, a.scheduler?.sha256, ...a.grants.map(g => g.sha256)];
  return new Set(keys).size === keys.length;
});
export type Access = z.output<typeof access> & { importMedia?: ImportMedia; controlScreen?: ControlScreen; extender?: ExtenderFiles };
export type Grant = Access["grants"][number];
export type ViewerGrant = z.output<typeof localGrant>;
export interface Actor { id: string; name: string; organizer: boolean; kioskSubject?: string; via: string; correlation: string }
export class Denied extends Error {}

export function parseAccess(raw: string, importer?: string): Access {
  const client = importer === undefined ? undefined : controlClient(importer);
  try { return { ...access.parse(JSON.parse(raw)), ...client }; }
  catch { throw new Error("Invalid CABLE_ACCESS configuration"); }
}

export function parseViewerGrant(env: NodeJS.ProcessEnv, access?: Access): ViewerGrant | undefined {
  const { CABLE_VIEWER_DEPLOYMENT: deployment, CABLE_VIEWER_SHA256: sha256 } = env;
  if (deployment === undefined && sha256 === undefined) return;
  const parsed = localGrant.safeParse({ deployment, sha256 });
  if (!parsed.success) throw new Error("Invalid Cable viewer grant");
  if (access && [access.editor, access.scheduler?.sha256, ...access.grants.map(g => g.sha256)].includes(parsed.data.sha256)) {
    throw new Error("The Cable viewer requires its own credential");
  }
  return parsed.data;
}

export function authenticates(header: string | undefined, sha256: string): boolean {
  return !!header?.startsWith("Bearer ") && timingSafeEqual(createHash("sha256").update(header.slice(7)).digest(), Buffer.from(sha256, "hex"));
}

const claims = identity.extend({ role: role.or(z.literal("kiosk")), iss: z.string(), aud: z.string(), op: z.string(), hash: digest,
  iat: z.int(), exp: z.int(), jti: z.uuid(), via: z.string().min(1).max(128), type: z.literal("mcp-delegation-v1") });

export function actorFor(store: Store, grant: Grant, assertion: string | undefined, op: string, args: unknown): Actor {
  const principal = grant.principal;
  if ("sub" in principal) return { id: JSON.stringify(["local", principal.sub]), name: principal.name,
    organizer: grant.maxRole === "organizer" && principal.role === "organizer", via: "direct", correlation: randomUUID() };
  const parts = assertion?.split(".");
  if (parts?.length !== 2 || !verify(null, Buffer.from(parts[0]!), principal.publicKey, Buffer.from(parts[1]!, "base64url"))) throw new Denied();
  const data = claims.parse(JSON.parse(Buffer.from(parts[0]!, "base64url").toString()));
  const now = Math.floor(Date.now() / 1000);
  if (data.iss !== principal.issuer || data.aud !== principal.audience || data.op !== op || data.iat > now + 5 ||
      data.exp <= now || data.exp <= data.iat || data.exp - data.iat > 60 ||
      data.hash !== createHash("sha256").update(JSON.stringify(args)).digest("hex")) throw new Denied();
  if (data.role === "kiosk" ? data.sub !== principal.kioskSubject || !data.via.startsWith("service:")
    : data.sub.startsWith("kiosk:")) throw new Denied();
  if (op === "prepare_editor_playlist" && (data.via !== grant.editorService || data.role === "kiosk" || !/^[1-9]\d{0,19}$/.test(data.sub))) throw new Denied();
  store.db.prepare("DELETE FROM mcp_nonces WHERE expires <= ?").run(now);
  if (!store.db.prepare("INSERT OR IGNORE INTO mcp_nonces VALUES (?, ?)").run(data.jti, data.exp).changes) throw new Denied();
  return { id: JSON.stringify([data.iss, data.sub]), name: data.name, via: data.via,
    kioskSubject: data.role === "kiosk" ? data.sub : undefined,
    organizer: grant.maxRole === "organizer" && data.role === "organizer", correlation: data.jti };
}
