/**
 * Pure-TS TypeScript declaration (`.d.ts`) generator and deterministic
 * identifier collision helpers for Helper Code Mode (ADR 0084).
 *
 * Zero external runtime dependencies; safe for esbuild CJS server bundling.
 */
import { createHash } from "node:crypto";

export const MAX_SCHEMA_TYPE_CHARS = 1_200;
export const MAX_SCHEMA_DEPTH = 5;
export const MAX_REF_EXPANSIONS = 32;
export const MAX_PROP_COMMENT_CHARS = 80;

export interface DeclarationToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface DeclarationEntry {
  server: string;
  tool: DeclarationToolDef;
}

export interface CollisionContext {
  serverIdents: ReadonlyMap<string, string>;
  toolIdentsByServer: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

export interface SchemaRenderContext {
  rootSchema?: unknown;
  seen?: Set<object>;
  refExpansions?: number;
  maxChars?: number;
  includeComments?: boolean;
}

interface RenderState {
  rootSchema: unknown;
  seen: Set<object>;
  refExpansions: number;
  maxChars: number;
  includeComments: boolean;
  hitBudget: boolean;
}

export function toValidIdent(name: string): string {
  let ident = name.replace(/[^a-zA-Z0-9_$]/g, "_");
  if (/^[0-9]/.test(ident)) ident = `_${ident}`;
  if (!ident) ident = "_";
  return ident;
}

export function shortIdentHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 4);
}

function isSimpleJsIdent(name: string): boolean {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name);
}

export function buildServerLookup(serverNames: readonly string[]): Map<string, string> {
  const lookup = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const s of serverNames) {
    lookup.set(s, s);
    const ident = toValidIdent(s);
    let list = groups.get(ident);
    if (!list) {
      list = [];
      groups.set(ident, list);
    }
    list.push(s);
  }
  for (const [ident, list] of groups) {
    if (list.length === 1) {
      const only = list[0]!;
      if (!lookup.has(ident)) lookup.set(ident, only);
    } else {
      for (const s of list) {
        const disambig = `${ident}_${shortIdentHash(s)}`;
        if (!lookup.has(disambig)) lookup.set(disambig, s);
      }
    }
  }
  return lookup;
}

export function resolveUpstreamToolName(
  tools: readonly { name: string }[],
  requestedTool: string,
): string {
  const exact = tools.find((t) => t.name === requestedTool);
  if (exact) return exact.name;
  const disambig = tools.find(
    (t) => `${toValidIdent(t.name)}_${shortIdentHash(t.name)}` === requestedTool,
  );
  if (disambig) return disambig.name;
  const byIdent = tools.filter((t) => toValidIdent(t.name) === requestedTool);
  if (byIdent.length === 1) return byIdent[0]!.name;
  return requestedTool;
}

export function buildCollisionContext(
  allEntries: readonly { server: string; tool: { name: string } }[],
  allServerNames?: readonly string[],
): CollisionContext {
  const uniqueServers = new Set<string>(allServerNames ?? []);
  const toolsByServer = new Map<string, Set<string>>();
  for (const entry of allEntries) {
    uniqueServers.add(entry.server);
    let toolSet = toolsByServer.get(entry.server);
    if (!toolSet) {
      toolSet = new Set<string>();
      toolsByServer.set(entry.server, toolSet);
    }
    toolSet.add(entry.tool.name);
  }

  const serverGroups = new Map<string, string[]>();
  for (const s of uniqueServers) {
    const ident = toValidIdent(s);
    let group = serverGroups.get(ident);
    if (!group) {
      group = [];
      serverGroups.set(ident, group);
    }
    group.push(s);
  }
  const serverIdents = new Map<string, string>();
  for (const [ident, group] of serverGroups) {
    if (group.length === 1) {
      serverIdents.set(group[0]!, ident);
    } else {
      for (const s of group) {
        serverIdents.set(s, `${ident}_${shortIdentHash(s)}`);
      }
    }
  }

  const toolIdentsByServer = new Map<string, Map<string, string>>();
  for (const [server, toolNames] of toolsByServer) {
    const toolGroups = new Map<string, string[]>();
    for (const name of toolNames) {
      const ident = toValidIdent(name);
      let group = toolGroups.get(ident);
      if (!group) {
        group = [];
        toolGroups.set(ident, group);
      }
      group.push(name);
    }
    const map = new Map<string, string>();
    for (const [ident, group] of toolGroups) {
      if (group.length === 1) {
        map.set(group[0]!, ident);
      } else {
        for (const name of group) {
          map.set(name, `${ident}_${shortIdentHash(name)}`);
        }
      }
    }
    toolIdentsByServer.set(server, map);
  }

  return { serverIdents, toolIdentsByServer };
}

