import { z } from "zod";
import { operations, routeNames, routes, tools, type Operation, type Route } from "./contract.ts";
import { id } from "./schemas.ts";
import pkg from "../../package.json" with { type: "json" };

export const apiVersion = pkg.version;
const json = (schema: z.ZodType) => {
  const { $schema, ...data } = z.toJSONSchema(schema, { io: "input" });
  return data;
};
const content = (schema: z.ZodType | "binary") => schema === "binary" ?
  { "application/octet-stream": { schema: { type: "string", format: "binary" } } } : { "application/json": { schema: json(schema) } };
const failure = { description: "Request rejected or upstream unavailable", content: content(z.looseObject({ error: z.string(), field: z.string().optional() })) };
const tag = { description: "Current version", schema: { type: "string", example: '"v3"' } };
const bearer = { type: "http", scheme: "bearer" };
export const params = (path: string) => z.object(Object.fromEntries(path.split("/").filter(s => s.startsWith(":"))
  .map(s => [s.slice(1), s === ":nodeId" ? z.uuid() : id])));
export const openPath = (path: string) => path.replace(/\/:([\w]+)/g, "/{$1}");

export function openapi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const name of routeNames) {
    const route: Route = routes[name];
    const path = openPath(route.path);
    const parameters: unknown[] = Object.entries(params(route.path).shape).map(([name, field]) => ({ in: "path", name, required: true, schema: json(field) }));
    if (route.match !== undefined) parameters.push({ ...tag, in: "header", name: "If-Match", required: route.match });
    if (name === "block_create" || name === "block_delete") parameters.push({
      in: "header", name: "X-Cable-Channel-Version", schema: { type: "integer", minimum: 1 },
      description: "Schedule automation: channel version from the extender read",
    });
    if (name === "presentation") parameters.push(
      { in: "header", name: "X-Cable-Slices", schema: { type: "string", enum: ["1"] }, description: "Request half-hour slices. Reuse omitted data by slice ID." },
      { in: "header", name: "X-Cable-Live", schema: { type: "string", enum: ["1"] }, description: "Request the previous 15 seconds and next ten minutes of sliced listings. X-Cable-Generated-At and X-Cable-Until give the station clock and coverage end, including on 304." },
      { in: "header", name: "X-Cable-Profile", schema: { type: "string", enum: ["720p", "1080p"] } },
      { in: "header", name: "If-None-Match", schema: { type: "string" }, description: "Previous sliced response ETag" },
    );
    if (route.query) {
      const schema = json(route.query);
      for (const [name, field] of Object.entries(schema.properties ?? {})) parameters.push({ in: "query", name, schema: field, required: schema.required?.includes(name) ?? false });
    }
    const bindings = tools.flatMap(tool => {
      const policy = operations[tool.name as Operation];
      return policy.route === name ? [{ ...tool, scope: policy.scope, role: policy.role, effect: policy.effect }] : [];
    });
    (paths[path] ??= {})[route.method.toLowerCase()] = {
      operationId: name, parameters, security: route.auth ? [{ [route.auth]: [] }] : [],
      ...(route.native ? { "x-native-only": route.native } : { "x-mcp-tools": bindings }),
      ...(route.body && { requestBody: { required: true, content: content(route.body) } }),
      responses: { [route.status ?? 200]: { description: "Success", ...(route.etag && { headers: { ETag: tag } }),
        ...(route.result && { content: content(route.result) }) },
        ...(name === "presentation" && { 304: { description: "No listings changed" } }), default: failure },
    };
  }
  return { openapi: "3.1.0", info: { title: "Cuelight Cable", version: apiVersion }, paths,
    components: { securitySchemes: { editor: bearer, app: bearer, mcp: bearer, viewer: bearer } } };
}