export function resolveJsonPointer(root: unknown, ref: string): unknown {
  if (typeof ref !== "string") return undefined;
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref.slice(2).split("/");
  let current: unknown = root;
  for (const rawSeg of segments) {
    if (current === null || typeof current !== "object") return undefined;
    let seg = rawSeg;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      seg = rawSeg;
    }
    seg = seg.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      const rec = current as Record<string, unknown>;
      if (!Object.hasOwn(rec, seg)) return undefined;
      current = rec[seg];
    }
  }
  return current;
}

function sanitizeComment(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/\s+/g, " ").replace(/\*\//g, "* /").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyNullable(rendered: string, schema: Record<string, unknown>): string {
  if (schema.nullable !== true) return rendered;
  if (rendered === "null" || rendered.endsWith("| null") || rendered.split(" | ").includes("null")) {
    return rendered;
  }
  return `${rendered} | null`;
}

function resolveRefTarget(
  s: Record<string, unknown>,
  state: RenderState,
): Record<string, unknown> | undefined {
  if (typeof s.$ref !== "string") return undefined;
  if (state.refExpansions >= MAX_REF_EXPANSIONS) return undefined;
  const target = resolveJsonPointer(state.rootSchema, s.$ref);
  if (!isObjectRecord(target)) return undefined;
  if (state.seen.has(target)) return undefined;
  state.refExpansions += 1;
  return target;
}

function isMergeableObjectSchema(s: Record<string, unknown>): boolean {
  return (
    s.type === "object" ||
    isObjectRecord(s.properties) ||
    isObjectRecord(s.additionalProperties) ||
    (Array.isArray(s.required) && !s.type && !s.anyOf && !s.oneOf && !s.enum && !Object.hasOwn(s, "const"))
  );
}

function isObjectLikeSchema(s: unknown): boolean {
  if (!isObjectRecord(s)) return false;
  return s.type === "object" || isObjectRecord(s.properties) || isObjectRecord(s.additionalProperties);
}

function mergeAllOfObjects(
  items: unknown[],
  parent: Record<string, unknown>,
  state: RenderState,
): Record<string, unknown> | null {
  const mergedProps: Record<string, unknown> = {};
  const mergedRequired = new Set<string>();
  let additionalProps: unknown;

  const absorb = (obj: Record<string, unknown>): boolean => {
    let curr: Record<string, unknown> = obj;
    const pushed: object[] = [];
    try {
      while (typeof curr.$ref === "string") {
        const target = resolveRefTarget(curr, state);
        if (!target) return false;
        state.seen.add(target);
        pushed.push(target);
        curr = target;
      }
      if (!isMergeableObjectSchema(curr)) return false;
      if (isObjectRecord(curr.properties)) {
        for (const [k, v] of Object.entries(curr.properties)) {
          mergedProps[k] = v;
        }
      }
      if (Array.isArray(curr.required)) {
        for (const r of curr.required) {
          if (typeof r === "string") mergedRequired.add(r);
        }
      }
      if (curr.additionalProperties !== undefined) {
        additionalProps = curr.additionalProperties;
      }
      return true;
    } finally {
      for (const t of pushed) state.seen.delete(t);
    }
  };

  for (const item of items) {
    if (!isObjectRecord(item) || !absorb(item)) return null;
  }
  if (isObjectRecord(parent.properties)) {
    for (const [k, v] of Object.entries(parent.properties)) {
      mergedProps[k] = v;
    }
  }
  if (Array.isArray(parent.required)) {
    for (const r of parent.required) {
      if (typeof r === "string") mergedRequired.add(r);
    }
  }
  if (parent.additionalProperties !== undefined && additionalProps === undefined) {
    additionalProps = parent.additionalProperties;
  }

  return {
    type: "object",
    ...(Object.keys(mergedProps).length > 0 ? { properties: mergedProps } : {}),
    ...(mergedRequired.size > 0 ? { required: [...mergedRequired] } : {}),
    ...(additionalProps !== undefined ? { additionalProperties: additionalProps } : {}),
    ...(parent.nullable === true ? { nullable: true } : {}),
  };
}

function renderObjectSchema(
  s: Record<string, unknown>,
  depth: number,
  charBudget: number,
  state: RenderState,
): string {
  if (depth >= MAX_SCHEMA_DEPTH) {
    state.hitBudget = true;
    return "Record<string, unknown>";
  }
  const hasProps = isObjectRecord(s.properties) && Object.keys(s.properties).length > 0;
  const hasTypedAdditional =
    isObjectRecord(s.additionalProperties) && Object.keys(s.additionalProperties).length > 0;

  if (!hasProps) {
    if (hasTypedAdditional) {
      const valBudget = Math.max(0, charBudget - "Record<string, >".length);
      const valType = renderNode(s.additionalProperties, depth + 1, valBudget, state);
      return `Record<string, ${valType}>`;
    }
    return "Record<string, unknown>";
  }

  const propEntries = Object.entries(s.properties as Record<string, unknown>);
  const req = new Set(
    Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : [],
  );

  const fields: string[] = [];
  let usedChars = 0;
  const innerBudget = Math.max(0, charBudget - 4); // "{  }"

  for (const [k, v] of propEntries) {
    const sepLen = fields.length > 0 ? 2 : 0; // "; "
    const opt = req.has(k) ? "" : "?";
    const propKey = isSimpleJsIdent(k) ? k : JSON.stringify(k);

    let commentPrefix = "";
    if (state.includeComments && isObjectRecord(v)) {
      const desc = sanitizeComment(v.description, MAX_PROP_COMMENT_CHARS);
      if (desc) commentPrefix = `/* ${desc} */ `;
    }

    let header = `${commentPrefix}${propKey}${opt}: `;
    if (commentPrefix && usedChars + sepLen + header.length + 10 > innerBudget) {
      state.hitBudget = true;
      commentPrefix = "";
      header = `${propKey}${opt}: `;
    }

    const availForVal = innerBudget - usedChars - sepLen - header.length;
    if (availForVal < 8) {
      state.hitBudget = true;
      if (depth > 0) return "Record<string, unknown>";
      break;
    }

    let valType = renderNode(v, depth + 1, availForVal, state);
    if (valType.length > availForVal) {
      state.hitBudget = true;
      if (depth > 0) return "Record<string, unknown>";
      const fallback = isObjectLikeSchema(v) ? "Record<string, unknown>" : "unknown";
      if (fallback.length <= availForVal) {
        valType = fallback;
      } else {
        break;
      }
    }

    const fieldStr = `${header}${valType}`;
    fields.push(fieldStr);
    usedChars += sepLen + fieldStr.length;
  }

  if (hasTypedAdditional) {
    const sepLen = fields.length > 0 ? 2 : 0;
    const prefix = "[key: string]: ";
    const availForAdd = innerBudget - usedChars - sepLen - prefix.length;
    if (availForAdd >= 7) {
      const addType = renderNode(s.additionalProperties, depth + 1, availForAdd, state);
      if (addType.length <= availForAdd) {
        fields.push(`${prefix}${addType}`);
        usedChars += sepLen + prefix.length + addType.length;
      }
    }
  }

  if (depth === 0 && fields.length < propEntries.length) {
    const indexSig = "[key: string]: unknown";
    while (
      fields.length > 0 &&
      usedChars + 2 + indexSig.length > innerBudget
    ) {
      const popped = fields.pop()!;
      usedChars -= popped.length + (fields.length > 0 ? 2 : 0);
    }
    if (usedChars + (fields.length > 0 ? 2 : 0) + indexSig.length <= innerBudget) {
      fields.push(indexSig);
    }
  }

  return fields.length > 0 ? `{ ${fields.join("; ")} }` : "Record<string, unknown>";
}

function renderNode(
  schema: unknown,
  depth: number,
  charBudget: number,
  state: RenderState,
): string {
  if (!isObjectRecord(schema)) return "unknown";
  const s = schema;

  if (typeof s.$ref === "string") {
    const target = resolveRefTarget(s, state);
    if (!target) {
      return applyNullable(isObjectLikeSchema(s) ? "Record<string, unknown>" : "unknown", s);
    }
    state.seen.add(target);
    try {
      const rendered = renderNode(target, depth, charBudget, state);
      return applyNullable(rendered, s);
    } finally {
      state.seen.delete(target);
    }
  }

  if (Object.hasOwn(s, "const")) {
    return applyNullable(JSON.stringify(s.const) ?? "unknown", s);
  }

  if (Array.isArray(s.enum) && s.enum.length > 0) {
    const union = s.enum.map((v) => JSON.stringify(v) ?? "unknown").join(" | ");
    return applyNullable(union, s);
  }

  if (Array.isArray(s.allOf) && s.allOf.length > 0) {
    const merged = mergeAllOfObjects(s.allOf, s, state);
    if (merged) {
      return applyNullable(renderObjectSchema(merged, depth, charBudget, state), s);
    }
    if (depth >= MAX_SCHEMA_DEPTH) {
      return applyNullable("unknown", s);
    }
    const perPart = Math.max(24, Math.floor(charBudget / s.allOf.length));
    const parts = s.allOf
      .map((item) => renderNode(item, depth + 1, perPart, state))
      .filter((t, i, arr) => arr.indexOf(t) === i);
    const nonUnknown = parts.filter((p) => p !== "unknown");
    const effective = nonUnknown.length > 0 ? nonUnknown : parts;
    const joined = effective.map((p) => (p.includes(" | ") ? `(${p})` : p)).join(" & ");
    return applyNullable(joined || "unknown", s);
  }

  if (Array.isArray(s.type)) {
    const rest: Record<string, unknown> = { ...s };
    delete rest.$ref;
    const perPart = Math.max(16, Math.floor(charBudget / Math.max(1, s.type.length)));
    const parts = s.type
      .map((t) => renderNode({ ...rest, type: t }, depth, perPart, state))
      .filter((t, i, arr) => arr.indexOf(t) === i);
    return applyNullable(parts.join(" | ") || "unknown", s);
  }

  if (s.type === "string") return applyNullable("string", s);
  if (s.type === "number" || s.type === "integer") return applyNullable("number", s);
  if (s.type === "boolean") return applyNullable("boolean", s);
  if (s.type === "null") return "null";

  if (s.type === "array") {
    if (depth >= MAX_SCHEMA_DEPTH) {
      state.hitBudget = true;
      return applyNullable("Array<unknown>", s);
    }
    const itemBudget = Math.max(0, charBudget - "Array<>".length);
    const itemType = renderNode(s.items, depth + 1, itemBudget, state);
    return applyNullable(`Array<${itemType}>`, s);
  }

  if (s.type === "object" || isObjectRecord(s.properties) || isObjectRecord(s.additionalProperties)) {
    return applyNullable(renderObjectSchema(s, depth, charBudget, state), s);
  }

  const unionSource = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (unionSource && unionSource.length > 0) {
    if (depth >= MAX_SCHEMA_DEPTH) {
      state.hitBudget = true;
      return applyNullable("unknown", s);
    }
    const perBranch = Math.max(24, Math.floor(charBudget / unionSource.length));
    const parts = unionSource
      .map((item) => renderNode(item, depth + 1, perBranch, state))
      .filter((t, i, arr) => arr.indexOf(t) === i);
    return applyNullable(parts.join(" | ") || "unknown", s);
  }

  return applyNullable("unknown", s);
}

export function schemaToTsType(
  schema: unknown,
  depth = 0,
  ctx?: SchemaRenderContext,
): string {
  const maxChars = ctx?.maxChars ?? MAX_SCHEMA_TYPE_CHARS;
  const rootSchema = ctx?.rootSchema ?? schema;
  const baseRefExpansions = ctx?.refExpansions ?? 0;

  const runPass = (includeComments: boolean): { text: string; hitBudget: boolean } => {
    const state: RenderState = {
      rootSchema,
      seen: new Set<object>(ctx?.seen),
      refExpansions: baseRefExpansions,
      maxChars,
      includeComments,
      hitBudget: false,
    };
    const text = renderNode(schema, depth, maxChars, state);
    return { text, hitBudget: state.hitBudget };
  };

  if (ctx?.includeComments === false) {
    return runPass(false).text;
  }

  const pass1 = runPass(true);
  if (!pass1.hitBudget && pass1.text.length <= maxChars) {
    return pass1.text;
  }

  const pass2 = runPass(false);
  return pass2.text;
}

export function formatToolsAsDts(
  entries: ReadonlyArray<DeclarationEntry>,
  collisionCtx?: CollisionContext,
): string {
  if (entries.length === 0) return "";
  const ctx = collisionCtx ?? buildCollisionContext(entries);
  const byServer = new Map<string, DeclarationToolDef[]>();
  for (const entry of entries) {
    let list = byServer.get(entry.server);
    if (!list) {
      list = [];
      byServer.set(entry.server, list);
    }
    list.push(entry.tool);
  }

  const chunks: string[] = [];
  for (const [server, tools] of byServer) {
    const serverIdent = ctx.serverIdents.get(server) ?? toValidIdent(server);
    const toolMap = ctx.toolIdentsByServer.get(server);
    const lines = [`declare namespace mcp.${serverIdent} {`];
    for (const tool of tools) {
      const desc = sanitizeComment(tool.description, 140);
      if (desc) lines.push(`  /** ${desc} */`);
      const argType = schemaToTsType(tool.inputSchema, 0);
      const toolIdent = toolMap?.get(tool.name) ?? toValidIdent(tool.name);
      const optionalArg = argType === "Record<string, unknown>" ? "?" : "";
      const hasOutputSchema =
        tool.outputSchema !== undefined &&
        tool.outputSchema !== null &&
        typeof tool.outputSchema === "object" &&
        Object.keys(tool.outputSchema).length > 0;
      const returnType = hasOutputSchema ? schemaToTsType(tool.outputSchema, 0) : "unknown";
      lines.push(`  function ${toolIdent}(args${optionalArg}: ${argType}): Promise<${returnType}>;`);
    }
    lines.push("}");
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n\n");
}
